"""
Phase 6: Localized OpenCV Visual Recovery Fallback Engine.

When native PDF extraction cannot recover embedded photos, logos, dividers,
or icons (e.g., scanned resumes, flattened graphics, or rasterized pages),
this module inspects ONLY the unrecovered non-text regions of a clean 240-DPI
original PDF render using OpenCV connected-component / contour segmentation.

Every fallback-recovered element records explicit provenance:
  - recovery_method
  - source page & original_bbox
  - resolution_dpi
  - confidence
  - is_fallback_reconstructed = True
"""

from __future__ import annotations

import base64
import hashlib
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

from backend.engines.native_extractor import _classify_image_role
from backend.engines.ocr_engine import render_page_to_bgr
from backend.models.document_model import (
    BoundingBox,
    IconObject,
    ImageObject,
    Provenance,
    StyleModel,
    TextObject,
    VectorObject,
    VisualAsset,
    px_to_pt,
)


def _encode_rgba_crop_to_asset(
    bgr_crop: np.ndarray,
    make_bg_transparent: bool,
    assets_registry: Dict[str, VisualAsset],
    dpi: int,
) -> Tuple[str, int, int, bool]:
    """Encode a localized BGR crop (optionally keying uniform background to alpha) into VisualAsset."""
    h, w = bgr_crop.shape[:2]
    has_alpha = False
    if make_bg_transparent:
        # Sample border pixels to estimate uniform paper/panel color for clean alpha keying
        border = np.concatenate([bgr_crop[0, :], bgr_crop[-1, :], bgr_crop[:, 0], bgr_crop[:, -1]], axis=0)
        bg_bgr = np.median(border, axis=0).astype(np.float32)
        dist = np.linalg.norm(bgr_crop.astype(np.float32) - bg_bgr, axis=2)
        alpha = np.clip((dist - 18.0) * (255.0 / 28.0), 0, 255).astype(np.uint8)
        bgra = cv2.cvtColor(bgr_crop, cv2.COLOR_BGR2BGRA)
        bgra[:, :, 3] = alpha
        ok, buf = cv2.imencode(".png", bgra)
        has_alpha = True
    else:
        ok, buf = cv2.imencode(".png", bgr_crop)

    if not ok:
        return "", w, h, False

    raw = buf.tobytes()
    digest = hashlib.sha256(raw).hexdigest()[:16]
    asset_id = f"asset_{digest}"
    if asset_id in assets_registry:
        assets_registry[asset_id].occurrence_count += 1
    else:
        b64 = base64.b64encode(raw).decode("ascii")
        assets_registry[asset_id] = VisualAsset(
            asset_id=asset_id,
            digest=digest,
            mime_type="image/png",
            data_uri=f"data:image/png;base64,{b64}",
            natural_width=w,
            natural_height=h,
            has_alpha=has_alpha,
            has_soft_mask=False,
            color_space="RGBA" if has_alpha else "RGB",
            xres=dpi,
            yres=dpi,
            bpc=8,
            origin="reconstructed",
            occurrence_count=1,
        )
    return asset_id, w, h, has_alpha


