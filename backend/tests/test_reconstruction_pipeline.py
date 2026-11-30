"""
Comprehensive automated tests for the Native-First PDF Reconstruction Engine.
Generates synthetic legal test PDFs covering:
  1. Single-column digital resume
  2. Two-column colorful resume with sidebar, profile photo, and vector lines
  3. Resume with tables
  4. Scanned image-only resume (tested with RapidOCR + OpenCV deskew)
  5. Mixed-content resume (digital page + scanned page + image-embedded text)
  6. Multi-page resume with different fonts & unusual positioning
  7. Malformed/invalid PDF handling
  8. Permissive engine fallback (BIOTAILR_PDF_ENGINE=permissive)
  9. FastAPI endpoints (/health, /reconstruct, /export, /validate)
"""

import io
import os
import sys
from pathlib import Path

import cv2
import numpy as np
import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.engines.inspector import inspect_pdf_document
from backend.engines.reconstructor import reconstruct_pdf_bytes
from backend.engines.validator import validate_reconstructed_pdf
from backend.main import app, process_pdf_bytes_to_model


def _make_profile_photo_png(size=(120, 120)) -> bytes:
    img = Image.new("RGB", size, (30, 58, 138))
    draw = ImageDraw.Draw(img)
    draw.ellipse((20, 15, 100, 95), fill=(224, 180, 140))
    draw.rectangle((25, 92, 95, 120), fill=(0, 180, 159))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_single_column_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 60), "ALEXANDER MERCER", fontname="tibo", fontsize=20, color=(0, 0, 0))
    page.insert_text((50, 82), "Senior Distributed Systems Engineer", fontname="helv", fontsize=11, color=(0.15, 0.15, 0.15))
    page.draw_line((50, 92), (545, 92), color=(0, 0, 0), width=1.0)
    page.insert_text((50, 120), "PROFESSIONAL SUMMARY", fontname="hebo", fontsize=12)
    page.insert_textbox(
        (50, 132, 545, 180),
        "Architect with 7 years building fault-tolerant microservices, event pipelines, and multi-region data platforms.",
        fontname="helv",
        fontsize=10,
    )
    page.insert_text((50, 200), "EXPERIENCE", fontname="hebo", fontsize=12)
    page.insert_text((50, 220), "Acme Cloud Systems - Staff Engineer", fontname="hebo", fontsize=10.5)
    page.insert_text((440, 220), "2021 - Present", fontname="hebo", fontsize=10)
    page.insert_text((60, 240), "• Reduced p99 ingestion latency by 48% across 120M daily events.", fontname="helv", fontsize=10)
    page.insert_text((60, 258), "• Mentored 8 engineers on Go, Kafka, and Kubernetes observability.", fontname="helv", fontsize=10)
    out = doc.tobytes()
    doc.close()
    return out


def _make_two_column_creative_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)  # US Letter
    # Colored left sidebar
    page.draw_rect((0, 0, 195, 792), fill=(0.12, 0.11, 0.47), color=None)
    # Profile photo in sidebar
    page.insert_image((42, 30, 142, 130), stream=_make_profile_photo_png())
    page.insert_text((24, 155), "MAYA LIN", fontname="hebo", fontsize=17, color=(1, 1, 1))
    page.insert_text((24, 175), "Product Designer", fontname="helv", fontsize=10, color=(0.65, 0.95, 0.9))
    page.insert_text((24, 215), "SKILLS", fontname="hebo", fontsize=11, color=(0, 0.85, 0.75))
    page.insert_text((24, 235), "Figma, Design Systems", fontname="helv", fontsize=9.5, color=(1, 1, 1))
    page.insert_text((24, 252), "Prototyping, User Research", fontname="helv", fontsize=9.5, color=(1, 1, 1))
    page.insert_text((24, 269), "HTML/CSS, Accessibility", fontname="helv", fontsize=9.5, color=(1, 1, 1))
    page.insert_text((24, 310), "EDUCATION", fontname="hebo", fontsize=11, color=(0, 0.85, 0.75))
    page.insert_text((24, 330), "B.Des Interaction Design", fontname="helv", fontsize=9.5, color=(1, 1, 1))

    # Right main column
    page.insert_text((225, 55), "PROFILE", fontname="hebo", fontsize=13, color=(0.12, 0.11, 0.47))
    page.draw_line((225, 62), (575, 62), color=(0, 0.71, 0.62), width=1.5)
    page.insert_textbox(
        (225, 72, 575, 130),
        "Design lead specializing in enterprise SaaS workflows, accessible component libraries, and rapid prototyping.",
        fontname="helv",
        fontsize=10,
        color=(0.1, 0.1, 0.1),
    )
    page.insert_text((225, 155), "WORK HISTORY", fontname="hebo", fontsize=13, color=(0.12, 0.11, 0.47))
    page.insert_text((225, 178), "Northstar Studio - Senior Designer", fontname="hebo", fontsize=10.5)
    page.insert_text((225, 196), "• Rebuilt checkout UX increasing conversion by 19%.", fontname="helv", fontsize=10)
    page.insert_text((225, 214), "• Shipped 45 accessible Figma & React components.", fontname="helv", fontsize=10)
    out = doc.tobytes()
    doc.close()
    return out


