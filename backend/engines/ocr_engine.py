"""
Phase 4: OCR & OpenCV Preprocessing + Native Deduplication Engine.

Adapter priority:
  1. PaddleOCR / PPStructureV3 (Apache 2.0) if installed in environment.
  2. RapidOCR (rapidocr_onnxruntime — Apache 2.0 ONNX execution of PaddleOCR PP-OCRv4).

Capabilities:
  - Renders page at target DPI using PyMuPDF or pypdfium2 (permissive).
  - OpenCV deskew detection, contrast normalization (CLAHE), and background sampling.
  - Selective OCR on scanned pages or mixed/missing regions without duplicating native text.
  - IoU + fuzzy text deduplication against native text objects.
  - Coordinate conversion from OCR pixel space -> unified top-left PDF points.
"""

from __future__ import annotations

import base64
import io
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from rapidfuzz import fuzz

from backend.models.document_model import (
    BoundingBox,
    Provenance,
    StyleModel,
    TextObject,
    ocr_quad_to_bbox_pt,
)


_RAPID_OCR_SINGLETON = None
_PADDLE_STRUCTURE_SINGLETON = None


def _get_ocr_backend():
    """Initialize and cache available Apache-2.0 OCR engine."""
    global _RAPID_OCR_SINGLETON, _PADDLE_STRUCTURE_SINGLETON

    if _PADDLE_STRUCTURE_SINGLETON is not None:
        return ("paddle_structure_v3", _PADDLE_STRUCTURE_SINGLETON)

    try:
        from paddleocr import PPStructureV3  # type: ignore
        _PADDLE_STRUCTURE_SINGLETON = PPStructureV3(lang="en")
        return ("paddle_structure_v3", _PADDLE_STRUCTURE_SINGLETON)
    except Exception:
        pass

    if _RAPID_OCR_SINGLETON is None:
        from rapidocr_onnxruntime import RapidOCR
        _RAPID_OCR_SINGLETON = RapidOCR()
    return ("rapidocr_onnxruntime", _RAPID_OCR_SINGLETON)


def render_page_to_bgr(
    pdf_bytes: bytes,
    page_index: int,
    dpi: int = 200,
    engine: str = "pymupdf",
) -> Tuple[np.ndarray, float, float]:
    """Render PDF page to OpenCV BGR image and return (bgr_img, width_pt, height_pt)."""
    if engine == "pymupdf":
        try:
            import pymupdf
            doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
            try:
                page = doc[page_index]
                pix = page.get_pixmap(dpi=dpi, alpha=False)
                img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
                bgr = cv2.cvtColor(img, cv2.COLOR_RGB2BGR)
                return bgr, float(page.rect.width), float(page.rect.height)
            finally:
                doc.close()
        except Exception:
            pass

    # Permissive fallback: pypdfium2 (Apache 2.0)
    import pypdfium2 as pdfium
    pdf = pdfium.PdfDocument(pdf_bytes)
    try:
        page = pdf[page_index]
        pw, ph = page.get_size()
        scale = dpi / 72.0
        bitmap = page.render(scale=scale)
        pil_img = bitmap.to_pil().convert("RGB")
        bgr = cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)
        return bgr, float(pw), float(ph)
    finally:
        pdf.close()


def estimate_skew_angle(bgr: np.ndarray) -> float:
    """Estimate dominant text skew angle in degrees using OpenCV morphology."""
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    thresh = cv2.threshold(blur, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)[1]
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (25, 3))
    dilated = cv2.dilate(thresh, kernel, iterations=1)
    coords = np.column_stack(np.where(dilated > 0))
    if len(coords) < 200:
        return 0.0
    rect = cv2.minAreaRect(coords)
    angle = rect[-1]
    if angle < -45:
        angle = -(90 + angle)
    elif angle > 45:
        angle = 90 - angle
    else:
        angle = -angle
    # Ignore negligible or extreme noise angles
    if abs(angle) < 0.4 or abs(angle) > 15.0:
        return 0.0
    return round(float(angle), 2)


