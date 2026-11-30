"""
Phase 2: PDF Upload Inspection & Per-Page Classification Engine.

Validates PDF integrity, size, page geometry, native text quality (including
garbled ToUnicode detection), image coverage, vector density, and determines
the optimal per-page processing strategy:
  - native_only
  - ocr_full_page
  - hybrid_native_plus_ocr
"""

from __future__ import annotations

import hashlib
import io
import os
import re
from typing import Any, Dict, List, Tuple

from backend.models.document_model import PageClassification

MAX_PDF_BYTES = 50 * 1024 * 1024  # 50 MB safeguard


def get_preferred_pdf_engine() -> str:
    env_choice = os.environ.get("BIOTAILR_PDF_ENGINE", "auto").strip().lower()
    if env_choice == "permissive":
        return "permissive"
    try:
        import pymupdf  # noqa: F401
        return "pymupdf"
    except ImportError:
        return "permissive"


def compute_garbled_ratio(text: str) -> float:
    """Detect broken ToUnicode / CID font mappings producing replacement or control chars."""
    if not text:
        return 0.0
    total = 0
    bad = 0
    for ch in text:
        if ch.isspace():
            continue
        total += 1
        code = ord(ch)
        if ch == "\ufffd" or (code < 32 and ch not in "\n\r\t") or (0xE000 <= code <= 0xF8FF):
            bad += 1
    if total == 0:
        return 0.0
    # Also check if there is almost zero alphanumeric content despite many symbols
    alnum = sum(1 for c in text if c.isalnum())
    if total > 25 and (alnum / total) < 0.25:
        return max(bad / total, 0.75)
    return bad / total


def validate_pdf_bytes(pdf_bytes: bytes, filename: str = "upload.pdf") -> Tuple[bool, str]:
    if not pdf_bytes:
        return False, "Uploaded file is empty (0 bytes)."
    if len(pdf_bytes) > MAX_PDF_BYTES:
        return False, f"File exceeds maximum supported size of {MAX_PDF_BYTES // (1024 * 1024)} MB."
    header_slice = pdf_bytes[:1024]
    if b"%PDF-" not in header_slice:
        return False, f"'{filename}' is not a valid PDF file (missing %PDF- header)."
    return True, "OK"


def inspect_pdf_document(pdf_bytes: bytes, filename: str = "upload.pdf") -> Dict[str, Any]:
    """Inspect document structure and classify every page individually."""
    ok, msg = validate_pdf_bytes(pdf_bytes, filename)
    if not ok:
        raise ValueError(msg)

    sha256 = hashlib.sha256(pdf_bytes).hexdigest()
    engine = get_preferred_pdf_engine()

    if engine == "pymupdf":
        try:
            return _inspect_with_pymupdf(pdf_bytes, filename, sha256)
        except Exception as exc:
            # Attempt permissive parser before failing
            try:
                res = _inspect_with_permissive(pdf_bytes, filename, sha256)
                res["warnings"].append(f"PyMuPDF inspection failed ({exc}); used permissive inspector.")
                return res
            except Exception as perm_exc:
                raise ValueError(f"Malformed or unreadable PDF '{filename}': {perm_exc}") from exc
    return _inspect_with_permissive(pdf_bytes, filename, sha256)


def _classify_page_metrics(
    page_area: float,
    char_count: int,
    word_count: int,
    text_area: float,
    block_count: int,
    spatial_spread: float,
    image_count: int,
    image_area: float,
    vector_count: int,
    fonts: List[str],
    garbled_ratio: float,
) -> PageClassification:
    native_cov = min(1.0, text_area / page_area) if page_area > 0 else 0.0
    image_cov = min(1.0, image_area / page_area) if page_area > 0 else 0.0
    notes: List[str] = []

    if garbled_ratio > 0.25:
        notes.append(f"High garbled-text ratio ({garbled_ratio:.0%}) indicates broken font encoding; OCR recovery required.")

    # Multi-signal per-page classification (never a single naive char-length threshold)
    has_meaningful_native = (
        word_count >= 12
        and garbled_ratio <= 0.25
        and (native_cov >= 0.015 or block_count >= 2)
        and (spatial_spread >= 0.05 or block_count >= 2)
    )
    has_large_image = image_cov >= 0.35 or (image_count > 0 and word_count < 12)

    if word_count == 0 and image_count == 0 and vector_count == 0:
        kind = "empty"
        strategy = "native_only"
        ocr_required = False
        notes.append("Page appears blank (no native text, images, or vectors).")
    elif not has_meaningful_native and (image_count > 0 or garbled_ratio > 0.25):
        kind = "scanned"
        strategy = "ocr_full_page"
        ocr_required = True
        notes.append("Classified as scanned/image-based page; full-page OCR + layout recovery enabled.")
    elif has_meaningful_native and has_large_image:
        kind = "mixed"
        strategy = "hybrid_native_plus_ocr"
        ocr_required = True
        notes.append(
            f"Mixed digital + image content (native coverage {native_cov:.1%}, image coverage {image_cov:.1%}); "
            "native objects preserved with selective non-duplicate OCR."
        )
    elif has_meaningful_native:
        kind = "born_digital"
        strategy = "native_only"
        ocr_required = False
        notes.append("Born-digital page with reliable native text, fonts, and geometry.")
    elif vector_count > 0 and word_count < 12:
        # Outlined fonts (text converted to vector paths) -> needs OCR to recover editable text
        kind = "scanned"
        strategy = "ocr_full_page"
        ocr_required = True
        notes.append("Vector-outlined glyphs or minimal native text detected; OCR recovery enabled.")
    else:
        kind = "mixed"
        strategy = "hybrid_native_plus_ocr"
        ocr_required = True
        notes.append("Sparse native extraction; hybrid native + OCR strategy selected.")

    return PageClassification(
        kind=kind,
        strategy=strategy,
        native_char_count=char_count,
        native_word_count=word_count,
        native_text_coverage=round(native_cov, 4),
        text_block_density=block_count,
        text_spatial_spread=round(spatial_spread, 4),
        image_count=image_count,
        image_coverage=round(image_cov, 4),
        vector_count=vector_count,
        embedded_font_count=len(fonts),
        embedded_fonts=fonts,
        garbled_text_ratio=round(garbled_ratio, 4),
        ocr_required=ocr_required,
        notes=notes,
    )