def _make_table_resume_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 50), "PRIYA NAIR — TECHNICAL SKILLS MATRIX", fontname="hebo", fontsize=14)
    # 3x3 vector grid table
    xs = [50, 200, 380, 540]
    ys = [80, 110, 140, 170]
    for y in ys:
        page.draw_line((xs[0], y), (xs[-1], y), color=(0, 0, 0), width=0.8)
    for x in xs:
        page.draw_line((x, ys[0]), (x, ys[-1]), color=(0, 0, 0), width=0.8)
    rows = [
        ["Category", "Primary Stack", "Experience"],
        ["Backend", "Python, FastAPI, SQL", "4 Years"],
        ["Frontend", "React, TypeScript", "3 Years"],
    ]
    for r_idx, row in enumerate(rows):
        for c_idx, val in enumerate(row):
            page.insert_text((xs[c_idx] + 8, ys[r_idx] + 20), val, fontname="helv", fontsize=10)
    out = doc.tobytes()
    doc.close()
    return out


def _make_scanned_resume_pdf(skew_deg: float = 0.0) -> bytes:
    img = Image.new("RGB", (1240, 1754), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    try:
        font_lg = ImageFont.truetype("arial.ttf", 44)
        font_md = ImageFont.truetype("arial.ttf", 28)
    except Exception:
        font_lg = ImageFont.load_default()
        font_md = ImageFont.load_default()

    draw.text((100, 100), "DAVID CHEN", fill=(0, 0, 0), font=font_lg)
    draw.text((100, 170), "Embedded Firmware Engineer", fill=(40, 40, 40), font=font_md)
    draw.line((100, 220, 1140, 220), fill=(0, 0, 0), width=3)
    draw.text((100, 260), "EXPERIENCE", fill=(0, 0, 0), font=font_md)
    draw.text((100, 320), "Developed RTOS drivers in C and C++ for industrial sensors.", fill=(20, 20, 20), font=font_md)
    draw.text((100, 380), "Implemented SPI and I2C telemetry pipelines with DMA.", fill=(20, 20, 20), font=font_md)

    if skew_deg:
        img = img.rotate(skew_deg, fillcolor=(255, 255, 255))

    buf = io.BytesIO()
    img.save(buf, format="PNG")

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_image((0, 0, 595, 842), stream=buf.getvalue())
    out = doc.tobytes()
    doc.close()
    return out


def _make_mixed_multipage_pdf() -> bytes:
    # Page 1: Digital text + embedded image banner containing extra raster text
    p1_doc = pymupdf.open(stream=_make_single_column_pdf(), filetype="pdf")
    banner = Image.new("RGB", (600, 120), (240, 248, 255))
    draw = ImageDraw.Draw(banner)
    try:
        font_md = ImageFont.truetype("arial.ttf", 28)
    except Exception:
        font_md = ImageFont.load_default()
    draw.text((20, 40), "CERTIFIED KUBERNETES ADMINISTRATOR", fill=(10, 40, 100), font=font_md)
    bbuf = io.BytesIO()
    banner.save(bbuf, format="PNG")
    p1_doc[0].insert_image((50, 320, 450, 400), stream=bbuf.getvalue())

    # Page 2: Scanned page appended
    p2_doc = pymupdf.open(stream=_make_scanned_resume_pdf(), filetype="pdf")
    p1_doc.insert_pdf(p2_doc)
    out = p1_doc.tobytes()
    p1_doc.close()
    p2_doc.close()
    return out


def test_malformed_pdf_rejected():
    with pytest.raises(ValueError):
        inspect_pdf_document(b"not a pdf at all", "fake.pdf")
    with pytest.raises(ValueError):
        inspect_pdf_document(b"", "empty.pdf")


def test_single_column_digital_edit_export_and_validate():
    pdf_bytes = _make_single_column_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "single_col.pdf")

    assert model.page_count == 1
    page = model.pages[0]
    assert page.classification.kind == "born_digital"
    assert page.classification.strategy == "native_only"
    assert len(page.columns) == 1
    assert len(page.texts) >= 4
    assert len(page.vectors) >= 1

    # Edit candidate name & move experience line
    name_obj = next(t for t in page.texts if "ALEXANDER MERCER" in t.text)
    name_obj.text = "ALEXANDER MERCER JR"
    name_obj.provenance.dirty = True
    name_obj.provenance.origin = "modified"

    exp_obj = next(t for t in page.texts if "Acme Cloud Systems" in t.text)
    exp_obj.bbox.y += 12.0
    exp_obj.provenance.dirty = True
    exp_obj.provenance.origin = "modified"

    out_bytes, warnings = reconstruct_pdf_bytes(pdf_bytes, model)
    assert out_bytes.startswith(b"%PDF-")

    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.valid_pdf is True
    assert report.page_count_match is True
    assert report.overall_passed is True
    assert report.pages[0].edited_texts_verified >= 2
    assert report.pages[0].visual_similarity_score > 0.85

    # Verify edited text is genuinely selectable in exported PDF and old unedited line is gone
    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    extracted = out_doc[0].get_text("text")
    out_doc.close()
    assert "ALEXANDER MERCER JR" in extracted
    assert "ALEXANDER MERCER\n" not in extracted
    assert "Reduced p99 ingestion latency" in extracted


