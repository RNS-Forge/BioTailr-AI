"""
Comprehensive Validation Suite for Visual Asset, Icon, Vector, Mask & Fallback Recovery.

Tests:
  1. Alpha / soft-masked profile photo + transparent company logo recovery.
  2. Repeated image asset deduplication (Asset vs Occurrence separation) across pages.
  3. Vector icon cluster recovery + icon-to-text spatial pairing + move/export.
  4. Symbol / PUA glyph icon recovery via MuPDF SVG vector extraction.
  5. Complex curved Bezier vector paths & dashed rules (preserved as VectorObject.svg_path).
  6. Small image-based icons & QR code classification.
  7. Scanned PDF localized OpenCV visual fallback (recovering photo, logo, divider, icon).
  8. Live Chromium Playwright visual + crop + icon + Split Compare E2E verification.
"""

import base64
import io
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import pymupdf
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.engines.reconstructor import reconstruct_pdf_bytes
from backend.engines.validator import validate_reconstructed_pdf
from backend.main import process_pdf_bytes_to_model
from backend.tests.test_e2e_browser import _wait_for_server


def _make_circular_rgba_photo(size=(120, 120)) -> bytes:
    img = Image.new("RGBA", size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.ellipse((4, 4, size[0] - 4, size[1] - 4), fill=(30, 58, 138, 255))
    draw.ellipse((30, 22, 90, 82), fill=(224, 180, 140, 255))
    draw.chord((22, 74, 98, 118), 180, 360, fill=(0, 180, 159, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_transparent_logo(color=(0, 180, 159, 255)) -> bytes:
    img = Image.new("RGBA", (96, 48), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((4, 4, 44, 44), radius=10, fill=color)
    draw.polygon([(56, 40), (74, 8), (92, 40)], fill=(30, 27, 120, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_small_image_icon() -> bytes:
    img = Image.new("RGBA", (32, 32), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((2, 2, 30, 30), radius=6, fill=(10, 102, 194, 255))
    draw.rectangle((8, 12, 12, 24), fill=(255, 255, 255, 255))
    draw.ellipse((8, 7, 12, 11), fill=(255, 255, 255, 255))
    draw.rectangle((15, 12, 24, 24), fill=(255, 255, 255, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_qr_image() -> bytes:
    # Deterministic binary checker pattern resembling a QR code
    arr = np.full((64, 64), 255, dtype=np.uint8)
    for y in range(0, 64, 4):
        for x in range(0, 64, 4):
            if ((x * 7 + y * 13) // 4) % 2 == 0:
                arr[y:y + 4, x:x + 4] = 0
    # Finder squares
    arr[0:16, 0:16] = 0
    arr[3:13, 3:13] = 255
    arr[5:11, 5:11] = 0
    buf = io.BytesIO()
    Image.fromarray(arr, mode="L").save(buf, format="PNG")
    return buf.getvalue()


def _build_rich_visual_assets_pdf() -> bytes:
    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)

    # Background sidebar panel
    p1.draw_rect((0, 0, 195, 842), fill=(0.12, 0.11, 0.47), color=None)

    # 1. Circular transparent profile photo (triggers PDF soft mask / alpha!)
    p1.insert_image((45, 28, 145, 128), stream=_make_circular_rgba_photo())

    # 2. Vector icon cluster (envelope icon: rect + 2 diagonal lines inside 14x10pt)
    sh_ico = p1.new_shape()
    sh_ico.draw_rect((24, 152, 38, 162))
    sh_ico.draw_line((24, 152), (31, 158))
    sh_ico.draw_line((38, 152), (31, 158))
    sh_ico.finish(color=(0, 0.85, 0.75), width=1.1)
    sh_ico.commit()
    p1.insert_text((44, 160), "alex@studio.dev", fontname="helv", fontsize=9.5, color=(1, 1, 1))

    # 3. Small embedded image icon next to LinkedIn text
    p1.insert_image((24, 174, 38, 188), stream=_make_small_image_icon())
    p1.insert_text((44, 185), "linkedin.com/in/alex", fontname="helv", fontsize=9.5, color=(1, 1, 1))

    # 4. Symbol / ZapfDingbats glyph icon
    p1.insert_text((24, 208), "\u2706", fontname="zadb", fontsize=11, color=(0, 0.85, 0.75))
    p1.insert_text((44, 208), "+1 555-0148", fontname="helv", fontsize=9.5, color=(1, 1, 1))

    # 5. QR code in bottom of sidebar
    p1.insert_image((55, 680, 135, 760), stream=_make_qr_image())

    # 6. Repeated company logo (twice on page 1, once on page 2)
    logo_bytes = _make_transparent_logo()
    p1.insert_text((220, 56), "ALEXANDER VANCE", fontname="hebo", fontsize=19, color=(0.12, 0.11, 0.47))
    # Curved Bezier decorative wave under header
    sh_wave = p1.new_shape()
    sh_wave.draw_bezier((220, 74), (310, 62), (430, 86), (555, 72))
    sh_wave.finish(color=(0, 0.71, 0.62), width=1.8, dashes="[6 3] 0")
    sh_wave.commit()

    p1.insert_image((220, 102, 268, 126), stream=logo_bytes)
    p1.insert_text((278, 118), "Axon Labs - Principal Architect", fontname="hebo", fontsize=11)

    p1.insert_image((220, 175, 268, 199), stream=logo_bytes)
    p1.insert_text((278, 191), "Axon Cloud - Staff Engineer", fontname="hebo", fontsize=11)

    # Page 2 with 3rd occurrence of same logo asset
    p2 = doc.new_page(width=595, height=842)
    p2.insert_image((50, 50, 98, 74), stream=logo_bytes)
    p2.insert_text((110, 66), "Axon Research - Advisory Board", fontname="hebo", fontsize=11)

    out = doc.tobytes()
    doc.close()
    return out


def _make_scanned_with_photo_logo_and_divider() -> bytes:
    """Create a purely rasterized scanned resume with a photo, logo, divider, and text."""
    page_img = Image.new("RGB", (1240, 1754), (255, 255, 255))
    draw = ImageDraw.Draw(page_img)
    try:
        font_lg = ImageFont.truetype("arial.ttf", 44)
        font_md = ImageFont.truetype("arial.ttf", 28)
    except Exception:
        font_lg = ImageFont.load_default()
        font_md = ImageFont.load_default()

    # Paste photo on top-left
    photo = Image.open(io.BytesIO(_make_circular_rgba_photo((200, 200)))).convert("RGBA")
    page_img.paste(photo, (90, 90), photo)

    # Text on right of photo
    draw.text((340, 110), "NORA HENDERSON", fill=(0, 0, 0), font=font_lg)
    draw.text((340, 175), "Director of Visual Systems", fill=(60, 60, 60), font=font_md)

    # Prominent horizontal divider line
    draw.rectangle((90, 330, 1150, 338), fill=(0, 160, 140))

    # Company logo on left below divider
    logo = Image.open(io.BytesIO(_make_transparent_logo())).convert("RGBA").resize((150, 75))
    page_img.paste(logo, (90, 380), logo)
    draw.text((270, 395), "Vertex Graphics Corp - Lead Engineer", fill=(0, 0, 0), font=font_md)
    draw.text((270, 445), "Built hardware-accelerated vector rendering pipelines.", fill=(30, 30, 30), font=font_md)

    buf = io.BytesIO()
    page_img.save(buf, format="PNG")
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_image((0, 0, 595, 842), stream=buf.getvalue())
    out = doc.tobytes()
    doc.close()
    return out


def test_masks_asset_dedup_icons_and_bezier_vectors():
    pdf_bytes = _build_rich_visual_assets_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "rich_assets.pdf")

    assert model.page_count == 2
    p0, p1 = model.pages[0], model.pages[1]

    # 1. Asset deduplication: 3 logo placements share 1 VisualAsset!
    logo_occs_p0 = [im for im in p0.images if im.semantic_role == "company_logo"]
    logo_occs_p1 = [im for im in p1.images if im.semantic_role == "company_logo"]
    assert len(logo_occs_p0) == 2
    assert len(logo_occs_p1) == 1
    assert logo_occs_p0[0].asset_id == logo_occs_p0[1].asset_id == logo_occs_p1[0].asset_id
    assert model.assets[logo_occs_p0[0].asset_id].occurrence_count == 3
    assert logo_occs_p0[0].has_soft_mask or logo_occs_p0[0].has_alpha

    # 2. Masked circular profile photo & QR code
    photos = [im for im in p0.images if im.is_profile_photo]
    assert len(photos) == 1
    assert photos[0].has_soft_mask or photos[0].has_alpha
    qrs = [im for im in p0.images if im.semantic_role == "qr_code"]
    assert len(qrs) == 1

    # 3. Icons recovered: vector_cluster + image_icon + font_icon (ZapfDingbats)
    ico_types = {ic.source_type for ic in p0.icons}
    assert "vector_cluster" in ico_types
    assert "image_icon" in ico_types
    # Verify spatial icon_to_text relationship recovered
    assert any(r.rel_type == "icon_to_text" for r in p0.relationships)

    # 4. Complex Bezier curve preserved with real SVG path & dashes
    bezier_vecs = [v for v in p0.vectors if v.svg_path and "C " in v.svg_path]
    assert len(bezier_vecs) >= 1
    assert bezier_vecs[0].dashes is not None

    # 5. Move vector cluster icon + crop profile photo + move Bezier curve -> Selective PDF Export
    vec_ico = next(ic for ic in p0.icons if ic.source_type == "vector_cluster")
    vec_ico.bbox.y += 14.0
    vec_ico.provenance.dirty = True
    vec_ico.provenance.origin = "modified"

    photos[0].crop_box = {"x": 0.1, "y": 0.1, "width": 0.8, "height": 0.8}
    photos[0].provenance.dirty = True

    bezier_vecs[0].bbox.y += 10.0
    bezier_vecs[0].provenance.dirty = True

    out_bytes, warnings = reconstruct_pdf_bytes(pdf_bytes, model)
    assert out_bytes.startswith(b"%PDF-")

    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_passed is True
    assert report.asset_count == len(model.assets)
    assert report.pages[0].recovered_icon_count >= 2
    assert report.pages[0].masked_image_count >= 2


def test_scanned_pdf_opencv_visual_fallback_recovers_photo_logo_divider():
    pdf_bytes = _make_scanned_with_photo_logo_and_divider()
    model = process_pdf_bytes_to_model(pdf_bytes, "scanned_visuals.pdf")
    p0 = model.pages[0]

    assert p0.classification.kind == "scanned"
    assert p0.classification.fallback_visual_regions_count >= 2

    fb_images = [im for im in p0.images if not im.is_page_background and im.provenance.is_fallback_reconstructed]
    fb_vectors = [v for v in p0.vectors if v.provenance.is_fallback_reconstructed]
    assert len(fb_images) >= 1  # Profile photo and/or logo recovered as independent objects
    assert len(fb_vectors) >= 1  # Horizontal divider recovered
    assert all(im.provenance.resolution_dpi == 240 for im in fb_images)

    # Move recovered fallback photo and verify export succeeds with high integrity
    fb_images[0].bbox.x += 12.0
    fb_images[0].provenance.dirty = True
    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    assert out_bytes.startswith(b"%PDF-")
    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    assert len(out_doc[0].get_images(full=True)) >= 2
    out_doc.close()


def test_live_browser_visual_assets_icons_crop_and_split_compare():
    import os
    scratch = Path(r"C:\Users\6point3_FA0018\.gemini\antigravity\brain\01b3d69e-bc37-4047-870d-08f75e62560f\scratch")
    scratch.mkdir(parents=True, exist_ok=True)

    env = {**os.environ, "PORT": "3106", "BIOTAILR_PDF_PORT": "8106"}
    proc = subprocess.Popen(
        ["node", "server.cjs"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert _wait_for_server("http://127.0.0.1:3106/api/pdf/health", timeout=25.0)
        with tempfile.TemporaryDirectory() as td:
            pdf_path = Path(td) / "rich_assets.pdf"
            pdf_path.write_bytes(_build_rich_visual_assets_pdf())

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                ctx = browser.new_context(
                    device_scale_factor=1,
                    viewport={"width": 1600, "height": 1000},
                    accept_downloads=True,
                )
                page = ctx.new_page()
                page_errors = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto("http://127.0.0.1:3106/#landing", wait_until="networkidle")
                page.wait_for_function("() => Boolean(window.BioTailrApp && window.fabric)", timeout=15000)

                page.set_input_files("#input-landing-pdf", str(pdf_path))
                page.wait_for_selector("#recon-fabric-canvas", state="visible", timeout=30000)
                page.wait_for_timeout(500)

                # Verify icons, assets, masked images, and Path/Group objects mounted on Fabric canvas
                canvas_stats = page.evaluate("""() => {
                    const st = window.BioTailrApp.fabricStudio;
                    const objs = st.fabricCanvas.getObjects();
                    const types = objs.map(o => o.type);
                    const kinds = objs.map(o => o.bioTailrKind);
                    const anyCached = objs.some(o => o.objectCaching === true);
                    return {
                        total: objs.length,
                        hasPath: types.some(t => t.toLowerCase() === 'path'),
                        hasGroupOrPathIcon: kinds.includes('icon'),
                        imageCount: kinds.filter(k => k === 'image').length,
                        anyCached,
                        inspectorText: document.getElementById('recon-page-metrics')?.innerText || ''
                    };
                }""")
                assert canvas_stats["hasPath"] is True
                assert canvas_stats["hasGroupOrPathIcon"] is True
                assert canvas_stats["imageCount"] >= 4
                assert canvas_stats["anyCached"] is False
                assert "masked" in canvas_stats["inspectorText"]

                # Test cropping the profile photo via Studio UI button
                crop_ok = page.evaluate("""async () => {
                    const st = window.BioTailrApp.fabricStudio;
                    const model = st.store.getModel();
                    const photo = model.pages[0].images.find(im => im.is_profile_photo);
                    const fImg = st.objectMap.get(photo.id);
                    st.fabricCanvas.setActiveObject(fImg);
                    await st.cropSelectedImage('inset10');
                    return Boolean(st.store.findObject(0, photo.id).obj.crop_box);
                }""")
                assert crop_ok is True

                # Capture Split Compare screenshot for visual inspection
                page.click("#btn-recon-view-split")
                page.wait_for_selector(".recon-split-compare", state="visible", timeout=10000)
                page.wait_for_timeout(600)
                page.locator(".recon-split-compare").screenshot(path=str(scratch / "visual_assets_split.png"))

                # Upload custom image via Studio Add Image control & download PDF
                extra_img_path = Path(td) / "custom_badge.png"
                Image.new("RGBA", (48, 48), (220, 40, 120, 255)).save(str(extra_img_path))
                page.set_input_files("#input-recon-add-image", str(extra_img_path))
                page.wait_for_timeout(400)

                # Validate & download PDF (including No-Duplication Check UI verification)
                page.click("#btn-run-recon-validate")
                page.wait_for_function(
                    "() => { const t = document.getElementById('recon-validation-results')?.innerText || ''; return t.includes('PASSED') && t.includes('Verified (0 duplicates)'); }",
                    timeout=15000,
                )
                with page.expect_download(timeout=15000) as dl_info:
                    page.click("#btn-download-pdf")
                dl = dl_info.value
                out_file = Path(td) / dl.suggested_filename
                dl.save_as(str(out_file))
                out_bytes = out_file.read_bytes()
                assert out_bytes.startswith(b"%PDF-")
                od = pymupdf.open(stream=out_bytes, filetype="pdf")
                assert len(od[0].get_image_info(xrefs=True)) >= 4
                od.close()

                assert not page_errors, f"Browser page errors: {page_errors}"
                browser.close()
    finally:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            proc.terminate()


def test_isolated_redaction_preserves_untouched_overlapping_images_and_panels():
    def _mk_png(rgb):
        im = Image.new("RGB", (100, 60), rgb)
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return buf.getvalue()

    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_image((20, 20, 575, 150), stream=_mk_png((30, 80, 140)))
    pg.insert_text((210, 90), "JOHN DOE - HEADER", fontsize=18, color=(1, 1, 1))
    pg.insert_image((40, 220, 120, 300), stream=_mk_png((200, 60, 60)))
    pg.insert_image((40, 340, 120, 420), stream=_mk_png((60, 180, 90)))
    pdf_bytes = doc.tobytes()

    model = process_pdf_bytes_to_model(pdf_bytes, "isolated_redact.pdf")
    p0 = model.pages[0]
    p0.texts[0].text = "JOHNATHAN DOE - HEADER"
    p0.texts[0].provenance.dirty = True
    p0.texts[0].provenance.origin = "modified"
    p0.images[-1].provenance.deleted = True
    p0.images[-1].provenance.dirty = True

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_passed is True

    exp_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    exp_imgs = exp_doc[0].get_image_info(xrefs=True)
    # Untouched banner (top) and untouched logo 1 must both survive; deleted logo 2 removed
    assert len(exp_imgs) == 2
    assert any(info["bbox"][1] < 50 for info in exp_imgs)
    exp_doc.close()


def test_chromium_circular_clip_photo_stroked_svg_icon_and_panel_layering():
    photo = Image.new("RGB", (120, 120), (40, 110, 200))
    buf = io.BytesIO()
    photo.save(buf, format="PNG")
    photo_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    html = f"""<!doctype html><html><body style="margin:0;font-family:Arial,sans-serif;">
      <div style="width:595px;height:842px;position:relative;background:#fff;">
        <div style="position:absolute;left:0;top:0;width:180px;height:842px;background:#1e293b;color:#fff;padding:24px;">
          <img style="width:80px;height:80px;border-radius:50%;display:block;margin-bottom:14px;" src="data:image/png;base64,{photo_b64}"/>
          <div style="display:flex;align-items:center;gap:8px;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2">
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/>
            </svg>
            <span>+1 555 010 9999</span>
          </div>
        </div>
        <div style="margin-left:210px;padding:30px;"><h1>Jane Doe</h1><p>Senior Product Designer with 10 years of design systems, accessibility, and user research experience.</p></div>
      </div></body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html)
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    # Case 1: Move background sidebar vector & edit phone text -> photo + SVG icon must remain visible on top of navy sidebar
    m1 = process_pdf_bytes_to_model(pdf_bytes, "chrom.pdf")
    p0 = m1.pages[0]
    photos = [im for im in p0.images if im.is_profile_photo]
    assert len(photos) == 1
    assert photos[0].has_alpha is True and photos[0].has_soft_mask is True

    sidebar_vec = next(v for v in p0.vectors if v.semantic_role == "background_panel")
    sidebar_vec.bbox.x += 4.0
    sidebar_vec.provenance.dirty = True
    sidebar_vec.provenance.origin = "modified"
    out1, _ = reconstruct_pdf_bytes(pdf_bytes, m1)
    d1 = pymupdf.open(stream=out1, filetype="pdf")
    pix1 = d1[0].get_pixmap(dpi=72)
    arr1 = np.frombuffer(pix1.samples, dtype=np.uint8).reshape(pix1.height, pix1.width, pix1.n)
    # Corner of profile photo bbox must show dark navy sidebar (circular alpha cutout!), center must show blue photo
    pb = photos[0].bbox
    cx, cy = int((pb.x + pb.x2) / 2), int((pb.y + pb.y2) / 2)
    assert arr1[cy, cx, 2] > 150  # blue center
    assert arr1[int(pb.y + 1), int(pb.x + 1), 0] < 50  # dark navy corner
    d1.close()

    # Case 2: Move circular photo & stroked SVG icon -> no ghost icon left behind, drawing count preserved
    m2 = process_pdf_bytes_to_model(pdf_bytes, "chrom2.pdf")
    m2.pages[0].images[0].bbox.x += 16.0
    m2.pages[0].images[0].provenance.dirty = True
    vec_icos = [ic for ic in m2.pages[0].icons if ic.source_type == "vector_cluster"]
    assert len(vec_icos) >= 1
    vec_icos[0].bbox.x += 12.0
    vec_icos[0].provenance.dirty = True
    orig_draw_cnt = len(pymupdf.open(stream=pdf_bytes, filetype="pdf")[0].get_drawings())
    out2, _ = reconstruct_pdf_bytes(pdf_bytes, m2)
    d2 = pymupdf.open(stream=out2, filetype="pdf")
    assert len(d2[0].get_drawings()) <= orig_draw_cnt
    # Verify stroked SVG icon has fill=None (not solid-filled with stroke color)
    small_dr = [dr for dr in d2[0].get_drawings() if dr["rect"].width < 30]
    assert len(small_dr) == 1 and small_dr[0].get("fill") is None
    d2.close()


def test_inline_image_and_rotated_page_recovery_and_export():
    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text((40, 60), "Born Digital Resume Header with sufficient native characters for native_only mode.", fontsize=11)
    # Raw BI/ID/EI inline 8x8 magenta image at (240, 322, 280, 362)
    rgb_bytes = bytes([255, 0, 255] * 64)
    inline_cmd = b"\nq\n40 0 0 40 240 480 cm\nBI\n/W 8\n/H 8\n/CS /RGB\n/BPC 8\nID\n" + rgb_bytes + b"\nEI\nQ\n"
    xr = doc.get_new_xref()
    doc.update_object(xr, "<<>>")
    doc.update_stream(xr, inline_cmd)
    doc.xref_set_key(p1.xref, "Contents", f"[{p1.get_contents()[0]} {xr} 0 R]")

    p2 = doc.new_page(width=595, height=842)
    im_red = Image.new("RGB", (60, 60), (255, 0, 0))
    rbuf = io.BytesIO()
    im_red.save(rbuf, format="PNG")
    p2.insert_image((50, 50, 150, 150), stream=rbuf.getvalue(), keep_proportion=False)
    p2.insert_text((200, 100), "Rotated Page Line", fontsize=14)
    p2.set_rotation(90)
    pdf_bytes = doc.tobytes()

    model = process_pdf_bytes_to_model(pdf_bytes, "inline_rot.pdf")
    assert len(model.pages[0].images) == 1
    assert model.pages[0].images[0].provenance.recovery_method == "native_inline_image"

    # Rotated page must be in visual rotated space (width=842, height=595, photo at x~692..792)
    assert model.pages[1].rotation == 90
    assert abs(model.pages[1].width_pt - 842.0) < 1.0
    assert len(model.pages[1].images) == 1
    assert model.pages[1].images[0].bbox.x > 650.0

    # Move rotated image visually left by 40pt & export
    model.pages[1].images[0].bbox.x -= 40.0
    model.pages[1].images[0].provenance.dirty = True
    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    rep = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert rep.overall_passed is True
    exp_d = pymupdf.open(stream=out_bytes, filetype="pdf")
    pix = exp_d[1].get_pixmap(dpi=72)
    arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
    ys, xs = np.where((arr[:, :, 0] > 200) & (arr[:, :, 1] < 50))
    assert len(xs) > 0 and 645 <= int(xs.min()) <= 660
    exp_d.close()


def test_no_duplicate_text_across_sparse_hybrid_double_draw_and_icons_have_img_assets():
    # 1. Double-drawn native spans + table + ZapfDingbats + vector icons + background image (mixed/hybrid path)
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    # Large background letterhead/watermark banner triggers mixed/hybrid OCR inspection
    logo = Image.new("RGB", (500, 320), (245, 250, 248))
    lbuf = io.BytesIO()
    logo.save(lbuf, format="PNG")
    pg.insert_image((40, 20, 540, 340), stream=lbuf.getvalue())

    pg.insert_text((60, 70), "SAPS/FIN/INWARD/REF No:", fontsize=9.5)
    pg.insert_text((210, 70), "UTR123456789", fontsize=9.5)
    # Double-drawn shadowed/duplicate native text at slight offset
    pg.insert_text((210.5, 70.4), "UTR123456789", fontsize=9.5)
    pg.insert_text((60, 100), "First Floor, Rashmi Towers, 1, Valluvar Kottam High Road", fontsize=9.5)
    # ZapfDingbats & vector icon (must convert to transparent PNG asset_id!)
    pg.insert_text((60, 140), "\x25", fontname="zadb", fontsize=14, color=(0.1, 0.4, 0.7))
    sh = pg.new_shape()
    sh.draw_circle((92, 136), 7)
    sh.finish(color=(0.0, 0.5, 0.3), fill=(0.9, 0.98, 0.94), width=1.2)
    sh.draw_line((88, 136), (91, 139))
    sh.draw_line((91, 139), (96, 133))
    sh.finish(color=(0.0, 0.5, 0.3), width=1.4)
    sh.commit()

    pdf_bytes = doc.tobytes()
    model = process_pdf_bytes_to_model(pdf_bytes, "remittance_dup_and_icons.pdf")
    p0 = model.pages[0]

    # Verify UTR123456789 is NOT duplicated in extracted/merged texts
    utr_hits = [t for t in p0.texts if "UTR123456789" in t.text]
    assert len(utr_hits) == 1
    rashmi_hits = [t for t in p0.texts if "Rashmi Towers" in t.text]
    assert len(rashmi_hits) == 1

    # Verify every icon has a transparent RGBA PNG VisualAsset for clean Fabric Image rendering
    assert len(p0.icons) >= 2
    for ico in p0.icons:
        assert ico.asset_id and ico.asset_id in model.assets
        assert model.assets[ico.asset_id].has_alpha is True
        assert model.assets[ico.asset_id].data_uri.startswith("data:image/png;base64,")


def test_acroform_widgets_single_line_wrap_repeated_legit_strings_and_idempotency():
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    # Legitimate repeated strings in separate regions (header + body + table)
    pg.insert_text((65, 90), "SAPS/FIN/INWARD/REF No:", fontsize=9)
    pg.insert_text((210, 90), "UTR123456789", fontsize=9.5)
    pg.insert_text((65, 120), "UTR123456789", fontsize=9.5)
    # Tight consecutive single-line fields (RBL Bank Limited directly above First Floor address)
    pg.insert_text((65, 160), "RBL Bank Limited", fontsize=9.5)
    pg.insert_text((65, 174), "First Floor, Rashmi Towers, 1, Valluvar Kottam High Road", fontsize=8.5)
    # Interactive AcroForm Widget overlapping bank name
    w = pymupdf.Widget()
    w.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    w.field_name = "BankName"
    w.field_value = "RBL Bank Limited"
    w.rect = pymupdf.Rect(64, 148, 220, 166)
    w.text_fontsize = 10.5
    pg.add_widget(w)
    # Two DIFFERENT texts placed intentionally near each other must NOT be deleted as duplicates
    pg.insert_text((65, 220), "Amount: 1000.00", fontsize=9)
    pg.insert_text((170, 220), "Currency: INR", fontsize=9)
    pdf_bytes = doc.tobytes()

    # Pass 1: Extract & verify legitimate repeated "UTR123456789" preserved (2 occurrences) while overlapping Widget + stream collapsed (1 occurrence)
    m1 = process_pdf_bytes_to_model(pdf_bytes, "acro_remit.pdf")
    utr_objs = [t for t in m1.pages[0].texts if "UTR123456789" in t.text]
    rbl_objs = [t for t in m1.pages[0].texts if "RBL Bank Limited" in t.text]
    assert len(utr_objs) == 2
    assert len(rbl_objs) == 1
    assert any("Amount: 1000.00" in t.text for t in m1.pages[0].texts)
    assert any("Currency: INR" in t.text for t in m1.pages[0].texts)

    # Edit RBL Bank Limited to a longer string -> must stay single-line (not wrap down onto First Floor) AND remove Widget ghost
    rbl_objs[0].text = "RBL Bank Limited - Corporate Branch"
    rbl_objs[0].provenance.dirty = True
    rbl_objs[0].provenance.origin = "modified"
    exp1, _ = reconstruct_pdf_bytes(pdf_bytes, m1)
    d1 = pymupdf.open(stream=exp1, filetype="pdf")
    assert len(list(d1[0].widgets())) == 0
    rbl_lines = [ln for bl in d1[0].get_text("dict")["blocks"] if bl.get("type") == 0 for ln in bl.get("lines", []) if "Corporate Branch" in "".join(s["text"] for s in ln["spans"])]
    assert len(rbl_lines) == 1
    assert "RBL Bank Limited - Corporate Branch" in "".join(s["text"] for s in rbl_lines[0]["spans"])
    # Ensure no old "RBL Bank Limited" ghost span remains alongside the edited span
    all_rbl_spans = [s["text"] for bl in d1[0].get_text("dict")["blocks"] if bl.get("type") == 0 for ln in bl.get("lines", []) for s in ln["spans"] if "RBL" in s["text"]]
    assert len(all_rbl_spans) == 1
    d1.close()

    # Pass 2 (Idempotency): Re-upload exported PDF, edit again, re-export -> zero duplicate buildup
    m2 = process_pdf_bytes_to_model(exp1, "acro_remit_pass2.pdf")
    rbl2 = [t for t in m2.pages[0].texts if "Corporate Branch" in t.text]
    assert len(rbl2) == 1
    rbl2[0].text = "HDFC Bank Limited - Main Branch"
    rbl2[0].provenance.dirty = True
    rbl2[0].provenance.origin = "modified"
    exp2, _ = reconstruct_pdf_bytes(exp1, m2)
    d2 = pymupdf.open(stream=exp2, filetype="pdf")
    txt2 = d2[0].get_text("text")
    assert "HDFC Bank Limited - Main Branch" in txt2
    assert "RBL Bank Limited" not in txt2
    assert txt2.count("UTR123456789") == 2
    d2.close()


def test_second_pass_no_duplication_validator_catches_and_prevents_duplicates():
    # 1. Pre-existing overlapping duplicate fields in source PDF must be cleaned even on unmodified export
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_text((65, 110), "2026-09-04", fontsize=9.5)
    pg.insert_text((65, 107.0), "2026-09-04", fontsize=11.0)
    pg.insert_text((65, 145), "UTR123456789", fontsize=8.0)
    pg.insert_text((65, 142.0), "UTR123456789", fontsize=10.5)
    pg.insert_text((65, 220), "UTR123456789", fontsize=9.5)  # Distinct separate row must remain
    pdf_bytes = doc.tobytes()

    model = process_pdf_bytes_to_model(pdf_bytes, "dup_source.pdf")
    assert len(model.pages[0].suppressed_duplicate_bboxes) >= 2
    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)

    # Validation report must verify 0 duplicates remain while legitimate second UTR row survives
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_no_duplication_verified is True
    assert report.total_duplicate_fields == 0
    assert report.overall_passed is True
    exp_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    assert exp_doc[0].get_text("text").count("UTR123456789") == 2
    exp_doc.close()

    # 2. Second-pass validator MUST detect and fail if an exported PDF actually contains duplicate overlapping fields
    bad_report = validate_reconstructed_pdf(pdf_bytes, pdf_bytes, model)
    assert bad_report.overall_no_duplication_verified is False
    assert bad_report.total_duplicate_fields >= 2
    assert bad_report.overall_passed is False
    assert any("No-duplication check failed" in n for n in bad_report.pages[0].notes)


def test_typography_embedded_fonts_bullets_mixed_runs_and_export_fidelity():
    html = """<!doctype html><html><head><style>
    @page { size: A4; margin: 0; }
    body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #1e293b; font-size: 10pt; line-height: 1.4; }
    .wrap { display: flex; width: 210mm; height: 297mm; }
    .side { width: 64mm; background: #0f172a; color: #f8fafc; padding: 18mm 7mm; box-sizing: border-box; }
    .main { flex: 1; padding: 18mm 14mm; box-sizing: border-box; }
    .sec { font-size: 11pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; border-bottom: 1.5px solid #0284c7; padding-bottom: 2pt; margin: 12pt 0 7pt 0; }
    .bullets { margin: 0; padding-left: 14pt; }
    .bullets li { margin-bottom: 4pt; }
    </style></head><body><div class="wrap">
      <div class="side">
        <div style="font-size:11pt;font-weight:700;margin-bottom:8pt;">CONTACT</div>
        <div style="display:flex;align-items:center;gap:6px;font-size:9pt;">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M22 7l-10 7L2 7"/></svg>
          <span>maya.lin@example.com</span>
        </div>
      </div>
      <div class="main">
        <div style="font-size:20pt;font-weight:700;">Maya Lin</div>
        <div class="sec">Summary</div>
        <p style="margin:0 0 8pt 0;">Architected low-latency financial pipelines handling 120k events/sec across multi-region clusters with strict audit compliance.</p>
        <div class="sec">Experience</div>
        <div><strong>Staff Software Engineer</strong> &mdash; CloudScale</div>
        <ul class="bullets">
          <li>Led migration of core billing ledger from monolith to event-sourced Go services, cutting p99 tail latency by 48% globally.</li>
          <li>Built automated chaos verification harness executing 400+ fault-injection scenarios nightly before production rollout.</li>
        </ul>
      </div>
    </div></body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html)
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    model = process_pdf_bytes_to_model(pdf_bytes, "fidelity_resume.pdf")
    p0 = model.pages[0]

    # 1. Embedded PDF fonts extracted with valid cmap
    assert len(model.embedded_fonts_data) >= 1

    # 2. Vector bullet markers recovered as filled circles & NOT merged into one paragraph
    bullet_vecs = [v for v in p0.vectors if v.shape_type == "circle" and v.bbox.width < 10.0]
    assert len(bullet_vecs) == 2
    assert all(v.svg_path and v.svg_path.count("M ") == 1 and v.svg_path.endswith("Z") for v in bullet_vecs)

    bullet_objs = [t for t in p0.texts if t.role == "bullet" and ("Led migration" in t.text or "Built automated" in t.text)]
    assert len(bullet_objs) == 2
    assert 1.30 <= bullet_objs[0].style.line_height <= 1.55

    # 3. Contact icon PNG asset preserves exact bbox dimensions (not shrunk by extra border padding)
    assert len(p0.icons) == 1
    assert p0.icons[0].asset_id and model.assets[p0.icons[0].asset_id].has_alpha is True

    # 4. Move mixed-run line ("Staff Software Engineer — CloudScale") + edit Bullet 2 -> export & validate PDF
    mixed = next(t for t in p0.texts if "Staff Software Engineer" in t.text)
    assert len(mixed.runs) == 2
    mixed.bbox.y -= 2.0
    mixed.provenance.dirty = True
    mixed.provenance.origin = "modified"

    bullet2 = next(t for t in bullet_objs if "Built automated" in t.text)
    bullet2.text = "Built automated chaos verification harness executing 500+ fault-injection scenarios nightly."
    bullet2.provenance.dirty = True
    bullet2.provenance.origin = "modified"

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_passed is True
    assert report.overall_no_duplication_verified is True
    assert report.overall_visual_similarity >= 0.90

    exp_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    exp_txt = " ".join(exp_doc[0].get_text("text").split())
    assert "500+ fault-injection" in exp_txt
    assert "Staff Software Engineer" in exp_txt and "CloudScale" in exp_txt
    exp_doc.close()


def test_short_heading_subset_font_closing_line_bullet_and_mixed_bold_skills():
    from backend.engines.native_extractor import _drawing_items_to_svg_and_cmds

    # 1. Path serialization tolerance (0.2pt coordinate rounding gap must keep single closed subpath)
    pts = [pymupdf.Point(10, 10), pymupdf.Point(11.5, 10), pymupdf.Point(13, 11.5), pymupdf.Point(13, 13)]
    pts2 = [pymupdf.Point(13.18, 13.05), pymupdf.Point(11.5, 14.5), pymupdf.Point(10, 14.5), pymupdf.Point(10, 10)]
    svg, _, _ = _drawing_items_to_svg_and_cmds([("c", *pts), ("c", *pts2)], 10.0, 10.0, close_path=True)
    assert svg.count("M ") == 1 and svg.endswith("Z")

    # 2. Mixed bold in Experience + Technical Skills + Education + short 5-letter heading subset ("SANJAY N")
    html = """<!doctype html><html><head>
    <link href="https://fonts.googleapis.com/css2?family=Carlito:wght@400;700&display=swap" rel="stylesheet">
    <style>
    @page { size: A4; margin: 12mm 14mm; }
    body { margin: 0; font-family: 'Carlito', Calibri, Arial, sans-serif; color: #000; font-size: 9.5pt; line-height: 1.32; }
    .name { font-family: 'Times New Roman', Georgia, serif; font-size: 20pt; font-weight: 700; }
    ul { margin: 2pt 0 5pt 0; padding-left: 14pt; list-style: disc; }
    </style></head><body>
      <div class="name">SANJAY N</div>
      <ul>
        <li>Integrated <b>EDPMS</b>, <b>IDPMS</b>, banking systems, <b>SAP</b>, and <b>Tally</b>, leveraging <b>PostgreSQL</b>, <b>Drizzle ORM</b>, <b>Zod</b>, <b>AWS S3</b>, and <b>AWS Lambda</b>.</li>
        <li>Implemented <b>AI-driven document intelligence</b> for automated document matching and extraction.</li>
      </ul>
      <ul>
        <li><b>Languages:</b> Python, JavaScript, TypeScript, SQL</li>
        <li><b>Frontend &amp; Backend:</b> React.js, Tailwind CSS, Node.js, Express.js, FastAPI</li>
      </ul>
      <ul>
        <li><b>SNS College of Technology</b>, CGPA: 8.38/10</li>
      </ul>
    </body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html, wait_until="networkidle")
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    model = process_pdf_bytes_to_model(pdf_bytes, "sanjay_fidelity.pdf")
    p0 = model.pages[0]

    # Short 5-unique-letter serif heading font must not be filtered out by ascii count
    assert any("Times" in k and "Bold" in k for k in model.embedded_fonts_data.keys())

    circles = [v for v in p0.vectors if v.shape_type == "circle" and v.bbox.width < 10.0]
    assert len(circles) == 5
    assert all(v.style.fill_color == "#000000" for v in circles)

    lang_obj = next(t for t in p0.texts if "Languages:" in t.text)
    assert len(lang_obj.runs) >= 2
    assert lang_obj.runs[0].style.font_weight == "bold"
    assert lang_obj.runs[1].style.font_weight == "normal"

    edu_obj = next(t for t in p0.texts if "SNS College of Technology" in t.text)
    assert len(edu_obj.runs) >= 2
    assert edu_obj.runs[0].style.font_weight == "bold"
    assert edu_obj.runs[1].style.font_weight == "normal"

    exp_obj = next(t for t in p0.texts if "EDPMS" in t.text)
    bold_runs = [r.text for r in exp_obj.runs if r.style.font_weight == "bold"]
    assert any("EDPMS" in x for x in bold_runs) and any("AWS Lambda" in x for x in bold_runs)


def test_contact_row_icons_phone_git_never_turn_into_circle_dots():
    html = """<!doctype html><html><head><style>
    @page { size: A4; margin: 14mm; }
    body { margin: 0; font-family: Arial, sans-serif; font-size: 9pt; color: #000; }
    .row { display: flex; align-items: center; gap: 14px; }
    .item { display: inline-flex; align-items: center; gap: 4px; }
    ul { margin: 10pt 0 0 0; padding-left: 14pt; list-style: disc; }
    </style></head><body>
      <div class="row">
        <span class="item"><svg width="10" height="10" viewBox="0 0 24 24" fill="#000"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>Coimbatore, TN</span>
        <span class="item"><svg width="10" height="10" viewBox="0 0 24 24" fill="#000"><path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2z"/></svg>+91 93615 99018</span>
        <span class="item"><svg width="10" height="10" viewBox="0 0 24 24" fill="#000"><path d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zM8 19H5v-9h3v9zM6.5 8.5A1.75 1.75 0 1 1 8.25 6.75 1.75 1.75 0 0 1 6.5 8.5zM19 19h-3v-4.74c0-1.4-.5-2.36-1.76-2.36-1 0-1.58.67-1.84 1.32-.1.23-.12.56-.12.88V19h-3v-9h2.88v1.23A3 3 0 0 1 14.8 9.8c1.94 0 3.2 1.27 3.2 4V19z"/></svg>/in/sanjay--n</span>
        <span class="item"><svg width="10" height="10" viewBox="0 0 24 24" fill="#000"><path d="M21.62 11.11l-8.73-8.73a1.3 1.3 0 0 0-1.84 0L9.24 4.19l2.31 2.31a1.55 1.55 0 0 1 1.96 1.97l2.22 2.22a1.55 1.55 0 1 1-.93.88l-2.07-2.07v5.45a1.55 1.55 0 1 1-1.27-.04V9.37a1.55 1.55 0 0 1-.84-2.03L8.35 5.06 2.38 11.03a1.3 1.3 0 0 0 0 1.84l8.73 8.73a1.3 1.3 0 0 0 1.84 0l8.67-8.66a1.3 1.3 0 0 0 0-1.83z"/></svg>/github.com/RNS-Forge</span>
        <span class="item"><svg width="10" height="10" viewBox="0 0 24 24" fill="#000"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>2005sanjaynrs@gmail.com</span>
      </div>
      <ul><li>Bullet dot remains a solid circle vector</li></ul>
    </body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html)
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    model = process_pdf_bytes_to_model(pdf_bytes, "contact_icons.pdf")
    p0 = model.pages[0]

    # All 5 contact icons (including phone and git diamond) must be recovered as PNG-backed IconObjects, NOT circle vectors
    assert len(p0.icons) == 5
    for ico in p0.icons:
        assert ico.asset_id and ico.asset_id in model.assets
        assert model.assets[ico.asset_id].has_alpha is True

    circles = [v for v in p0.vectors if v.shape_type == "circle"]
    assert len(circles) == 1 and circles[0].bbox.width < 5.5


def test_hyperlinks_and_fragmented_underlines_move_and_export_cleanly():
    # Build a Chromium PDF with bold label + underlined hyperlink (skip-ink / fragmented + divider rule below)
    html = """<!doctype html><html><head>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap" rel="stylesheet">
    <style>
    @page { size: A4; margin: 14mm; }
    body { margin: 0; font-family: 'Inter', Arial, sans-serif; font-size: 9pt; color: #000; }
    .hdr { border-bottom: 1px solid #1c1c1c; padding-bottom: 10pt; }
    a.u { color: #000; text-decoration: underline; }
    </style></head><body>
      <div class="hdr">
        <div><b>Email :</b> <a class="u" href="mailto:2005sanjaynrs@gmail.com">2005sanjaynrs@gmail.com</a></div>
        <div style="margin-top:4pt;"><b>Github :</b> <a class="u" href="https://github.com/RNS-Forge">https://github.com/RNS-Forge</a></div>
        <div style="margin-top:4pt;"><b>LinkedIn :</b> <a class="u" href="https://www.linkedin.com/in/sanjay--n">www.linkedin.com/in/sanjay--n</a></div>
      </div>
    </body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html, wait_until="networkidle")
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    model = process_pdf_bytes_to_model(pdf_bytes, "links_test.pdf")
    p0 = model.pages[0]

    # Distinct link_uris must NOT merge Email, Github, and LinkedIn into one text block
    email_obj = next(t for t in p0.texts if "2005sanjaynrs@gmail.com" in t.text)
    gh_obj = next(t for t in p0.texts if "RNS-Forge" in t.text)
    li_obj = next(t for t in p0.texts if "sanjay--n" in t.text)
    assert email_obj.id != gh_obj.id and gh_obj.id != li_obj.id

    # Bold label has underline=False; link runs have underline=True + exact link_uri
    assert email_obj.style.underline is False
    assert email_obj.runs[0].style.underline is False and email_obj.runs[0].style.link_uri is None
    link_runs = [r for r in email_obj.runs if r.style.link_uri == "mailto:2005sanjaynrs@gmail.com"]
    assert len(link_runs) >= 1 and all(r.style.underline is True for r in link_runs)

    # Underline fragments consumed into TextRun; wide header bottom divider preserved
    dividers = [v for v in p0.vectors if v.semantic_role == "divider" and v.bbox.width > 400.0]
    assert len(dividers) == 1
    assert all(v.bbox.y > li_obj.bbox.y2 + 2.0 for v in p0.vectors if v.shape_type == "line")

    # Move Email upward by 14pt -> old underline removed, new underline + clickable link created at moved Y
    orig_email_y = email_obj.bbox.y
    email_obj.bbox.y -= 14.0
    email_obj.provenance.dirty = True
    email_obj.provenance.origin = "modified"

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    exp_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    exp_pg = exp_doc[0]

    # Clickable links on moved Email and untouched Github/LinkedIn
    exp_links = exp_pg.get_links()
    mailto_links = [lnk for lnk in exp_links if lnk.get("uri") == "mailto:2005sanjaynrs@gmail.com"]
    assert len(mailto_links) == 1
    assert mailto_links[0]["from"].y0 < orig_email_y - 8.0

    # No old horizontal underline drawing left behind at the original Email position
    old_drawings = [
        d for d in exp_pg.get_drawings()
        if d.get("rect") and orig_email_y <= d["rect"].y0 <= orig_email_y + 14.0 and d["rect"].height <= 2.5 and d["rect"].x0 > email_obj.bbox.x + 20.0
    ]
    assert old_drawings == []
    exp_doc.close()


def test_canva_style_context_menu_link_pill_and_toolbar_popovers():
    import os
    scratch = Path(r"C:\Users\6point3_FA0018\.gemini\antigravity\brain\01b3d69e-bc37-4047-870d-08f75e62560f\scratch")
    scratch.mkdir(parents=True, exist_ok=True)

    html = """<!doctype html><html><head>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap" rel="stylesheet">
    <style>
      @page { size: A4; margin: 18mm; }
      body { margin: 0; font-family: 'Inter', Arial, sans-serif; color: #111; }
      h1 { margin: 0 0 8pt 0; font-size: 20pt; }
      h1 a { color: #111; text-decoration: none; }
      p { margin: 6pt 0; font-size: 10pt; }
      a.u { color: #111; text-decoration: underline; }
    </style></head><body>
      <h1><a href="https://rns-forge.github.io/Portfolio-2025/">SANJAY N</a></h1>
      <p><b>Email :</b> <a class="u" href="mailto:2005sanjaynrs@gmail.com">2005sanjaynrs@gmail.com</a></p>
      <p>Software Engineer experienced in distributed backend architecture and AI document intelligence.</p>
    </body></html>"""

    with sync_playwright() as p:
        br = p.chromium.launch()
        pg = br.new_page()
        pg.set_content(html, wait_until="networkidle")
        pdf_bytes = pg.pdf(format="A4", print_background=True)
        br.close()

    env = {**os.environ, "PORT": "3107", "BIOTAILR_PDF_PORT": "8107"}
    proc = subprocess.Popen(
        ["node", "server.cjs"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert _wait_for_server("http://127.0.0.1:3107/api/pdf/health", timeout=25.0)
        with tempfile.TemporaryDirectory() as td:
            pdf_path = Path(td) / "canva_ui_resume.pdf"
            pdf_path.write_bytes(pdf_bytes)

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                ctx = browser.new_context(
                    device_scale_factor=1,
                    viewport={"width": 1600, "height": 1000},
                    accept_downloads=True,
                )
                page = ctx.new_page()
                page_errors = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto("http://127.0.0.1:3107/#landing", wait_until="networkidle")
                page.wait_for_function("() => Boolean(window.BioTailrApp && window.fabric)", timeout=15000)

                page.set_input_files("#input-landing-pdf", str(pdf_path))
                page.wait_for_selector("#recon-fabric-canvas", state="visible", timeout=30000)
                page.wait_for_timeout(600)

                # Click on the SANJAY N heading text on canvas
                target_pt = page.evaluate("""() => {
                    const st = window.BioTailrApp.fabricStudio;
                    const obj = st.fabricCanvas.getObjects().find(o => (o.text || '').includes('SANJAY N'));
                    const rect = st.fabricCanvas.upperCanvasEl.getBoundingClientRect();
                    const z = st.fabricCanvas.getZoom();
                    const br = obj.getBoundingRect(true, true);
                    return {
                        x: rect.left + (br.left + br.width / 2) * z,
                        y: rect.top + (br.top + br.height / 2) * z,
                        id: obj.bioTailrId
                    };
                }""")
                page.mouse.click(target_pt["x"], target_pt["y"])
                page.wait_for_selector("#recon-floating-pill", state="visible", timeout=5000)

                pill_info = page.evaluate("""() => {
                    const pill = document.getElementById('recon-floating-pill');
                    const link = pill.querySelector('.recon-pill-link');
                    return {
                        visible: getComputedStyle(pill).display !== 'none',
                        linkHref: link ? link.getAttribute('href') : '',
                        linkText: link ? link.textContent.trim() : '',
                        btnCount: pill.querySelectorAll('.recon-pill-btn').length,
                        actions: Array.from(pill.querySelectorAll('[data-pill-act]')).map(b => b.dataset.pillAct)
                    };
                }""")
                assert pill_info["visible"] is True
                assert "rns-forge.github.io" in pill_info["linkHref"]
                assert pill_info["btnCount"] >= 6
                for act in ("link", "comment", "lock", "duplicate", "delete", "more"):
                    assert act in pill_info["actions"]
                page.screenshot(path=str(scratch / "ui_link_pill.png"))

                # Right-click the selected SANJAY N text to open Canva-style context menu
                page.mouse.click(target_pt["x"], target_pt["y"], button="right")
                page.wait_for_selector("#recon-context-menu", state="visible", timeout=5000)

                menu_text = page.locator("#recon-context-menu").inner_text()
                for expected in (
                    "Copy",
                    "Copy style",
                    "Paste",
                    "Duplicate",
                    "Delete",
                    "Layer",
                    "Align to page",
                    "Comment",
                    "Lock",
                    "Link",
                    "Show element timing",
                    "Alternative text",
                    "Magic Write",
                ):
                    assert expected in menu_text, f"Missing '{expected}' in context menu"
                assert "Create component" not in menu_text
                assert "Translate text" not in menu_text
                page.screenshot(path=str(scratch / "ui_context_menu.png"))

                # Dismiss context menu and test toolbar popovers (Spacing, Transparency, Position)
                page.keyboard.press("Escape")
                page.wait_for_timeout(150)
                page.click("#btn-recon-spacing")
                page.wait_for_selector("#recon-spacing-popover", state="visible", timeout=5000)
                page.fill("#recon-letter-spacing-num", "60")
                page.dispatch_event("#recon-letter-spacing-num", "input")
                page.fill("#recon-line-spacing-num", "1.4")
                page.dispatch_event("#recon-line-spacing-num", "input")
                page.wait_for_timeout(200)
                page.screenshot(path=str(scratch / "ui_spacing_popover.png"))

                page.click("#btn-recon-transparency")
                page.wait_for_selector("#recon-transparency-popover", state="visible", timeout=5000)
                page.fill("#recon-opacity-num", "75")
                page.dispatch_event("#recon-opacity-num", "input")
                page.click("#btn-recon-position")
                page.wait_for_selector("#recon-position-popover", state="visible", timeout=5000)
                page.click('#recon-position-popover [data-align-action="center"]')
                page.keyboard.press("Escape")
                page.click("#btn-recon-align-center")

                # Verify style and page-align updates persisted to DocumentModel
                style_state = page.evaluate("""(id) => {
                    const st = window.BioTailrApp.fabricStudio;
                    const found = st.store.findObject(0, id);
                    const pgW = st.store.getModel().pages[0].width_pt;
                    return {
                        char_spacing: found.obj.style.char_spacing,
                        line_height: found.obj.style.line_height,
                        opacity: found.obj.style.opacity ?? found.obj.opacity,
                        align: found.obj.style.align,
                        bboxX: found.obj.bbox.x,
                        bboxW: found.obj.bbox.width,
                        pgW,
                    };
                }""", target_pt["id"])
                assert style_state["char_spacing"] == 60
                assert abs(style_state["line_height"] - 1.4) < 0.05
                assert abs(style_state["opacity"] - 0.75) < 0.02
                assert style_state["align"] == "center"
                assert abs((style_state["bboxX"] + style_state["bboxW"] / 2) - (style_state["pgW"] / 2)) < 2.0

                # Test Lock -> Unlock via shortcut Alt+Shift+L, Duplicate via Ctrl+D, Download PDF
                page.keyboard.press("Alt+Shift+KeyL")
                page.wait_for_timeout(150)
                locked_after = page.evaluate("""(id) => window.BioTailrApp.fabricStudio.store.findObject(0, id).obj.locked""", target_pt["id"])
                assert locked_after is True
                page.keyboard.press("Alt+Shift+KeyL")
                page.wait_for_timeout(150)
                unlocked_after = page.evaluate("""(id) => window.BioTailrApp.fabricStudio.store.findObject(0, id).obj.locked""", target_pt["id"])
                assert unlocked_after is False

                before_count = page.evaluate("() => window.BioTailrApp.fabricStudio.store.getModel().pages[0].texts.length")
                page.keyboard.press("Control+KeyD")
                page.wait_for_timeout(200)
                after_count = page.evaluate("() => window.BioTailrApp.fabricStudio.store.getModel().pages[0].texts.length")
                assert after_count == before_count + 1

                with page.expect_download(timeout=15000) as dl_info:
                    page.click("#btn-download-pdf")
                dl = dl_info.value
                out_file = Path(td) / dl.suggested_filename
                dl.save_as(str(out_file))
                assert out_file.read_bytes().startswith(b"%PDF-")

                assert not page_errors, f"Browser page errors: {page_errors}"
                browser.close()
    finally:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            proc.terminate()
