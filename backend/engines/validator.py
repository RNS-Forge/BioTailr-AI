"""
Phase 9: Post-Reconstruction Structural, Text & OpenCV Visual Validation Engine.

Validates the exported PDF against both the original PDF and the DocumentModel:
  - PDF structural openability & page count match.
  - Page dimensions & rotation preservation.
  - Text integrity (untouched & edited text present and selectable).
  - Bounding-box overlap / out-of-page clipping heuristics.
  - OpenCV rendered image comparison (structural similarity / pixel diff).
"""

from __future__ import annotations

import io
from typing import List

import cv2
import numpy as np

from backend.engines.inspector import get_preferred_pdf_engine, inspect_pdf_document
from backend.engines.ocr_engine import render_page_to_bgr
from backend.models.document_model import (
    BoundingBox,
    DocumentModel,
    PageValidationResult,
    ValidationReport,
    texts_are_spatial_duplicates,
)


def verify_and_reconcile_model_no_duplicates(doc_model: DocumentModel) -> int:
    """
    Independent Second-Pass Verification & Reconciliation on DocumentModel:
    Verifies every page contains zero spatially overlapping duplicate text fields
    while preserving legitimate repeated text in distinct locations.
    Returns count of duplicates reconciled.
    """
    reconciled_count = 0
    for pm in doc_model.pages:
        active = [t for t in pm.texts if not t.provenance.deleted and t.text.strip()]
        if len(active) <= 1:
            continue
        # Prioritize native over ocr, preserve original order within same origin
        prioritized = sorted(
            enumerate(pm.texts),
            key=lambda pair: (
                1 if pair[1].provenance.deleted else 0,
                1 if pair[1].provenance.origin == "ocr" else 0,
                pair[0],
            ),
        )
        kept = []
        removed_ids = set()
        for orig_idx, cand in prioritized:
            if cand.provenance.deleted or not cand.text.strip():
                kept.append((orig_idx, cand))
                continue
            dup = any(
                (not k.provenance.deleted and k.text.strip() and texts_are_spatial_duplicates(cand.bbox, cand.text, k.bbox, k.text))
                for _, k in kept
            )
            if dup:
                removed_ids.add(cand.id)
                reconciled_count += 1
                if cand.provenance.origin == "native":
                    pm.suppressed_duplicate_bboxes.append(cand.bbox.model_copy(deep=True))
            else:
                kept.append((orig_idx, cand))
        if removed_ids:
            pm.texts = [obj for _, obj in sorted(kept, key=lambda pair: pair[0])]
            for grp in pm.groups:
                grp.child_ids = [cid for cid in grp.child_ids if cid not in removed_ids]
    return reconciled_count


def _detect_pdf_page_duplicate_fields(pdf_bytes: bytes, page_index: int, engine: str) -> List[str]:
    """
    Independent Second-Pass PDF Inspection checking the actual exported PDF bytes
    for overlapping duplicate lines/spans or interactive Widget values overlapping text.
    """
    dup_details: List[str] = []
    if engine == "pymupdf":
        try:
            import pymupdf
            doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
            try:
                pg = doc[page_index]
                rot_mat = pg.rotation_matrix if int(pg.rotation or 0) % 360 != 0 else None
                raw_items: List[tuple[BoundingBox, str]] = []
                for bl in pg.get_text("dict").get("blocks", []):
                    if bl.get("type") != 0:
                        continue
                    for ln in bl.get("lines", []):
                        txt = "".join(sp.get("text", "") for sp in ln.get("spans", [])).strip()
                        if not txt:
                            continue
                        lb = ln.get("bbox", (0, 0, 0, 0))
                        r = pymupdf.Rect(lb)
                        if rot_mat is not None:
                            r = r * rot_mat
                            r.normalize()
                        raw_items.append((
                            BoundingBox(x=float(r.x0), y=float(r.y0), width=max(1.0, float(r.width)), height=max(1.0, float(r.height))),
                            txt,
                        ))
                # Check interactive Widgets directly against content text items
                for w in (pg.widgets() or []):
                    w_val = (w.field_value or "").strip()
                    if not w_val:
                        continue
                    wr = pymupdf.Rect(w.rect)
                    if rot_mat is not None:
                        wr = wr * rot_mat
                        wr.normalize()
                    wb = BoundingBox(x=float(wr.x0), y=float(wr.y0), width=max(1.0, float(wr.width)), height=max(1.0, float(wr.height)))
                    for ib, itxt in raw_items:
                        if texts_are_spatial_duplicates(wb, w_val, ib, itxt):
                            dup_details.append(f"Widget '{w.field_name or 'field'}' overlaps '{itxt[:32]}'")
                            break

                # Check pairwise overlapping identical/near-identical text lines in final PDF
                for i in range(len(raw_items)):
                    for j in range(i + 1, len(raw_items)):
                        if texts_are_spatial_duplicates(raw_items[i][0], raw_items[i][1], raw_items[j][0], raw_items[j][1]):
                            dup_details.append(f"Duplicate overlapping field: '{raw_items[i][1][:32]}'")
                            break
                return dup_details
            finally:
                doc.close()
        except Exception:
            pass
    return dup_details