def preprocess_for_ocr(bgr: np.ndarray) -> Tuple[np.ndarray, np.ndarray, float]:
    """
    Deskew if needed, returning (clean_deskewed_bgr, ocr_enhanced_bgr, skew_deg).
    Keeps clean_deskewed_bgr free of CLAHE artifacts for background preservation.
    """
    skew = estimate_skew_angle(bgr)
    clean_bgr = bgr
    if abs(skew) >= 0.4:
        h, w = bgr.shape[:2]
        mat = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), skew, 1.0)
        clean_bgr = cv2.warpAffine(
            bgr, mat, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
        )

    # Mild CLAHE contrast enhancement strictly for OCR recognition copy
    lab = cv2.cvtColor(clean_bgr, cv2.COLOR_BGR2LAB)
    l_ch, a_ch, b_ch = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=1.8, tileGridSize=(8, 8))
    l_eq = clahe.apply(l_ch)
    enhanced = cv2.cvtColor(cv2.merge((l_eq, a_ch, b_ch)), cv2.COLOR_LAB2BGR)
    return clean_bgr, enhanced, skew


def sample_text_color_hex(bgr: np.ndarray, bbox_pt: BoundingBox, dpi: int = 200) -> str:
    """Sample dominant foreground ink color inside an OCR bounding box."""
    h, w = bgr.shape[:2]
    scale = dpi / 72.0
    x1 = max(0, min(w - 1, int(bbox_pt.x * scale)))
    y1 = max(0, min(h - 1, int(bbox_pt.y * scale)))
    x2 = max(x1 + 1, min(w, int(bbox_pt.x2 * scale)))
    y2 = max(y1 + 1, min(h, int(bbox_pt.y2 * scale)))

    crop = bgr[y1:y2, x1:x2]
    if crop.size == 0:
        return "#000000"
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    # Pick pixels darker than median (foreground ink on light bg) or most contrasting pixels
    bg_lum = float(np.percentile(gray, 85))
    mask = np.abs(gray.astype(np.float32) - bg_lum) > 25.0
    if not np.any(mask):
        return "#000000"
    fg_pixels = crop[mask]
    b_val, g_val, r_val = [int(np.median(fg_pixels[:, idx])) for idx in range(3)]
    return f"#{r_val:02x}{g_val:02x}{b_val:02x}"


def encode_bgr_to_png_data_uri(bgr: np.ndarray) -> str:
    ok, buf = cv2.imencode(".png", bgr)
    if not ok:
        return ""
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return f"data:image/png;base64,{b64}"


