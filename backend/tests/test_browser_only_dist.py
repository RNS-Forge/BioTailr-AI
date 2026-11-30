"""
Comprehensive Browser-Only Static Build (`dist/`) E2E Test Suite.
Serves `BioTailr-AI/dist` via pure static HTTP server mounted under `/BioTailr-AI/`
(simulating GitHub Pages subpath hosting with ZERO Node/Python/FastAPI backend).
"""

from __future__ import annotations

import functools
import http.server
import io
import socketserver
import threading
import tempfile
from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DIST_DIR = ROOT / "dist"


class SubpathStaticHandler(http.server.SimpleHTTPRequestHandler):
    """Serves DIST_DIR cleanly under `/BioTailr-AI/...` with zero backend APIs."""

    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "application/javascript",
    }

    def translate_path(self, path: str) -> str:
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean.startswith("/BioTailr-AI"):
            clean = clean[len("/BioTailr-AI"):] or "/"
        rel = clean.lstrip("/") or "index.html"
        return str((DIST_DIR / rel).resolve())

    def log_message(self, format, *args):
        pass


def _start_static_server(port: int = 4175):
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", port), SubpathStaticHandler)
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    return httpd


def _build_digital_multipage_table_pdf() -> bytes:
    doc = pymupdf.open()
    # Page 1: Born-digital resume with heading, clickable links, table, Unicode, vector logo & photo
    pg = doc.new_page(width=595, height=842)
    pg.insert_text((44, 56), "SANJAY N — Principal Architect", fontsize=18, fontname="helv", color=(0.1, 0.1, 0.45))
    pg.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(40, 38, 320, 64), "uri": "https://rns-forge.github.io/Portfolio-2025/"})
    pg.insert_text((44, 82), "Coimbatore, TN • +91 93615 99018 — Resume 2026", fontsize=10, fontname="helv", color=(0, 0, 0))
    pg.insert_text((44, 102), "Email: 2005sanjaynrs@gmail.com | Web: https://github.com/RNS-Forge", fontsize=10, fontname="helv", color=(0, 0, 0.75))
    pg.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(44, 90, 230, 108), "uri": "mailto:2005sanjaynrs@gmail.com"})

    # Embed a crisp PNG photo
    im = Image.new("RGB", (90, 90), (40, 120, 190))
    draw = ImageDraw.Draw(im)
    draw.ellipse((15, 15, 75, 75), fill=(255, 220, 180))
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    pg.insert_image(pymupdf.Rect(460, 36, 540, 116), stream=buf.getvalue())

    # Vector divider & 2x3 grid table
    sh = pg.new_shape()
    sh.draw_line(pymupdf.Point(44, 125), pymupdf.Point(550, 125))
    sh.finish(color=(0.15, 0.15, 0.15), width=1.2)
    sh.commit()

    tx0, ty0, cw, rh = 44, 150, 160, 28
    for r in range(3):
        for c in range(3):
            sh_c = pg.new_shape()
            sh_c.draw_rect(pymupdf.Rect(tx0 + c * cw, ty0 + r * rh, tx0 + (c + 1) * cw, ty0 + (r + 1) * rh))
            sh_c.finish(color=(0.2, 0.2, 0.2), width=0.8)
            sh_c.commit()
            pg.insert_text((tx0 + c * cw + 8, ty0 + r * rh + 18), f"Row {r+1} Col {c+1}", fontsize=9, fontname="helv")

    # Page 2: Second page with searchable unique keyword
    pg2 = doc.new_page(width=595, height=842)
    pg2.insert_text((50, 70), "PAGE_TWO_PORTFOLIO_TOKEN", fontsize=16, fontname="helv")
    pg2.insert_text((50, 100), "Detailed distributed systems and WebAssembly PDF architecture summary.", fontsize=11, fontname="helv")
    return doc.tobytes()


def _build_scanned_pdf() -> bytes:
    from PIL import ImageFont
    img = Image.new("RGB", (1000, 1400), (252, 252, 252))
    draw = ImageDraw.Draw(img)
    try:
        font_lg = ImageFont.load_default(size=42)
        font_md = ImageFont.load_default(size=26)
    except TypeError:
        font_lg = ImageFont.load_default()
        font_md = ImageFont.load_default()
    draw.text((80, 90), "JORDAN PATEL", fill=(15, 15, 15), font=font_lg)
    draw.text((80, 160), "Senior Cloud Engineer - Scanned Resume Copy", fill=(30, 30, 30), font=font_md)
    draw.rectangle((80, 210, 920, 215), fill=(25, 25, 25))
    draw.ellipse((780, 70, 910, 200), fill=(40, 100, 180))
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_image(pg.rect, stream=buf.getvalue())
    return doc.tobytes()