def recover_visual_elements_fallback(
    pdf_bytes: bytes,
    page_index: int,
    strategy: str,
    width_pt: float,
    height_pt: float,
    existing_texts: List[TextObject],
    existing_images: List[ImageObject],
    existing_icons: List[IconObject],
    existing_vectors: List[VectorObject],
    assets_registry: Dict[str, VisualAsset],
    engine: str = "pymupdf",
    dpi: int = 240,
) -> Dict[str, Any]:
    """
    Detect and extract unrecovered photos, logos, dividers, and icons from
    non-text regions of scanned or mixed pages using OpenCV.
    """
    if strategy == "native_only":
        return {"images": [], "icons": [], "vectors": [], "warnings": []}

    bgr, _, _ = render_page_to_bgr(pdf_bytes, page_index, dpi=dpi, engine=engine)
    img_h, img_w = bgr.shape[:2]
    scale = dpi / 72.0

    # Estimate page background color (median of outer 4px frame)
    border = np.concatenate([bgr[0:4, :].reshape(-1, 3), bgr[-4:, :].reshape(-1, 3)], axis=0)
    page_bg = np.median(border, axis=0).astype(np.float32)

    # Difference map against page background -> foreground mask
    diff = np.linalg.norm(bgr.astype(np.float32) - page_bg, axis=2)
    fg_mask = (diff > 24.0).astype(np.uint8) * 255

    # Erase already-recovered regions (texts, non-bg images, icons, non-bg vectors)
    def mask_out_box(b: BoundingBox, pad_pt: float = 2.0) -> None:
        x1 = max(0, int((b.x - pad_pt) * scale))
        y1 = max(0, int((b.y - pad_pt) * scale))
        x2 = min(img_w, int((b.x2 + pad_pt) * scale))
        y2 = min(img_h, int((b.y2 + pad_pt) * scale))
        if x2 > x1 and y2 > y1:
            fg_mask[y1:y2, x1:x2] = 0

    for t in existing_texts:
        mask_out_box(t.bbox, pad_pt=2.5)
    for im in existing_images:
        if not im.is_page_background:
            mask_out_box(im.bbox, pad_pt=2.0)
    for ico in existing_icons:
        mask_out_box(ico.bbox, pad_pt=2.0)
    for v in existing_vectors:
        if v.semantic_role != "background_panel":
            mask_out_box(v.bbox, pad_pt=2.0)

    # Slight morphological close to connect broken edges within icons/photos
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    closed = cv2.morphologyEx(fg_mask, cv2.MORPH_CLOSE, kernel, iterations=1)
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    recovered_images: List[ImageObject] = []
    recovered_icons: List[IconObject] = []
    recovered_vectors: List[VectorObject] = []
    warnings: List[str] = []

    seq_img = 0
    seq_ico = 0
    seq_vec = 0

    for cnt in contours:
        x_px, y_px, w_px, h_px = cv2.boundingRect(cnt)
        w_pt = px_to_pt(w_px, dpi)
        h_pt = px_to_pt(h_px, dpi)
        x_pt = px_to_pt(x_px, dpi)
        y_pt = px_to_pt(y_px, dpi)

        # Ignore tiny speckle noise or full-page frames
        if w_pt < 5.0 and h_pt < 5.0:
            continue
        if w_pt > width_pt * 0.94 and h_pt > height_pt * 0.94:
            continue

        bbox_pt = BoundingBox(x=x_pt, y=y_pt, width=w_pt, height=h_pt)
        crop = bgr[y_px:y_px + h_px, x_px:x_px + w_px]
        if crop.size == 0:
            continue

        # Never duplicate already-recovered native images, icons, or background/filled vector panels
        is_existing_dup = False
        for ev in existing_vectors:
            if bbox_pt.iou(ev.bbox) > 0.55:
                is_existing_dup = True
                break
            inter_x1 = max(bbox_pt.x, ev.bbox.x)
            inter_y1 = max(bbox_pt.y, ev.bbox.y)
            inter_x2 = min(bbox_pt.x2, ev.bbox.x2)
            inter_y2 = min(bbox_pt.y2, ev.bbox.y2)
            if inter_x2 > inter_x1 and inter_y2 > inter_y1:
                inter_area = (inter_x2 - inter_x1) * (inter_y2 - inter_y1)
                if inter_area / max(1.0, bbox_pt.area) > 0.85 and float(np.std(crop)) < 14.0:
                    is_existing_dup = True
                    break
        if not is_existing_dup:
            for eim in existing_images:
                if bbox_pt.iou(eim.bbox) > 0.55:
                    is_existing_dup = True
                    break
        if not is_existing_dup:
            for eico in existing_icons:
                if bbox_pt.iou(eico.bbox) > 0.55:
                    is_existing_dup = True
                    break
        if is_existing_dup:
            continue

        # 1. Thin horizontal or vertical divider rule
        if (h_pt <= 5.5 and w_pt >= 36.0) or (w_pt <= 5.5 and h_pt >= 36.0):
            seq_vec += 1
            b_val, g_val, r_val = [int(np.median(crop[:, :, i])) for i in range(3)]
            hex_col = f"#{r_val:02x}{g_val:02x}{b_val:02x}"
            is_horiz = w_pt >= h_pt
            pts = (
                [(x_pt, y_pt + h_pt / 2.0), (x_pt + w_pt, y_pt + h_pt / 2.0)]
                if is_horiz
                else [(x_pt + w_pt / 2.0, y_pt), (x_pt + w_pt / 2.0, y_pt + h_pt)]
            )
            recovered_vectors.append(VectorObject(
                id=f"p{page_index}_fb_vec_{seq_vec}",
                shape_type="line",
                semantic_role="divider",
                bbox=bbox_pt,
                z_index=24,
                points=pts,
                svg_path=f"M {pts[0][0] - x_pt:.2f} {pts[0][1] - y_pt:.2f} L {pts[1][0] - x_pt:.2f} {pts[1][1] - y_pt:.2f}",
                style=StyleModel(color=hex_col, stroke_color=hex_col, stroke_width=max(0.75, min(w_pt, h_pt))),
                provenance=Provenance(
                    origin="reconstructed",
                    confidence=0.84,
                    source_engine="opencv",
                    recovery_method="opencv_line_contour",
                    resolution_dpi=dpi,
                    is_fallback_reconstructed=True,
                    original_bbox=bbox_pt.model_copy(deep=True),
                    notes=["Divider recovered from raster page via OpenCV contour fallback."],
                ),
            ))
            continue

        # 2. Small icon region (7..34pt)
        if 7.0 <= max(w_pt, h_pt) <= 34.0 and min(w_pt, h_pt) >= 5.0:
            seq_ico += 1
            asset_id, _, _, _ = _encode_rgba_crop_to_asset(crop, make_bg_transparent=True, assets_registry=assets_registry, dpi=dpi)
            if not asset_id:
                continue
            recovered_icons.append(IconObject(
                id=f"p{page_index}_fb_ico_{seq_ico}",
                source_type="fallback_region",
                bbox=bbox_pt,
                z_index=64 + seq_ico,
                asset_id=asset_id,
                provenance=Provenance(
                    origin="reconstructed",
                    confidence=0.80,
                    source_engine="opencv",
                    recovery_method="opencv_icon_crop",
                    resolution_dpi=dpi,
                    is_fallback_reconstructed=True,
                    original_bbox=bbox_pt.model_copy(deep=True),
                    notes=[f"Localized icon cropped at {dpi} DPI from unrecovered non-text region."],
                ),
            ))
            continue

        # 3. Larger non-text photo / logo / graphic (>= 28pt)
        if max(w_pt, h_pt) >= 28.0 and min(w_pt, h_pt) >= 14.0:
            # Verify crop has real visual variance (skip faint scan border smudges)
            if float(np.std(crop)) < 8.0:
                continue
            seq_img += 1
            ok, png_buf = cv2.imencode(".png", crop)
            raw_bytes = png_buf.tobytes() if ok else b""
            role = _classify_image_role(bbox_pt, width_pt, height_pt, raw_bytes)
            # Key transparent background only for logos/decorative graphics, keep full rectangle for photos
            transparent_bg = role in ("company_logo", "institution_logo", "decorative_image")
            asset_id, nat_w, nat_h, has_alpha = _encode_rgba_crop_to_asset(
                crop, make_bg_transparent=transparent_bg, assets_registry=assets_registry, dpi=dpi
            )
            if not asset_id:
                continue
            recovered_images.append(ImageObject(
                id=f"p{page_index}_fb_img_{seq_img}",
                asset_id=asset_id,
                semantic_role=role,
                bbox=bbox_pt,
                z_index=32 + seq_img,
                is_profile_photo=(role == "profile_photo"),
                has_alpha=has_alpha,
                mime_type="image/png",
                natural_width=nat_w,
                natural_height=nat_h,
                provenance=Provenance(
                    origin="reconstructed",
                    confidence=0.82,
                    source_engine="opencv",
                    recovery_method="opencv_region_crop",
                    resolution_dpi=dpi,
                    is_fallback_reconstructed=True,
                    original_bbox=bbox_pt.model_copy(deep=True),
                    notes=[f"Visual region ({role}) recovered at {dpi} DPI via OpenCV segmentation fallback."],
                ),
            ))

    return {
        "images": recovered_images,
        "icons": recovered_icons,
        "vectors": recovered_vectors,
        "warnings": warnings,
    }