def run_ocr_recovery(
    pdf_bytes: bytes,
    page_index: int,
    native_lines: List[TextObject],
    strategy: str,
    engine: str = "pymupdf",
    dpi: int = 240,
) -> Dict[str, Any]:
    """
    Execute OCR when strategy is 'ocr_full_page' or 'hybrid_native_plus_ocr'.
    Deduplicates against reliable native text objects so nothing is duplicated.
    """
    if strategy == "native_only":
        return {
            "ocr_lines": [],
            "ocr_engine": None,
            "skew_angle_deg": 0.0,
            "scanned_background_uri": None,
            "warnings": [],
        }

    bgr, pw, ph = render_page_to_bgr(pdf_bytes, page_index, dpi=dpi, engine=engine)
    clean_bgr, preprocessed, skew = preprocess_for_ocr(bgr)
    backend_name, ocr_instance = _get_ocr_backend()

    ocr_items: List[Tuple[List[List[float]], str, float]] = []
    warnings: List[str] = []

    if backend_name == "paddle_structure_v3":
        try:
            result = ocr_instance(preprocessed)
            for region in result or []:
                res = region.get("res") if isinstance(region, dict) else None
                if isinstance(res, list):
                    for line in res:
                        if isinstance(line, dict) and line.get("text"):
                            box = line.get("text_region") or region.get("bbox")
                            if box:
                                ocr_items.append((box, str(line["text"]), float(line.get("confidence", 0.85))))
        except Exception as exc:
            warnings.append(f"PPStructureV3 error ({exc}); falling back to RapidOCR.")
            from rapidocr_onnxruntime import RapidOCR
            backend_name = "rapidocr_onnxruntime"
            ocr_instance = RapidOCR()

    if backend_name == "rapidocr_onnxruntime":
        res, _elapse = ocr_instance(preprocessed)
        if res:
            for entry in res:
                # RapidOCR returns [quad_4pts, text, confidence]
                quad, txt, conf = entry[0], str(entry[1]), float(entry[2])
                ocr_items.append((quad, txt, conf))

    from backend.models.document_model import texts_are_spatial_duplicates

    recovered_lines: List[TextObject] = []
    seq = 0

    for quad, txt, conf in ocr_items:
        clean_txt = txt.strip()
        if not clean_txt:
            continue

        bbox_pt = ocr_quad_to_bbox_pt(quad, dpi=float(dpi))
        # Clamp inside page geometry
        bbox_pt.x = max(0.0, min(pw - 2.0, bbox_pt.x))
        bbox_pt.y = max(0.0, min(ph - 2.0, bbox_pt.y))
        bbox_pt.width = min(pw - bbox_pt.x, bbox_pt.width)
        bbox_pt.height = min(ph - bbox_pt.y, bbox_pt.height)

        # Always deduplicate against existing native text objects & individual runs (prevents doubled native + OCR text)
        is_duplicate = False
        if native_lines:
            for nat in native_lines:
                if texts_are_spatial_duplicates(bbox_pt, clean_txt, nat.bbox, nat.text):
                    is_duplicate = True
                    break
                for run in getattr(nat, "runs", []) or []:
                    if run.text.strip() and texts_are_spatial_duplicates(bbox_pt, clean_txt, run.bbox, run.text):
                        is_duplicate = True
                        break
                if is_duplicate:
                    break
        if is_duplicate:
            continue

        seq += 1
        est_font_size = round(max(6.5, min(36.0, bbox_pt.height * 0.78)), 1)
        ink_color = sample_text_color_hex(preprocessed, bbox_pt, dpi=dpi)
        low_conf = conf < 0.72

        recovered_lines.append(TextObject(
            id=f"p{page_index}_ocr_{seq}",
            role="line",
            text=clean_txt,
            bbox=bbox_pt,
            z_index=120 + seq,
            style=StyleModel(
                font_family="Helvetica",
                original_font_name="OCR-Recovered",
                mapped_font_family="Helvetica",
                font_substituted=True,
                font_size=est_font_size,
                color=ink_color,
            ),
            provenance=Provenance(
                origin="ocr",
                confidence=round(conf, 4),
                low_confidence=low_conf,
                source_engine=backend_name,
                ocr_engine=backend_name,
                original_bbox=bbox_pt.model_copy(deep=True),
                original_text=clean_txt,
            ),
        ))

    bg_uri = None
    if strategy == "ocr_full_page":
        # Clean rasterized text regions from editor background so editable TextObjects don't display doubled
        editor_bg_bgr = clean_bgr.copy()
        img_h, img_w = editor_bg_bgr.shape[:2]
        px_scale = dpi / 72.0
        for tobj in list(native_lines) + recovered_lines:
            bx1 = max(0, int(tobj.bbox.x * px_scale) - 2)
            by1 = max(0, int(tobj.bbox.y * px_scale) - 2)
            bx2 = min(img_w, int(tobj.bbox.x2 * px_scale) + 2)
            by2 = min(img_h, int(tobj.bbox.y2 * px_scale) + 2)
            if bx2 <= bx1 or by2 <= by1:
                continue
            ox1, oy1 = max(0, bx1 - 4), max(0, by1 - 4)
            ox2, oy2 = min(img_w, bx2 + 4), min(img_h, by2 + 4)
            ring = []
            if by1 > oy1:
                ring.append(clean_bgr[oy1:by1, ox1:ox2].reshape(-1, 3))
            if oy2 > by2:
                ring.append(clean_bgr[by2:oy2, ox1:ox2].reshape(-1, 3))
            if bx1 > ox1:
                ring.append(clean_bgr[by1:by2, ox1:bx1].reshape(-1, 3))
            if ox2 > bx2:
                ring.append(clean_bgr[by1:by2, bx2:ox2].reshape(-1, 3))
            if ring:
                samples = np.concatenate(ring, axis=0)
                bg_col = np.median(samples, axis=0).astype(np.uint8)
                editor_bg_bgr[by1:by2, bx1:bx2] = bg_col
        bg_uri = encode_bgr_to_png_data_uri(editor_bg_bgr)

    return {
        "ocr_lines": recovered_lines,
        "ocr_engine": backend_name,
        "skew_angle_deg": skew,
        "scanned_background_uri": bg_uri,
        "warnings": warnings,
    }
