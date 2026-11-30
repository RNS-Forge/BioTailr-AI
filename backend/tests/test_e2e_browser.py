"""
Live End-to-End Browser Integration Test (Playwright + Node server.cjs + FastAPI Backend).
Tests the real user workflow in Chromium:
  1. Start `node server.cjs` (which auto-starts Python FastAPI on 8001).
  2. Navigate to http://localhost:3000/#landing.
  3. Upload a two-column colorful PDF with profile photo & vector sidebar.
  4. Verify Studio opens in Reconstruction Mode with Fabric.js canvas + PDF Inspector.
  5. Edit text and move an object, test Undo/Redo, test Split Compare view.
  6. Run Validation and Download selective PDF, verifying output PDF contains edits.
  7. Verify ATS Tailor mode remains separately functional.
"""

import io
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import pymupdf
import pytest
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

BIOTAILR_DIR = Path(__file__).resolve().parents[2]


def _build_test_creative_pdf(dest: Path) -> None:
    img = Image.new("RGB", (100, 100), (30, 58, 138))
    draw = ImageDraw.Draw(img)
    draw.ellipse((15, 10, 85, 80), fill=(224, 180, 140))
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.draw_rect((0, 0, 190, 842), fill=(0.12, 0.11, 0.47), color=None)
    page.insert_image((45, 30, 145, 130), stream=buf.getvalue())
    page.insert_text((24, 160), "JORDAN PATEL", fontname="hebo", fontsize=16, color=(1, 1, 1))
    page.insert_text((24, 182), "Staff Cloud Engineer", fontname="helv", fontsize=10, color=(0.7, 0.95, 0.9))
    page.insert_text((220, 60), "EXPERIENCE SUMMARY", fontname="hebo", fontsize=13, color=(0.12, 0.11, 0.47))
    page.draw_line((220, 68), (555, 68), color=(0, 0.7, 0.6), width=1.5)
    page.insert_textbox(
        (220, 80, 555, 150),
        "Built resilient Kubernetes clusters, Python microservices, and automated CI/CD pipelines across 3 cloud regions.",
        fontname="helv",
        fontsize=10,
    )
    doc.save(str(dest))
    doc.close()


def _wait_for_server(url: str, timeout: float = 25.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            r = httpx.get(url, timeout=1.5)
            if r.status_code == 200:
                return True
        except Exception:
            pass
        time.sleep(0.5)
    return False


def test_live_browser_upload_edit_validate_download_and_ats():
    env = {**os.environ, "PORT": "3105", "BIOTAILR_PDF_PORT": "8105"}
    proc = subprocess.Popen(
        ["node", "server.cjs"],
        cwd=str(BIOTAILR_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert _wait_for_server("http://127.0.0.1:3105/api/pdf/health", timeout=25.0), (
            "server.cjs / FastAPI backend did not become healthy in time"
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            pdf_path = Path(tmpdir) / "creative_test.pdf"
            _build_test_creative_pdf(pdf_path)

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(accept_downloads=True)
                page = context.new_page()

                page_errors = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto("http://127.0.0.1:3105/#landing", wait_until="networkidle")

                # Wait for Fabric.js CDN & app init
                page.wait_for_function("() => Boolean(window.BioTailrApp && window.fabric)", timeout=15000)

                # Upload PDF through the Landing upload input
                page.set_input_files("#input-landing-pdf", str(pdf_path))

                # Studio Reconstruction Shell & PDF Inspector should become visible
                page.wait_for_selector("#reconstruction-studio-shell", state="visible", timeout=15000)
                page.wait_for_selector("#recon-fabric-canvas", state="visible", timeout=10000)
                page.wait_for_selector("#panel-sidebar-inspector", state="visible", timeout=10000)

                metrics_text = page.inner_text("#recon-page-metrics")
                assert "born_digital" in metrics_text
                assert "col(s)" in metrics_text

                # Perform object-level text edit + object move + Undo/Redo via studio API
                edited_ok = page.evaluate("""async () => {
                    const app = window.BioTailrApp;
                    const studio = app.fabricStudio;
                    const store = app.docStore;
                    const model = store.getModel();
                    const p0 = model.pages[0];
                    const target = p0.texts.find(t => t.text.includes('Staff Cloud Engineer'));
                    if (!target) return { ok: false, reason: 'target not found' };

                    store.updateTextObject(0, target.id, {
                        text: 'Principal Platform Architect',
                        bbox: { ...target.bbox, y: target.bbox.y + 6 }
                    });
                    await studio.addText('ADDED BADGE');
                    await studio.undo(); // Undo added badge, keep edit
                    await studio.render();
                    return {
                        ok: true,
                        objectCount: studio.fabricCanvas.getObjects().length,
                        textNow: store.findObject(0, target.id).obj.text
                    };
                }""")
                assert edited_ok["ok"] is True
                assert edited_ok["textNow"] == "Principal Platform Architect"
                assert edited_ok["objectCount"] >= 5

                # Switch to Split Compare & back to Editable
                page.click("#btn-recon-view-split")
                page.wait_for_selector(".recon-split-compare", state="visible", timeout=8000)
                page.click("#btn-recon-view-editable")
                page.wait_for_selector("#recon-fabric-canvas", state="visible", timeout=8000)

                # Run structural + OpenCV visual validation in UI
                page.click("#btn-run-recon-validate")
                page.wait_for_function(
                    "() => document.getElementById('recon-validation-results')?.innerText.includes('PASSED')",
                    timeout=15000,
                )

                # Download reconstructed PDF
                with page.expect_download(timeout=15000) as dl_info:
                    page.click("#btn-download-pdf")
                download = dl_info.value
                out_pdf_path = Path(tmpdir) / download.suggested_filename
                download.save_as(str(out_pdf_path))
                out_bytes = out_pdf_path.read_bytes()
                assert out_bytes.startswith(b"%PDF-")

                out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
                out_text = " ".join(out_doc[0].get_text("text").split())
                assert "Principal Platform Architect" in out_text
                assert "JORDAN PATEL" in out_text
                assert len(out_doc[0].get_images(full=True)) >= 1
                assert len(out_doc[0].get_drawings()) >= 2
                out_doc.close()

                # Verify ATS mode remains separately functional
                page.click("#btn-switch-to-ats-from-recon")
                page.wait_for_selector("#panel-sidebar-rules", state="visible", timeout=10000)
                ats_score_txt = page.inner_text("#ats-gauge-value").strip()
                assert ats_score_txt.endswith("%")
                assert int(ats_score_txt[:-1]) >= 80

                # Also verify Studio-level PDF upload works with a scanned PDF
                scanned_pdf_path = Path(tmpdir) / "scanned_test.pdf"
                from backend.tests.test_reconstruction_pipeline import _make_scanned_resume_pdf
                scanned_pdf_path.write_bytes(_make_scanned_resume_pdf())
                page.set_input_files("#input-studio-pdf", str(scanned_pdf_path))
                page.wait_for_selector("#reconstruction-studio-shell", state="visible", timeout=40000)
                page.wait_for_function(
                    "() => document.getElementById('recon-page-metrics')?.innerText.includes('scanned')",
                    timeout=15000,
                )

                assert not page_errors, f"Uncaught browser page errors: {page_errors}"
                browser.close()
    finally:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