def test_two_column_creative_preserves_sidebar_photo_and_colors():
    pdf_bytes = _make_two_column_creative_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "creative_two_col.pdf")
    page = model.pages[0]

    assert round(page.width_pt) == 612
    assert round(page.height_pt) == 792
    assert page.classification.kind == "born_digital"
    assert len(page.columns) == 2
    assert any(im.is_profile_photo for im in page.images)
    assert any(v.style.fill_color == "#1e1b78" or (v.style.fill_color and v.bbox.height > 500) for v in page.vectors)

    # Edit text inside the colored sidebar without destroying the sidebar background!
    role_obj = next(t for t in page.texts if "Product Designer" in t.text)
    role_obj.text = "Principal Product Designer"
    role_obj.provenance.dirty = True
    role_obj.provenance.origin = "modified"

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_passed is True
    assert report.pages[0].visual_similarity_score > 0.88

    # Ensure sidebar rectangle & profile photo still exist in exported PDF and edited text replaced old text
    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    assert len(out_doc[0].get_images(full=True)) >= 1
    assert len(out_doc[0].get_drawings()) >= 2
    out_text = out_doc[0].get_text("text")
    out_doc.close()
    normalized = " ".join(out_text.split())
    assert "Principal Product Designer" in normalized
    assert normalized.count("Product Designer") == 1


def test_table_recovery():
    pdf_bytes = _make_table_resume_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "table_resume.pdf")
    page = model.pages[0]

    assert len(page.tables) == 1
    tbl = page.tables[0]
    assert tbl.rows == 3
    assert tbl.cols == 3
    cell_texts = [c.text for c in tbl.cells]
    assert any("FastAPI" in ct for ct in cell_texts)


def test_scanned_pdf_ocr_recovery_and_selectable_export():
    pdf_bytes = _make_scanned_resume_pdf(skew_deg=1.5)
    model = process_pdf_bytes_to_model(pdf_bytes, "scanned_resume.pdf")
    page = model.pages[0]

    assert page.classification.kind == "scanned"
    assert page.classification.strategy == "ocr_full_page"
    assert page.classification.ocr_required is True
    assert page.scanned_background_uri is not None
    assert len(page.texts) >= 2
    all_ocr = " ".join(t.text for t in page.texts)
    assert "DAVID" in all_ocr.upper() or "FIRMWARE" in all_ocr.upper()

    # Edit an OCR-recovered text block and export -> output must contain real selectable text
    target = page.texts[0]
    target.text = "DAVID CHEN SENIOR"
    target.provenance.dirty = True
    target.provenance.origin = "modified"

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.valid_pdf is True
    assert report.pages[0].edited_texts_verified >= 1

    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    assert "DAVID CHEN SENIOR" in out_doc[0].get_text("text")
    out_doc.close()