def _inspect_with_pymupdf(pdf_bytes: bytes, filename: str, sha256: str) -> Dict[str, Any]:
    import pymupdf

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    if doc.is_encrypted:
        if not doc.authenticate(""):
            raise ValueError("PDF is password-protected and cannot be opened without credentials.")

    pages_meta = []
    try:
        for idx, page in enumerate(doc):
            rect = page.rect
            w = float(rect.width)
            h = float(rect.height)
            area = max(1.0, w * h)

            raw_dict = page.get_text("dict")
            blocks = raw_dict.get("blocks", [])
            text_blocks = [b for b in blocks if b.get("type") == 0]

            all_text_parts: List[str] = []
            text_area = 0.0
            min_x, min_y = w, h
            max_x, max_y = 0.0, 0.0

            for b in text_blocks:
                bx0, by0, bx1, by1 = b.get("bbox", (0, 0, 0, 0))
                text_area += max(0.0, bx1 - bx0) * max(0.0, by1 - by0)
                min_x = min(min_x, bx0)
                min_y = min(min_y, by0)
                max_x = max(max_x, bx1)
                max_y = max(max_y, by1)
                for line in b.get("lines", []):
                    for span in line.get("spans", []):
                        all_text_parts.append(span.get("text", ""))

            joined = " ".join(all_text_parts)
            char_count = len(re.sub(r"\s+", "", joined))
            word_count = len(joined.split())
            garbled_ratio = compute_garbled_ratio(joined)

            spatial_spread = 0.0
            if text_blocks and max_x > min_x and max_y > min_y:
                spatial_spread = min(1.0, ((max_x - min_x) * (max_y - min_y)) / area)

            img_infos = page.get_image_info(xrefs=True)
            image_area = 0.0
            for info in img_infos:
                ib = info.get("bbox")
                if ib:
                    image_area += max(0.0, ib[2] - ib[0]) * max(0.0, ib[3] - ib[1])

            drawings = page.get_drawings()
            fonts = sorted({f[3] for f in page.get_fonts(full=True) if len(f) > 3 and f[3]})

            classification = _classify_page_metrics(
                page_area=area,
                char_count=char_count,
                word_count=word_count,
                text_area=text_area,
                block_count=len(text_blocks),
                spatial_spread=spatial_spread,
                image_count=len(img_infos),
                image_area=image_area,
                vector_count=len(drawings),
                fonts=fonts,
                garbled_ratio=garbled_ratio,
            )

            pages_meta.append({
                "page_index": idx,
                "width_pt": w,
                "height_pt": h,
                "rotation": int(page.rotation or 0),
                "classification": classification,
            })
    finally:
        doc.close()

    return {
        "filename": filename,
        "file_size_bytes": len(pdf_bytes),
        "sha256": sha256,
        "page_count": len(pages_meta),
        "engine": "pymupdf",
        "pages": pages_meta,
        "warnings": [],
    }


def _inspect_with_permissive(pdf_bytes: bytes, filename: str, sha256: str) -> Dict[str, Any]:
    import pdfplumber

    pages_meta = []
    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        for idx, page in enumerate(pdf.pages):
            w = float(page.width)
            h = float(page.height)
            area = max(1.0, w * h)

            words = page.extract_words() or []
            joined = " ".join(wd.get("text", "") for wd in words)
            char_count = len(re.sub(r"\s+", "", joined))
            word_count = len(words)
            garbled_ratio = compute_garbled_ratio(joined)

            text_area = sum(
                max(0.0, wd["x1"] - wd["x0"]) * max(0.0, wd["bottom"] - wd["top"])
                for wd in words
            )
            spatial_spread = 0.0
            if words:
                min_x = min(wd["x0"] for wd in words)
                min_y = min(wd["top"] for wd in words)
                max_x = max(wd["x1"] for wd in words)
                max_y = max(wd["bottom"] for wd in words)
                spatial_spread = min(1.0, max(0.0, (max_x - min_x) * (max_y - min_y)) / area)

            images = page.images or []
            image_area = sum(
                max(0.0, im["x1"] - im["x0"]) * max(0.0, im["bottom"] - im["top"])
                for im in images
            )
            vectors = len(page.lines or []) + len(page.rects or []) + len(page.curves or [])
            fonts = sorted({c.get("fontname", "") for c in (page.chars or []) if c.get("fontname")})

            classification = _classify_page_metrics(
                page_area=area,
                char_count=char_count,
                word_count=word_count,
                text_area=text_area,
                block_count=max(1, len(words) // 12) if words else 0,
                spatial_spread=spatial_spread,
                image_count=len(images),
                image_area=image_area,
                vector_count=vectors,
                fonts=fonts,
                garbled_ratio=garbled_ratio,
            )

            pages_meta.append({
                "page_index": idx,
                "width_pt": w,
                "height_pt": h,
                "rotation": int(page.rotation or 0),
                "classification": classification,
            })

    return {
        "filename": filename,
        "file_size_bytes": len(pdf_bytes),
        "sha256": sha256,
        "page_count": len(pages_meta),
        "engine": "permissive",
        "pages": pages_meta,
        "warnings": [],
    }