def _build_encrypted_pdf(password: str = "secret123") -> bytes:
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_text((60, 90), "ENCRYPTED_UNLOCKED_SUCCESS", fontsize=16, fontname="helv")
    return doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw=password, owner_pw="owner_" + password)


def test_browser_only_dist_subpath_end_to_end():
    assert (DIST_DIR / "index.html").exists(), "Run `npm run build` before executing browser-only dist test"
    httpd = _start_static_server(4175)
    scratch = Path(r"C:\Users\6point3_FA0018\.gemini\antigravity\brain\01b3d69e-bc37-4047-870d-08f75e62560f\scratch")
    scratch.mkdir(parents=True, exist_ok=True)

    try:
        with tempfile.TemporaryDirectory() as td:
            digital_pdf = Path(td) / "digital_multi.pdf"
            digital_pdf.write_bytes(_build_digital_multipage_table_pdf())

            scanned_pdf = Path(td) / "scanned_ocr.pdf"
            scanned_pdf.write_bytes(_build_scanned_pdf())

            encrypted_pdf = Path(td) / "locked_pw.pdf"
            encrypted_pdf.write_bytes(_build_encrypted_pdf("secret123"))

            bad_pdf = Path(td) / "corrupted.pdf"
            bad_pdf.write_bytes(b"NOT_A_PDF_GARBAGE_BYTES")

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                ctx = browser.new_context(
                    viewport={"width": 1560, "height": 960},
                    device_scale_factor=1,
                    accept_downloads=True,
                )
                page = ctx.new_page()

                page_errors = []
                api_calls = []
                failed_404s = []

                page.on("pageerror", lambda err: page_errors.append(str(err)))
                page.on("request", lambda req: api_calls.append(req.url) if "/api/" in req.url else None)
                page.on("response", lambda res: failed_404s.append((res.status, res.url)) if res.status >= 400 else None)

                # Load under GitHub Pages-style subpath `/BioTailr-AI/`
                page.goto("http://127.0.0.1:4175/BioTailr-AI/index.html#landing", wait_until="networkidle")
                page.wait_for_function("() => Boolean(window.BioTailrApp && window.fabric && window.pdfjsLib)", timeout=20000)

                # 1. Digital multi-page PDF upload -> reconstruct in MuPDF WASM Web Worker
                page.set_input_files("#input-landing-pdf", str(digital_pdf))
                page.wait_for_selector("#recon-fabric-canvas", state="visible", timeout=25000)
                page.wait_for_timeout(500)

                stats = page.evaluate("""() => {
                    const m = window.BioTailrApp.docStore.getModel();
                    return {
                        engine: m.engine_used,
                        pages: m.page_count,
                        texts0: m.pages[0].texts.length,
                        imgs0: m.pages[0].images.length,
                        tables0: m.pages[0].tables.length,
                        links0: m.pages[0].texts.filter(t => t.style?.link_uri || (t.runs||[]).some(r => r.style?.link_uri)).length
                    };
                }""")
                assert stats["engine"] == "mupdf_wasm"
                assert stats["pages"] == 2
                assert stats["texts0"] >= 5
                assert stats["imgs0"] >= 1
                assert stats["tables0"] == 1
                assert stats["links0"] >= 1

                # 2. Edit text cleanly + verify no-duplication validation + download PDF
                page.evaluate("""() => {
                    const st = window.BioTailrApp.fabricStudio;
                    const t = st.store.getModel().pages[0].texts.find(x => (x.text || '').includes('SANJAY'));
                    st.store.updateTextObject(0, t.id, { text: 'SANJAY N — WASM VERIFIED' });
                }""")

                page.click("#btn-run-recon-validate")
                page.wait_for_function(
                    "() => { const t = document.getElementById('recon-validation-results')?.innerText || ''; return t.includes('PASSED') && t.includes('Verified (0 duplicates)'); }",
                    timeout=25000,
                )

                with page.expect_download(timeout=25000) as dl_info:
                    page.click("#btn-download-pdf")
                out_path = Path(td) / dl_info.value.suggested_filename
                dl_info.value.save_as(str(out_path))
                out_bytes = out_path.read_bytes()
                assert out_bytes.startswith(b"%PDF-")

                out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
                assert len(out_doc) == 2
                assert "SANJAY N — WASM VERIFIED" in " ".join(out_doc[0].get_text("text").split())
                assert len(out_doc[0].get_images(full=True)) >= 1
                assert any("rns-forge.github.io" in (l.get("uri") or "") for l in out_doc[0].get_links())
                out_doc.close()

                # 3. Search PDF + Page Tools (Rotate, Duplicate, Delete, Export Page PNG)
                page.fill("#recon-search-input", "PORTFOLIO_TOKEN")
                page.click("#btn-recon-search")
                page.wait_for_function("() => document.getElementById('recon-search-results')?.innerText.includes('1 match')", timeout=10000)

                page.click("#btn-page-duplicate")
                page.wait_for_function("() => window.BioTailrApp.docStore.getModel().page_count === 3", timeout=20000)
                page.click("#btn-page-rotate")
                page.wait_for_function("() => window.BioTailrApp.docStore.getModel().pages[0].rotation === 90", timeout=20000)
                page.click("#btn-page-delete")
                page.wait_for_function("() => window.BioTailrApp.docStore.getModel().page_count === 2", timeout=20000)

                with page.expect_download(timeout=20000) as png_dl:
                    page.click("#btn-page-to-png")
                assert png_dl.value.suggested_filename.endswith(".png")

                # 4. IndexedDB persistence across reload
                page.reload(wait_until="networkidle")
                page.wait_for_function("() => Boolean(window.BioTailrApp)", timeout=15000)
                saved_cnt = page.evaluate("async () => (await window.BioTailrApp.reconstructionClient.listSavedProjects()).length")
                assert saved_cnt >= 1

                # 5. Scanned PDF OCR recovery in pure browser (Tesseract.js WASM)
                page.set_input_files("#input-studio-pdf", str(scanned_pdf))
                page.wait_for_function(
                    "() => window.BioTailrApp.docStore.getModel()?.filename === 'scanned_ocr.pdf'",
                    timeout=45000,
                )
                scan_info = page.evaluate("""() => {
                    const p0 = window.BioTailrApp.docStore.getModel().pages[0];
                    return {
                        kind: p0.classification.kind,
                        ocrCount: p0.classification.ocr_regions_count,
                        fbCount: p0.classification.fallback_visual_regions_count,
                    };
                }""")
                assert scan_info["kind"] == "scanned"
                assert scan_info["ocrCount"] >= 1

                # 6. Password-protected PDF unlock via prompt dialog
                def handle_dialog(dialog):
                    if dialog.type == "prompt":
                        dialog.accept("secret123")
                    else:
                        dialog.accept()

                page.on("dialog", handle_dialog)
                page.set_input_files("#input-studio-pdf", str(encrypted_pdf))
                page.wait_for_function(
                    "() => window.BioTailrApp.docStore.getModel()?.filename === 'locked_pw.pdf'",
                    timeout=25000,
                )
                unlocked_txt = page.evaluate("() => window.BioTailrApp.docStore.getModel().pages[0].texts.map(t => t.text).join(' ')")
                assert "ENCRYPTED_UNLOCKED_SUCCESS" in unlocked_txt

                # 7. Corrupted PDF rejected gracefully with alert (no crash)
                page.set_input_files("#input-studio-pdf", str(bad_pdf))
                page.wait_for_timeout(400)

                page.screenshot(path=str(scratch / "dist_browser_only_verified.png"))

                # 8. Verify every secondary HTML page under GitHub Pages subpath loads cleanly
                for sub_page in ("studio.html", "ats-rules.html", "download.html", "extension.html"):
                    page.goto(f"http://127.0.0.1:4175/BioTailr-AI/{sub_page}", wait_until="networkidle")
                    assert page.title(), f"Missing title on {sub_page}"

                # Zero backend /api/ calls, zero 404s, zero uncaught page errors
                assert api_calls == [], f"Unexpected backend /api/ calls: {api_calls}"
                assert failed_404s == [], f"Failed HTTP asset loads: {failed_404s}"
                assert page_errors == [], f"Uncaught page errors: {page_errors}"
                browser.close()
    finally:
        httpd.shutdown()