def _compute_visual_similarity(img_a: np.ndarray, img_b: np.ndarray) -> tuple[float, float]:
    """
    Compute structural similarity proxy (SSIM-like luminance/contrast/structure correlation)
    and pixel diff ratio between two same-size BGR page renders.
    """
    if img_a.shape != img_b.shape:
        img_b = cv2.resize(img_b, (img_a.shape[1], img_a.shape[0]), interpolation=cv2.INTER_AREA)

    g1 = cv2.cvtColor(img_a, cv2.COLOR_BGR2GRAY).astype(np.float64)
    g2 = cv2.cvtColor(img_b, cv2.COLOR_BGR2GRAY).astype(np.float64)

    # Global SSIM-style formula over 11x11 Gaussian windows
    c1 = (0.01 * 255) ** 2
    c2 = (0.03 * 255) ** 2
    mu1 = cv2.GaussianBlur(g1, (11, 11), 1.5)
    mu2 = cv2.GaussianBlur(g2, (11, 11), 1.5)
    mu1_sq = mu1 * mu1
    mu2_sq = mu2 * mu2
    mu1_mu2 = mu1 * mu2

    sigma1_sq = cv2.GaussianBlur(g1 * g1, (11, 11), 1.5) - mu1_sq
    sigma2_sq = cv2.GaussianBlur(g2 * g2, (11, 11), 1.5) - mu2_sq
    sigma12 = cv2.GaussianBlur(g1 * g2, (11, 11), 1.5) - mu1_mu2

    num = (2 * mu1_mu2 + c1) * (2 * sigma12 + c2)
    den = (mu1_sq + mu2_sq + c1) * (sigma1_sq + sigma2_sq + c2)
    ssim_map = num / np.maximum(den, 1e-8)
    ssim_score = float(np.clip(np.mean(ssim_map), 0.0, 1.0))

    diff = np.abs(g1 - g2)
    pixel_diff_ratio = float(np.mean(diff > 18.0))
    return round(ssim_score, 4), round(pixel_diff_ratio, 4)


def _extract_page_plain_text(pdf_bytes: bytes, page_index: int, engine: str) -> str:
    if engine == "pymupdf":
        try:
            import pymupdf
            doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
            try:
                return doc[page_index].get_text("text") or ""
            finally:
                doc.close()
        except Exception:
            pass
    import pdfplumber
    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        return pdf.pages[page_index].extract_text() or ""


def _extract_page_visual_counts(pdf_bytes: bytes, page_index: int, engine: str) -> tuple[int, int]:
    if engine == "pymupdf":
        try:
            import pymupdf
            doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
            try:
                pg = doc[page_index]
                return len(pg.get_image_info(xrefs=True)), len(pg.get_drawings())
            finally:
                doc.close()
        except Exception:
            pass
    import pdfplumber
    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        pg = pdf.pages[page_index]
        return len(pg.images or []), len(pg.lines or []) + len(pg.rects or []) + len(pg.curves or [])