def test_mixed_multipage_no_native_ocr_duplication():
    pdf_bytes = _make_mixed_multipage_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "mixed_multipage.pdf")

    assert model.page_count == 2
    p0, p1 = model.pages[0], model.pages[1]
    assert p0.classification.kind in ("born_digital", "mixed")
    assert p1.classification.kind == "scanned"

    # Ensure native text on page 1 wasn't duplicated by OCR
    mercer_matches = [t for t in p0.texts if "ALEXANDER MERCER" in t.text]
    assert len(mercer_matches) == 1


def test_permissive_engine_mode(monkeypatch):
    monkeypatch.setenv("BIOTAILR_PDF_ENGINE", "permissive")
    pdf_bytes = _make_single_column_pdf()
    model = process_pdf_bytes_to_model(pdf_bytes, "permissive_test.pdf")
    assert model.engine_used == "permissive"
    assert len(model.pages[0].texts) >= 3

    t0 = model.pages[0].texts[0]
    t0.text = "PERMISSIVE EDIT OK"
    t0.provenance.dirty = True
    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model, force_engine="permissive")
    assert out_bytes.startswith(b"%PDF-")


def test_fastapi_endpoints_end_to_end():
    client = TestClient(app)
    health = client.get("/api/pdf/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"

    pdf_bytes = _make_two_column_creative_pdf()
    resp = client.post(
        "/api/pdf/reconstruct",
        files={"file": ("maya_resume.pdf", pdf_bytes, "application/pdf")},
    )
    assert resp.status_code == 200
    model_json = resp.json()
    assert model_json["page_count"] == 1

    # Modify a text object and call /validate and /export
    model_json["pages"][0]["texts"][0]["text"] = "MAYA LIN - UPDATED"
    model_json["pages"][0]["texts"][0]["provenance"]["dirty"] = True

    val_resp = client.post("/api/pdf/validate", json={"document_model": model_json})
    assert val_resp.status_code == 200
    assert val_resp.json()["overall_passed"] is True

    exp_resp = client.post("/api/pdf/export", json={"document_model": model_json})
    assert exp_resp.status_code == 200
    assert exp_resp.headers["content-type"] == "application/pdf"
    assert exp_resp.content.startswith(b"%PDF-")


def test_insert_delete_shape_and_unusual_landscape_layout():
    # Unusual landscape / wide-format resume with rotated/custom geometry
    doc = pymupdf.open()
    page = doc.new_page(width=842, height=595)
    page.insert_text((40, 60), "ELENA ROSTOVA", fontname="tibo", fontsize=22, color=(0.1, 0.1, 0.4))
    page.insert_text((40, 90), "Lead CAD Systems Architect", fontname="helv", fontsize=11)
    page.insert_text((40, 125), "Legacy Notice To Delete", fontname="helv", fontsize=10)
    pdf_bytes = doc.tobytes()
    doc.close()

    model = process_pdf_bytes_to_model(pdf_bytes, "landscape_unusual.pdf")
    pm = model.pages[0]
    assert round(pm.width_pt) == 842
    assert round(pm.height_pt) == 595

    # Delete a text object
    del_obj = next(t for t in pm.texts if "Legacy Notice" in t.text)
    del_obj.provenance.deleted = True
    del_obj.provenance.dirty = True

    # Insert a new text object + vector badge rectangle
    from backend.models.document_model import BoundingBox, Provenance, StyleModel, TextObject, VectorObject
    pm.texts.append(TextObject(
        id="p0_ins_1",
        text="CERTIFIED PRINCIPAL ARCHITECT",
        bbox=BoundingBox(x=450, y=55, width=260, height=24),
        style=StyleModel(font_family="Helvetica", font_size=12, font_weight="bold", color="#007766"),
        provenance=Provenance(origin="inserted", dirty=True),
    ))
    pm.vectors.append(VectorObject(
        id="p0_ins_vec_1",
        shape_type="rect",
        bbox=BoundingBox(x=445, y=50, width=270, height=28),
        style=StyleModel(fill_color=None, stroke_color="#007766", stroke_width=1.2),
        provenance=Provenance(origin="inserted", dirty=True),
    ))

    out_bytes, _ = reconstruct_pdf_bytes(pdf_bytes, model)
    report = validate_reconstructed_pdf(pdf_bytes, out_bytes, model)
    assert report.overall_passed is True

    out_doc = pymupdf.open(stream=out_bytes, filetype="pdf")
    txt = out_doc[0].get_text("text")
    assert "Legacy Notice To Delete" not in txt
    assert "CERTIFIED PRINCIPAL ARCHITECT" in txt
    assert "ELENA ROSTOVA" in txt
    assert len(out_doc[0].get_drawings()) >= 1
    out_doc.close()