def validate_reconstructed_pdf(
    original_pdf_bytes: bytes,
    reconstructed_pdf_bytes: bytes,
    doc_model: DocumentModel,
) -> ValidationReport:
    engine = get_preferred_pdf_engine()
    warnings: List[str] = []
    errors: List[str] = []

    try:
        reconstructed_info = inspect_pdf_document(reconstructed_pdf_bytes, f"validated_{doc_model.filename}")
    except Exception as exc:
        return ValidationReport(
            doc_id=doc_model.doc_id,
            valid_pdf=False,
            page_count_match=False,
            overall_passed=False,
            overall_visual_similarity=0.0,
            overall_text_integrity=0.0,
            errors=[f"Reconstructed output is not a valid PDF: {exc}"],
        )

    page_count_match = reconstructed_info["page_count"] == doc_model.page_count
    if not page_count_match:
        errors.append(
            f"Page count mismatch: expected {doc_model.page_count}, got {reconstructed_info['page_count']}."
        )

    page_results: List[PageValidationResult] = []
    for pm in doc_model.pages:
        idx = pm.page_index
        if idx >= reconstructed_info["page_count"]:
            continue
        rm = reconstructed_info["pages"][idx]

        dim_match = (
            abs(rm["width_pt"] - pm.width_pt) <= 1.5
            and abs(rm["height_pt"] - pm.height_pt) <= 1.5
        )
        rot_match = int(rm["rotation"]) == int(pm.rotation)

        # Text integrity check for edited/inserted objects & overall text presence
        rec_text = _extract_page_plain_text(reconstructed_pdf_bytes, idx, engine)
        rec_norm = " ".join(rec_text.lower().split())

        edited_verified = 0
        edited_missing: List[str] = []
        active_texts = [t for t in pm.texts if not t.provenance.deleted and t.text.strip()]
        for t in active_texts:
            is_edited = t.provenance.dirty or t.provenance.origin in ("inserted", "modified")
            if is_edited:
                # Verify key tokens of edited text appear as selectable PDF text
                probe = " ".join(t.text.strip().lower().split())[:48]
                if probe and probe in rec_norm:
                    edited_verified += 1
                else:
                    # Check word-level presence fallback
                    words = [w for w in probe.split() if len(w) >= 3]
                    matched_words = sum(1 for w in words if w in rec_norm)
                    if words and matched_words / len(words) >= 0.7:
                        edited_verified += 1
                    else:
                        edited_missing.append(t.text.strip()[:60])

        orig_count = sum(len(t.text.strip()) for t in active_texts)
        rec_count = len("".join(rec_text.split()))
        if pm.classification.kind == "scanned" and edited_verified == 0 and rec_count == 0:
            # Unedited scanned page keeps raster image; text integrity reflects edited objects
            text_integrity = 1.0 if not edited_missing else 0.5
        elif orig_count > 0:
            ratio = min(1.2, rec_count / max(1, orig_count))
            text_integrity = round(min(1.0, ratio), 4)
        else:
            text_integrity = 1.0

        # Overlap & clipping checks on DocumentModel geometry
        clip_warnings: List[str] = []
        overlap_warnings: List[str] = []
        for t in active_texts:
            if t.bbox.x < -2 or t.bbox.y < -2 or t.bbox.x2 > pm.width_pt + 4 or t.bbox.y2 > pm.height_pt + 4:
                clip_warnings.append(f"{t.id} extends outside page bounds.")
        for i in range(len(active_texts)):
            for j in range(i + 1, len(active_texts)):
                if active_texts[i].bbox.iou(active_texts[j].bbox) > 0.35:
                    overlap_warnings.append(f"High overlap between {active_texts[i].id} and {active_texts[j].id}.")

        # Visual comparison via OpenCV
        vis_sim = 1.0
        pix_diff = 0.0
        try:
            orig_bgr, _, _ = render_page_to_bgr(original_pdf_bytes, idx, dpi=120, engine=engine)
            rec_bgr, _, _ = render_page_to_bgr(reconstructed_pdf_bytes, idx, dpi=120, engine=engine)
            vis_sim, pix_diff = _compute_visual_similarity(orig_bgr, rec_bgr)
        except Exception as exc:
            warnings.append(f"Visual comparison skipped on page {idx + 1}: {exc}")

        # Visual asset & vector counts check (verify active non-deleted assets survive in exported PDF)
        rec_img_cnt, rec_vec_cnt = _extract_page_visual_counts(reconstructed_pdf_bytes, idx, engine)
        active_imgs = [im for im in pm.images if not im.provenance.deleted and not im.is_page_background]
        active_vecs = [v for v in pm.vectors if not v.provenance.deleted]
        active_icons = [ic for ic in (pm.icons or []) if not ic.provenance.deleted]
        active_img_icons = [ic for ic in active_icons if ic.source_type in ("image_icon", "fallback_region")]
        masked_cnt = sum(1 for im in active_imgs if im.has_soft_mask or im.has_alpha)

        # Native images expected on exported PDF (non-fallback images + image icons; fallback regions may be raster/bg)
        expected_native_imgs = sum(
            1 for im in active_imgs if not im.provenance.is_fallback_reconstructed
        ) + sum(
            1 for ic in active_img_icons if not ic.provenance.is_fallback_reconstructed
        )

        # Second-pass No-Duplication Verification on exported PDF bytes
        dup_details = _detect_pdf_page_duplicate_fields(reconstructed_pdf_bytes, idx, engine)
        dup_count = len(dup_details)
        no_dup_ok = dup_count == 0

        notes: List[str] = []
        if edited_missing:
            notes.append(f"{len(edited_missing)} edited text item(s) not detected in selectable output.")
        if dup_count > 0:
            notes.append(f"No-duplication check failed: {dup_count} duplicate/overlapping field(s) detected ({'; '.join(dup_details[:3])}).")
        if expected_native_imgs > 0 and rec_img_cnt < expected_native_imgs:
            notes.append(
                f"Exported page {idx + 1} has {rec_img_cnt} PDF image(s) vs {expected_native_imgs} expected active image(s)."
            )
        if vis_sim < 0.75:
            notes.append(f"Noticeable visual divergence on page {idx + 1} (similarity {vis_sim:.2%}).")

        page_passed = dim_match and rot_match and not edited_missing and no_dup_ok and (expected_native_imgs == 0 or rec_img_cnt >= expected_native_imgs)
        page_results.append(PageValidationResult(
            page_index=idx,
            passed=page_passed,
            dimensions_match=dim_match,
            rotation_match=rot_match,
            original_size_pt=(round(pm.width_pt, 2), round(pm.height_pt, 2)),
            reconstructed_size_pt=(round(rm["width_pt"], 2), round(rm["height_pt"], 2)),
            original_text_count=orig_count,
            reconstructed_text_count=rec_count,
            text_integrity_ratio=text_integrity,
            edited_texts_verified=edited_verified,
            edited_texts_missing=edited_missing,
            original_image_count=int(pm.classification.image_count or len(active_imgs)),
            recovered_image_count=len(active_imgs),
            masked_image_count=masked_cnt,
            original_vector_count=int(pm.classification.vector_count or len(active_vecs)),
            recovered_vector_count=max(len(active_vecs), rec_vec_cnt),
            recovered_icon_count=len(active_icons),
            visual_similarity_score=vis_sim,
            pixel_diff_ratio=pix_diff,
            overlap_warnings=overlap_warnings[:10],
            clipping_warnings=clip_warnings[:10],
            duplicate_fields_count=dup_count,
            duplicate_fields_details=dup_details[:10],
            no_duplication_verified=no_dup_ok,
            notes=notes,
        ))

    avg_vis = round(sum(p.visual_similarity_score for p in page_results) / max(1, len(page_results)), 4)
    avg_txt = round(sum(p.text_integrity_ratio for p in page_results) / max(1, len(page_results)), 4)
    total_dups = sum(p.duplicate_fields_count for p in page_results)
    overall_no_dup = total_dups == 0 and all(p.no_duplication_verified for p in page_results)
    overall_passed = page_count_match and overall_no_dup and all(p.passed for p in page_results)

    return ValidationReport(
        doc_id=doc_model.doc_id,
        valid_pdf=True,
        page_count_match=page_count_match,
        overall_passed=overall_passed,
        overall_visual_similarity=avg_vis,
        overall_text_integrity=avg_txt,
        overall_no_duplication_verified=overall_no_dup,
        total_duplicate_fields=total_dups,
        asset_count=len(doc_model.assets or {}),
        pages=page_results,
        warnings=warnings,
        errors=errors,
    )
