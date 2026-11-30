"""
Phase 10: Native-First Selective PDF Reconstruction & Export Engine.

Strategy:
  A. Untouched native objects (text, images, masks, icons, vectors) remain untouched
     in the original PDF stream.
  B. Modified/moved/deleted native text, icons, images, and vectors are removed
     ONLY at their original bounding box via transparent selective redaction
     and re-inserted at their new geometry/style.
  C. Scanned pages preserve their background image; edited/moved OCR or fallback
     visual regions are cleanly background-filled at their old box and real
     selectable text / vectors / assets are placed on top.
  D. Complex Bezier paths, font icons, and vector icon clusters are drawn as genuine
     vector paths in the output PDF rather than downgraded to plain rectangles.
  E. Permissive fallback (BIOTAILR_PDF_ENGINE=permissive) uses pypdf + reportlab.
"""

from __future__ import annotations

import base64
import io
import re
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image

from backend.engines.inspector import get_preferred_pdf_engine
from backend.engines.ocr_engine import render_page_to_bgr
from backend.models.document_model import (
    BoundingBox,
    DocumentModel,
    IconObject,
    ImageObject,
    StyleModel,
    TextObject,
    VectorObject,
)

SVG_CMD_TOKEN_RE = re.compile(r"[MmLlHhVvCcQqZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?")


def _hex_to_rgb_float(hex_color: Optional[str]) -> Optional[Tuple[float, float, float]]:
    if not hex_color:
        return None
    s = hex_color.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return (0.0, 0.0, 0.0)
    try:
        r = int(s[0:2], 16) / 255.0
        g = int(s[2:4], 16) / 255.0
        b = int(s[4:6], 16) / 255.0
        return (r, g, b)
    except ValueError:
        return (0.0, 0.0, 0.0)


def _map_to_pymupdf_base14(style: StyleModel) -> str:
    fam = (style.font_family or style.mapped_font_family or "Helvetica").lower()
    bold = style.font_weight == "bold"
    italic = style.font_style == "italic"

    if any(k in fam for k in ("times", "georgia", "garamond", "cambria", "serif")):
        if bold and italic:
            return "tibi"
        if bold:
            return "tibo"
        if italic:
            return "tiit"
        return "tiro"

    if any(k in fam for k in ("courier", "mono", "consolas", "jetbrains")):
        if bold and italic:
            return "cobi"
        if bold:
            return "cobo"
        if italic:
            return "coit"
        return "cour"

    if bold and italic:
        return "hebi"
    if bold:
        return "hebo"
    if italic:
        return "heit"
    return "helv"


def _bbox_changed(a: Optional[BoundingBox], b: BoundingBox, tol: float = 0.8) -> bool:
    if a is None:
        return True
    return (
        abs(a.x - b.x) > tol
        or abs(a.y - b.y) > tol
        or abs(a.width - b.width) > tol
        or abs(a.height - b.height) > tol
    )


def _is_obj_modified(obj) -> bool:
    if obj.provenance.deleted or obj.provenance.dirty:
        return True
    if obj.provenance.origin in ("inserted", "modified"):
        return True
    if obj.provenance.original_bbox is not None and _bbox_changed(obj.provenance.original_bbox, obj.bbox):
        return True
    return False


def _text_is_modified(t: TextObject) -> bool:
    if _is_obj_modified(t):
        return True
    if t.provenance.original_text is not None and t.text != t.provenance.original_text:
        return True
    return False


def _decode_data_uri(data_uri: str) -> Optional[bytes]:
    if not data_uri or "," not in data_uri:
        return None
    try:
        _, b64 = data_uri.split(",", 1)
        return base64.b64decode(b64)
    except Exception:
        return None


def _resolve_asset_bytes(obj, doc_model: DocumentModel) -> Optional[bytes]:
    uri = getattr(obj, "data_uri", "") or ""
    if not uri and getattr(obj, "asset_id", None) and doc_model.assets:
        asset = doc_model.assets.get(obj.asset_id)
        if asset:
            uri = asset.data_uri
    return _decode_data_uri(uri)


def _apply_crop_and_rotation_if_needed(img_bytes: bytes, crop_box: Optional[BoundingBox], rotation: float) -> bytes:
    if not crop_box and abs(rotation) < 0.5:
        return img_bytes
    try:
        im = Image.open(io.BytesIO(img_bytes))
        if crop_box and crop_box.width > 0 and crop_box.height > 0:
            # Support normalized (0..1) crop box
            if crop_box.x2 <= 1.05 and crop_box.y2 <= 1.05:
                w, h = im.size
                left = max(0, int(round(crop_box.x * w)))
                top = max(0, int(round(crop_box.y * h)))
                right = min(w, int(round(crop_box.x2 * w)))
                bottom = min(h, int(round(crop_box.y2 * h)))
            else:
                left = max(0, int(round(crop_box.x)))
                top = max(0, int(round(crop_box.y)))
                right = min(im.width, int(round(crop_box.x2)))
                bottom = min(im.height, int(round(crop_box.y2)))
            if right > left + 1 and bottom > top + 1:
                im = im.crop((left, top, right, bottom))
        if abs(rotation) >= 0.5:
            im = im.convert("RGBA").rotate(-rotation, expand=True, resample=Image.Resampling.BICUBIC)
        out = io.BytesIO()
        fmt = "PNG" if im.mode in ("RGBA", "LA", "P") else "PNG"
        im.save(out, format=fmt)
        return out.getvalue()
    except Exception:
        return img_bytes


def _draw_local_svg_path_on_shape(
    shape,
    svg_path: str,
    offset_x: float,
    offset_y: float,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    pt_matrix=None,
) -> bool:
    """Parse local SVG path (M, L, H, V, C, Q, Z) and draw onto a PyMuPDF Shape."""
    import pymupdf

    tokens = SVG_CMD_TOKEN_RE.findall(svg_path or "")
    if not tokens:
        return False

    def is_num(tok: str) -> bool:
        return not (len(tok) == 1 and tok.isalpha())

    def pt(x: float, y: float) -> pymupdf.Point:
        p = pymupdf.Point(offset_x + x * scale_x, offset_y + y * scale_y)
        return (p * pt_matrix) if pt_matrix is not None else p

    i = 0
    cmd = ""
    cur_x, cur_y = 0.0, 0.0
    start_x, start_y = 0.0, 0.0
    drew = False

    while i < len(tokens):
        if not is_num(tokens[i]):
            cmd = tokens[i]
            i += 1
            if cmd in ("Z", "z"):
                if (cur_x, cur_y) != (start_x, start_y):
                    shape.draw_line(pt(cur_x, cur_y), pt(start_x, start_y))
                    drew = True
                cur_x, cur_y = start_x, start_y
                continue

        if cmd in ("M", "m"):
            first = True
            while i + 1 < len(tokens) and is_num(tokens[i]) and is_num(tokens[i + 1]):
                vx, vy = float(tokens[i]), float(tokens[i + 1])
                i += 2
                nx, ny = (cur_x + vx, cur_y + vy) if cmd == "m" else (vx, vy)
                if first:
                    start_x, start_y = nx, ny
                    first = False
                else:
                    shape.draw_line(pt(cur_x, cur_y), pt(nx, ny))
                    drew = True
                cur_x, cur_y = nx, ny
        elif cmd in ("L", "l"):
            while i + 1 < len(tokens) and is_num(tokens[i]) and is_num(tokens[i + 1]):
                vx, vy = float(tokens[i]), float(tokens[i + 1])
                i += 2
                nx, ny = (cur_x + vx, cur_y + vy) if cmd == "l" else (vx, vy)
                shape.draw_line(pt(cur_x, cur_y), pt(nx, ny))
                cur_x, cur_y = nx, ny
                drew = True
        elif cmd in ("H", "h"):
            while i < len(tokens) and is_num(tokens[i]):
                vx = float(tokens[i])
                i += 1
                nx = cur_x + vx if cmd == "h" else vx
                shape.draw_line(pt(cur_x, cur_y), pt(nx, cur_y))
                cur_x = nx
                drew = True
        elif cmd in ("V", "v"):
            while i < len(tokens) and is_num(tokens[i]):
                vy = float(tokens[i])
                i += 1
                ny = cur_y + vy if cmd == "v" else vy
                shape.draw_line(pt(cur_x, cur_y), pt(cur_x, ny))
                cur_y = ny
                drew = True
        elif cmd in ("C", "c"):
            while i + 5 < len(tokens) and all(is_num(tokens[i + k]) for k in range(6)):
                vals = [float(tokens[i + k]) for k in range(6)]
                i += 6
                if cmd == "c":
                    p1 = pt(cur_x + vals[0], cur_y + vals[1])
                    p2 = pt(cur_x + vals[2], cur_y + vals[3])
                    p3x, p3y = cur_x + vals[4], cur_y + vals[5]
                else:
                    p1 = pt(vals[0], vals[1])
                    p2 = pt(vals[2], vals[3])
                    p3x, p3y = vals[4], vals[5]
                shape.draw_bezier(pt(cur_x, cur_y), p1, p2, pt(p3x, p3y))
                cur_x, cur_y = p3x, p3y
                drew = True
        elif cmd in ("Q", "q"):
            while i + 3 < len(tokens) and all(is_num(tokens[i + k]) for k in range(4)):
                vals = [float(tokens[i + k]) for k in range(4)]
                i += 4
                if cmd == "q":
                    qx, qy = cur_x + vals[0], cur_y + vals[1]
                    ex, ey = cur_x + vals[2], cur_y + vals[3]
                else:
                    qx, qy = vals[0], vals[1]
                    ex, ey = vals[2], vals[3]
                # Elevate quadratic Bezier to cubic Bezier
                c1x = cur_x + (2.0 / 3.0) * (qx - cur_x)
                c1y = cur_y + (2.0 / 3.0) * (qy - cur_y)
                c2x = ex + (2.0 / 3.0) * (qx - ex)
                c2y = ey + (2.0 / 3.0) * (qy - ey)
                shape.draw_bezier(pt(cur_x, cur_y), pt(c1x, c1y), pt(c2x, c2y), pt(ex, ey))
                cur_x, cur_y = ex, ey
                drew = True
        else:
            i += 1
    return drew


def _sample_local_bg_rgb_float(
    bgr: Optional[np.ndarray],
    bbox: BoundingBox,
    dpi: int = 150,
) -> Tuple[float, float, float]:
    if bgr is None:
        return (1.0, 1.0, 1.0)
    h, w = bgr.shape[:2]
    scale = dpi / 72.0
    pad = 4
    x1 = max(0, min(w - 1, int(bbox.x * scale) - pad))
    y1 = max(0, min(h - 1, int(bbox.y * scale) - pad))
    x2 = max(x1 + 1, min(w, int(bbox.x2 * scale) + pad))
    y2 = max(y1 + 1, min(h, int(bbox.y2 * scale) + pad))
    patch = bgr[y1:y2, x1:x2]
    if patch.size == 0:
        return (1.0, 1.0, 1.0)
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    thresh = np.percentile(gray, 75)
    bg_pixels = patch[gray >= thresh]
    if len(bg_pixels) == 0:
        return (1.0, 1.0, 1.0)
    b_val, g_val, r_val = [float(np.median(bg_pixels[:, i])) / 255.0 for i in range(3)]
    return (r_val, g_val, b_val)


def reconstruct_pdf_bytes(
    original_pdf_bytes: bytes,
    doc_model: DocumentModel,
    force_engine: Optional[str] = None,
) -> Tuple[bytes, List[str]]:
    engine = force_engine or get_preferred_pdf_engine()
    if engine == "pymupdf":
        try:
            return _reconstruct_pymupdf(original_pdf_bytes, doc_model)
        except Exception as exc:
            out_bytes, w = _reconstruct_permissive(original_pdf_bytes, doc_model)
            w.insert(0, f"PyMuPDF selective reconstruction fallback ({exc}); used permissive overlay.")
            return out_bytes, w
    return _reconstruct_permissive(original_pdf_bytes, doc_model)


def _boxes_intersect(a: BoundingBox, b: BoundingBox) -> bool:
    return a.x < b.x2 and a.x2 > b.x and a.y < b.y2 and a.y2 > b.y


def _coverage_ratio(inner: BoundingBox, outer: BoundingBox) -> float:
    ix1 = max(inner.x, outer.x)
    iy1 = max(inner.y, outer.y)
    ix2 = min(inner.x2, outer.x2)
    iy2 = min(inner.y2, outer.y2)
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    return ((ix2 - ix1) * (iy2 - iy1)) / max(1.0, inner.area)


def _reconstruct_pymupdf(original_pdf_bytes: bytes, doc_model: DocumentModel) -> Tuple[bytes, List[str]]:
    import pymupdf

    warnings: List[str] = []
    doc = pymupdf.open(stream=original_pdf_bytes, filetype="pdf")
    try:
        for page_model in doc_model.pages:
            if page_model.page_index >= len(doc):
                continue
            page = doc[page_model.page_index]
            page_rotation = int(page.rotation or 0) % 360
            derot_mat = page.derotation_matrix if page_rotation != 0 else None
            is_scanned = page_model.classification.kind == "scanned"

            def to_pdf_rect(bbox: BoundingBox, pad: float = 0.0) -> pymupdf.Rect:
                r = pymupdf.Rect(bbox.x - pad, bbox.y - pad, bbox.x2 + pad, bbox.y2 + pad)
                if derot_mat is not None:
                    r = r * derot_mat
                    r.normalize()
                return r

            def to_pdf_point(x: float, y: float) -> pymupdf.Point:
                p = pymupdf.Point(x, y)
                return (p * derot_mat) if derot_mat is not None else p

            modified_texts = [t for t in page_model.texts if _text_is_modified(t)]
            modified_images = [
                im for im in page_model.images
                if not im.is_page_background and (_is_obj_modified(im) or im.crop_box is not None)
            ]
            modified_icons = [ico for ico in (page_model.icons or []) if _is_obj_modified(ico)]
            modified_vectors = [v for v in page_model.vectors if _is_obj_modified(v)]
            suppressed_dups = list(getattr(page_model, "suppressed_duplicate_bboxes", []) or [])

            if not modified_texts and not modified_images and not modified_icons and not modified_vectors and not suppressed_dups:
                continue

            # Track promoted untouched objects that would be removed by enclosing redaction or buried under overlay=True edits
            mod_text_ids = {t.id for t in modified_texts}
            mod_img_ids = {im.id for im in modified_images}
            mod_ico_ids = {ic.id for ic in modified_icons}
            mod_vec_ids = {v.id for v in modified_vectors}

            emit_texts: Dict[str, TextObject] = {t.id: t for t in modified_texts}
            # If the source PDF already had overlapping duplicate native/widget spans that extraction collapsed,
            # clean the suppressed duplicate area and re-emit the single authoritative TextObject cleanly on export.
            if suppressed_dups:
                for db in suppressed_dups:
                    for t in page_model.texts:
                        if not t.provenance.deleted and db.iou(t.bbox) > 0.15:
                            emit_texts[t.id] = t
            emit_images: Dict[str, ImageObject] = {im.id: im for im in modified_images}
            emit_icons: Dict[str, IconObject] = {ic.id: ic for ic in modified_icons}
            emit_vectors: Dict[str, VectorObject] = {v.id: v for v in modified_vectors}

            def _vec_pad(obj, orig_b: BoundingBox) -> float:
                sw = float(getattr(obj.style, "stroke_width", 0.0) or 0.0)
                for sp in getattr(obj, "subpaths", []) or []:
                    sw = max(sw, float(getattr(sp, "stroke_width", 0.0) or 0.0))
                if max(orig_b.width, orig_b.height) <= 72.0:
                    return max(4.5, sw + 2.5)
                return max(0.8, sw * 0.75 + 0.5)

            vec_redact_boxes: List[BoundingBox] = []
            for v in modified_vectors:
                ob = v.provenance.original_bbox
                if ob is not None and v.provenance.origin != "inserted" and not v.provenance.is_fallback_reconstructed:
                    p_v = _vec_pad(v, ob)
                    vec_redact_boxes.append(BoundingBox(x=ob.x - p_v, y=ob.y - p_v, width=ob.width + 2 * p_v, height=ob.height + 2 * p_v))
            for ic in modified_icons:
                ob = ic.provenance.original_bbox
                if ic.source_type == "vector_cluster" and ob is not None and ic.provenance.origin != "inserted":
                    p_v = _vec_pad(ic, ob)
                    vec_redact_boxes.append(BoundingBox(x=ob.x - p_v, y=ob.y - p_v, width=ob.width + 2 * p_v, height=ob.height + 2 * p_v))

            img_redact_boxes: List[BoundingBox] = [
                im.provenance.original_bbox
                for im in modified_images
                if im.provenance.original_bbox is not None and im.provenance.origin != "inserted" and not im.provenance.is_fallback_reconstructed and im.provenance.pdf_xref != 0
            ] + [
                ic.provenance.original_bbox
                for ic in modified_icons
                if ic.source_type == "image_icon" and ic.provenance.original_bbox is not None and ic.provenance.origin != "inserted" and ic.provenance.pdf_xref != 0
            ]

            def is_bg_layer(obj) -> bool:
                return bool(
                    getattr(obj, "is_page_background", False)
                    or getattr(obj, "semantic_role", "") == "background_panel"
                    or getattr(obj, "z_index", 50) <= 12
                )

            # Any active edited vector/image/icon redrawn with overlay=True can occlude higher-z untouched objects
            active_overlay_edited_objs = [
                obj for obj in (*modified_vectors, *modified_images, *modified_icons)
                if not obj.provenance.deleted and not getattr(obj, "is_page_background", False)
            ]

            # Promote untouched vectors/vector-icons covered by a redacted vector box or occluded by overlay=True edits
            for v in page_model.vectors:
                if v.id in mod_vec_ids or v.provenance.deleted:
                    continue
                if any(_coverage_ratio(v.bbox, vb) >= 0.75 for vb in vec_redact_boxes) or any(
                    v.z_index >= m.z_index and _boxes_intersect(v.bbox, m.bbox) for m in active_overlay_edited_objs
                ):
                    emit_vectors[v.id] = v

            for ic in (page_model.icons or []):
                if ic.id in mod_ico_ids or ic.provenance.deleted:
                    continue
                covered_by_vec = ic.source_type == "vector_cluster" and any(_coverage_ratio(ic.bbox, vb) >= 0.75 for vb in vec_redact_boxes)
                covered_by_img = ic.source_type == "image_icon" and any(_coverage_ratio(ic.bbox, ib) >= 0.75 for ib in img_redact_boxes)
                occluded_by_edit = any(ic.z_index >= m.z_index and _boxes_intersect(ic.bbox, m.bbox) for m in active_overlay_edited_objs)
                if covered_by_vec or covered_by_img or occluded_by_edit:
                    emit_icons[ic.id] = ic

            for im in page_model.images:
                if im.id in mod_img_ids or im.provenance.deleted or im.is_page_background:
                    continue
                if any(_coverage_ratio(im.bbox, ib) >= 0.75 for ib in img_redact_boxes) or any(
                    im.z_index >= m.z_index and _boxes_intersect(im.bbox, m.bbox) for m in active_overlay_edited_objs
                ):
                    emit_images[im.id] = im

            for t in page_model.texts:
                if t.id in mod_text_ids or t.provenance.deleted:
                    continue
                if any(t.z_index >= m.z_index and _boxes_intersect(t.bbox, m.bbox) for m in active_overlay_edited_objs):
                    emit_texts[t.id] = t

            page_bgr: Optional[np.ndarray] = None
            has_inline_img_edit = any(
                im.provenance.pdf_xref == 0 and im.provenance.origin != "inserted"
                for im in (*modified_images, *[ic for ic in modified_icons if ic.source_type == "image_icon"])
            )
            needs_bg_sample = (
                is_scanned
                or has_inline_img_edit
                or any(t.provenance.origin == "ocr" for t in modified_texts)
                or any(ico.provenance.is_fallback_reconstructed for ico in modified_icons)
                or any(im.provenance.is_fallback_reconstructed for im in modified_images)
                or any(v.provenance.is_fallback_reconstructed for v in modified_vectors)
            )
            if needs_bg_sample:
                try:
                    page_bgr, _, _ = render_page_to_bgr(original_pdf_bytes, page_model.page_index, dpi=150, engine="pymupdf")
                except Exception:
                    page_bgr = None

            def cover_with_sampled_bg(bbox: BoundingBox, pad: float = 1.0) -> None:
                bg_rgb = _sample_local_bg_rgb_float(page_bgr, bbox, dpi=150)
                shape = page.new_shape()
                shape.draw_rect(to_pdf_rect(bbox, pad=pad))
                shape.finish(fill=bg_rgb, color=None, width=0)
                shape.commit(overlay=True)

            # PASS 1: Isolated Image Redactions (images + image_icons only, NEVER combined with text/line-art)
            has_img_redacts = False
            for im in emit_images.values():
                orig_b = im.provenance.original_bbox
                if orig_b is None or im.provenance.origin == "inserted":
                    continue
                if im.provenance.is_fallback_reconstructed or im.provenance.pdf_xref == 0:
                    if im.id in mod_img_ids:
                        cover_with_sampled_bg(orig_b, pad=1.0)
                else:
                    page.add_redact_annot(to_pdf_rect(orig_b), fill=False, cross_out=False)
                    has_img_redacts = True

            for ico in emit_icons.values():
                if ico.source_type not in ("image_icon", "fallback_region"):
                    continue
                orig_b = ico.provenance.original_bbox
                if orig_b is None or ico.provenance.origin == "inserted":
                    continue
                if ico.provenance.is_fallback_reconstructed or ico.source_type == "fallback_region" or ico.provenance.pdf_xref == 0:
                    if ico.id in mod_ico_ids:
                        cover_with_sampled_bg(orig_b, pad=1.0)
                else:
                    page.add_redact_annot(to_pdf_rect(orig_b), fill=False, cross_out=False)
                    has_img_redacts = True

            if has_img_redacts:
                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_REMOVE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                    text=pymupdf.PDF_REDACT_TEXT_NONE,
                )

            # PASS 2: Isolated Vector & Vector-Icon Redactions (stroke-aware padding so stroked SVG icons vanish cleanly)
            has_vec_redacts = False
            for ico in modified_icons:
                if ico.source_type != "vector_cluster":
                    continue
                orig_b = ico.provenance.original_bbox
                if orig_b is None or ico.provenance.origin == "inserted":
                    continue
                if ico.provenance.is_fallback_reconstructed:
                    cover_with_sampled_bg(orig_b, pad=1.0)
                else:
                    pad = _vec_pad(ico, orig_b)
                    page.add_redact_annot(to_pdf_rect(orig_b, pad=pad), fill=False, cross_out=False)
                    has_vec_redacts = True

            for v in modified_vectors:
                orig_b = v.provenance.original_bbox
                if orig_b is None or v.provenance.origin == "inserted":
                    continue
                if v.provenance.is_fallback_reconstructed:
                    cover_with_sampled_bg(orig_b, pad=1.0)
                else:
                    pad = _vec_pad(v, orig_b)
                    page.add_redact_annot(to_pdf_rect(orig_b, pad=pad), fill=False, cross_out=False)
                    has_vec_redacts = True

            # Also clean absorbed underline segments underneath moved/edited/deleted underlined text objects
            for t in modified_texts:
                if t.provenance.origin == "inserted" or t.provenance.original_bbox is None:
                    continue
                u_runs = [r for r in (t.runs or []) if r.style.underline]
                if u_runs:
                    u_lines: Dict[float, List[Any]] = {}
                    for ur in u_runs:
                        by = round(ur.baseline_y if ur.baseline_y is not None else (ur.bbox.y + ur.style.font_size * 0.85), 1)
                        u_lines.setdefault(by, []).append(ur)
                    for by, grp_runs in u_lines.items():
                        ux0 = min(r.bbox.x for r in grp_runs) - 3.0
                        ux1 = max(r.bbox.x2 for r in grp_runs) + 3.0
                        uy1 = max(r.bbox.y2 for r in grp_runs) + 2.8
                        u_strip = BoundingBox(
                            x=ux0,
                            y=by - 0.5,
                            width=max(2.0, ux1 - ux0),
                            height=max(3.4, uy1 - (by - 0.5)),
                        )
                        page.add_redact_annot(to_pdf_rect(u_strip), fill=False, cross_out=False)
                        has_vec_redacts = True
                elif t.style.underline:
                    ob = t.provenance.original_bbox
                    u_strip = BoundingBox(x=ob.x - 3.0, y=max(ob.y, ob.y2 - 3.0), width=ob.width + 6.0, height=5.8)
                    page.add_redact_annot(to_pdf_rect(u_strip), fill=False, cross_out=False)
                    has_vec_redacts = True

            if has_vec_redacts:
                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_NONE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                    text=pymupdf.PDF_REDACT_TEXT_NONE,
                )

            # PASS 3: Isolated Text & Font-Icon Redactions (NEVER removes underlying images or vectors)
            has_txt_redacts = False
            txt_redact_vis_boxes: List[BoundingBox] = []
            for t in emit_texts.values():
                orig_b = t.provenance.original_bbox
                if orig_b is None or t.provenance.origin == "inserted":
                    continue
                is_ocr_source = bool(t.provenance.ocr_engine) or t.provenance.origin == "ocr"
                if is_ocr_source:
                    if t.id in mod_text_ids:
                        cover_with_sampled_bg(orig_b, pad=1.0)
                else:
                    txt_redact_vis_boxes.append(orig_b)
                    if t.runs:
                        for run in t.runs:
                            rb = run.bbox
                            r_pad = BoundingBox(x=rb.x - 0.3, y=rb.y - 0.15, width=rb.width + 0.6, height=rb.height + 0.3)
                            page.add_redact_annot(to_pdf_rect(r_pad), fill=False, cross_out=False)
                    else:
                        t_pad = BoundingBox(x=orig_b.x - 0.3, y=orig_b.y - 0.15, width=orig_b.width + 0.6, height=orig_b.height + 0.3)
                        page.add_redact_annot(to_pdf_rect(t_pad), fill=False, cross_out=False)
                    has_txt_redacts = True

            for ico in emit_icons.values():
                if ico.source_type != "font_icon":
                    continue
                orig_b = ico.provenance.original_bbox
                if orig_b is None or ico.provenance.origin == "inserted":
                    continue
                txt_redact_vis_boxes.append(orig_b)
                page.add_redact_annot(to_pdf_rect(orig_b, pad=0.6), fill=False, cross_out=False)
                has_txt_redacts = True

            # Include any suppressed native duplicate bboxes so duplicate layers in source PDF don't leak into export
            for db in suppressed_dups:
                txt_redact_vis_boxes.append(db)
                t_pad = BoundingBox(x=db.x - 0.3, y=db.y - 0.15, width=db.width + 0.6, height=db.height + 0.3)
                page.add_redact_annot(to_pdf_rect(t_pad), fill=False, cross_out=False)
                has_txt_redacts = True

            # Remove interactive AcroForm Widgets / FreeText annotations overlapping edited/deleted text so old values don't ghost underneath
            if txt_redact_vis_boxes:
                pdf_redact_rects = [to_pdf_rect(b, pad=1.0) for b in txt_redact_vis_boxes]
                for widget in list(page.widgets() or []):
                    wr = widget.rect
                    if any(wr.intersects(pr) and (wr & pr).get_area() >= 0.35 * min(wr.get_area(), pr.get_area()) for pr in pdf_redact_rects):
                        try:
                            page.delete_widget(widget)
                        except Exception:
                            pass
                for annot in list(page.annots() or []):
                    if annot.type[0] == pymupdf.PDF_ANNOT_FREE_TEXT:
                        ar = annot.rect
                        if any(ar.intersects(pr) and (ar & pr).get_area() >= 0.35 * min(ar.get_area(), pr.get_area()) for pr in pdf_redact_rects):
                            try:
                                page.delete_annot(annot)
                            except Exception:
                                pass
                for lnk in list(page.get_links() or []):
                    lr = lnk.get("from")
                    if lr is not None and any(lr.intersects(pr) and (lr & pr).get_area() >= 0.35 * min(lr.get_area(), pr.get_area()) for pr in pdf_redact_rects):
                        try:
                            page.delete_link(lnk)
                        except Exception:
                            pass

            if has_txt_redacts:
                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_NONE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                    text=pymupdf.PDF_REDACT_TEXT_REMOVE,
                )

            # PASS 4: Unified Z-Index Sorted Emission Pass (preserves exact layering & background/foreground order)
            emit_queue: List[Tuple[int, int, str, Any]] = []
            for v in emit_vectors.values():
                if not v.provenance.deleted:
                    emit_queue.append((int(v.z_index), 0, "vector", v))
            for im in emit_images.values():
                if not im.provenance.deleted:
                    emit_queue.append((int(im.z_index), 1, "image", im))
            for ico in emit_icons.values():
                if not ico.provenance.deleted:
                    emit_queue.append((int(ico.z_index), 2, "icon", ico))
            for t in emit_texts.values():
                if not t.provenance.deleted and t.text.strip():
                    emit_queue.append((int(t.z_index), 3, "text", t))

            emit_queue.sort(key=lambda item: (item[0], item[1]))
            align_map = {"left": 0, "center": 1, "right": 2, "justify": 3}
            img_insert_rot = (-page_rotation) % 360

            for _, _, kind, obj in emit_queue:
                if kind == "vector":
                    v = obj
                    overlay_flag = True
                    orig_w = v.provenance.original_bbox.width if v.provenance.original_bbox else v.bbox.width
                    orig_h = v.provenance.original_bbox.height if v.provenance.original_bbox else v.bbox.height
                    sx = v.bbox.width / max(0.5, orig_w)
                    sy = v.bbox.height / max(0.5, orig_h)

                    if v.subpaths and len(v.subpaths) > 1:
                        for sp in v.subpaths:
                            if not sp.svg_path:
                                continue
                            sh = page.new_shape()
                            if _draw_local_svg_path_on_shape(sh, sp.svg_path, v.bbox.x, v.bbox.y, sx, sy, pt_matrix=derot_mat):
                                sh.finish(
                                    color=_hex_to_rgb_float(sp.stroke_color or v.style.stroke_color),
                                    fill=_hex_to_rgb_float(sp.fill_color or v.style.fill_color),
                                    width=max(0.0, float(sp.stroke_width or v.style.stroke_width)),
                                    fill_opacity=sp.opacity,
                                    stroke_opacity=sp.opacity,
                                    dashes=sp.dashes or v.dashes,
                                    even_odd=sp.even_odd,
                                )
                                sh.commit(overlay=overlay_flag)
                        continue

                    fill_rgb = _hex_to_rgb_float(v.style.fill_color)
                    stroke_rgb = _hex_to_rgb_float(v.style.stroke_color)
                    shape = page.new_shape()
                    drew = False
                    if v.shape_type == "line" and len(v.points) >= 2:
                        shape.draw_line(
                            to_pdf_point(v.points[0][0], v.points[0][1]),
                            to_pdf_point(v.points[1][0], v.points[1][1]),
                        )
                        drew = True
                    elif v.shape_type == "circle":
                        shape.draw_oval(to_pdf_rect(v.bbox))
                        drew = True
                    elif v.svg_path and v.shape_type == "path":
                        drew = _draw_local_svg_path_on_shape(shape, v.svg_path, v.bbox.x, v.bbox.y, sx, sy, pt_matrix=derot_mat)
                    if not drew:
                        shape.draw_rect(to_pdf_rect(v.bbox))

                    shape.finish(
                        color=stroke_rgb,
                        fill=fill_rgb,
                        width=max(0.0, v.style.stroke_width),
                        fill_opacity=v.style.opacity,
                        stroke_opacity=v.style.opacity,
                        dashes=v.dashes,
                        even_odd=v.even_odd,
                    )
                    shape.commit(overlay=overlay_flag)

                elif kind == "image":
                    im = obj
                    img_bytes = _resolve_asset_bytes(im, doc_model)
                    if not img_bytes:
                        warnings.append(f"Image {im.id} missing binary payload during export.")
                        continue
                    img_bytes = _apply_crop_and_rotation_if_needed(img_bytes, im.crop_box, im.rotation)
                    page.insert_image(
                        to_pdf_rect(im.bbox),
                        stream=img_bytes,
                        rotate=img_insert_rot,
                        keep_proportion=False,
                        overlay=not im.is_page_background,
                    )

                elif kind == "icon":
                    ico = obj
                    orig_w = ico.provenance.original_bbox.width if ico.provenance.original_bbox else ico.bbox.width
                    orig_h = ico.provenance.original_bbox.height if ico.provenance.original_bbox else ico.bbox.height
                    sx = ico.bbox.width / max(0.5, orig_w)
                    sy = ico.bbox.height / max(0.5, orig_h)

                    if ico.subpaths:
                        for sp in ico.subpaths:
                            if not sp.svg_path:
                                continue
                            shape = page.new_shape()
                            if _draw_local_svg_path_on_shape(shape, sp.svg_path, ico.bbox.x, ico.bbox.y, sx, sy, pt_matrix=derot_mat):
                                fill_hex = ico.style.fill_color or sp.fill_color
                                stroke_hex = sp.stroke_color or ico.style.stroke_color
                                if not fill_hex and not stroke_hex:
                                    fill_hex = ico.style.color
                                shape.finish(
                                    color=_hex_to_rgb_float(stroke_hex),
                                    fill=_hex_to_rgb_float(fill_hex),
                                    width=max(0.0, float(sp.stroke_width or ico.style.stroke_width)),
                                    fill_opacity=sp.opacity,
                                    stroke_opacity=sp.opacity,
                                    even_odd=sp.even_odd,
                                )
                                shape.commit(overlay=True)
                    elif ico.svg_path:
                        shape = page.new_shape()
                        if _draw_local_svg_path_on_shape(shape, ico.svg_path, ico.bbox.x, ico.bbox.y, sx, sy, pt_matrix=derot_mat):
                            fill_hex = ico.style.fill_color
                            stroke_hex = ico.style.stroke_color
                            if not fill_hex and not stroke_hex:
                                fill_hex = ico.style.color
                            shape.finish(
                                color=_hex_to_rgb_float(stroke_hex),
                                fill=_hex_to_rgb_float(fill_hex),
                                width=max(0.0, float(ico.style.stroke_width)),
                                fill_opacity=ico.style.opacity,
                                stroke_opacity=ico.style.opacity,
                                even_odd=ico.even_odd,
                            )
                            shape.commit(overlay=True)
                    else:
                        img_bytes = _resolve_asset_bytes(ico, doc_model)
                        if img_bytes:
                            img_bytes = _apply_crop_and_rotation_if_needed(img_bytes, None, ico.rotation)
                            page.insert_image(
                                to_pdf_rect(ico.bbox),
                                stream=img_bytes,
                                rotate=img_insert_rot,
                                keep_proportion=False,
                                overlay=True,
                            )
                        else:
                            warnings.append(f"Icon {ico.id} missing SVG and image payload during export.")

                elif kind == "text":
                    t = obj
                    font_code = _map_to_pymupdf_base14(t.style)
                    color_rgb = _hex_to_rgb_float(t.style.color) or (0.0, 0.0, 0.0)
                    fsize = max(5.0, min(96.0, float(t.style.font_size or 10.0)))
                    align_val = align_map.get(t.style.align, 0)
                    lineheight = max(1.0, min(2.0, float(t.style.line_height or 1.25)))

                    # Preserve inline mixed-run styling (e.g., bold lead-in + underlined hyperlink + regular text) when unedited text is moved/re-composited
                    has_mixed_runs = (
                        page_rotation == 0
                        and len(t.runs) > 1
                        and t.provenance.original_bbox is not None
                        and t.text == (t.provenance.original_text or "")
                        and (
                            len({(r.style.font_weight, r.style.font_style, r.style.color.lower(), round(r.style.font_size, 1), bool(r.style.underline), r.style.link_uri or "") for r in t.runs}) > 1
                            or any(r.style.underline or r.style.link_uri for r in t.runs)
                        )
                    )
                    if has_mixed_runs:
                        dx = t.bbox.x - t.provenance.original_bbox.x
                        dy = t.bbox.y - t.provenance.original_bbox.y
                        grouped_link_rects: Dict[Tuple[float, str], Any] = {}
                        for run in t.runs:
                            if not run.text:
                                continue
                            rf = _map_to_pymupdf_base14(run.style)
                            rc_rgb = _hex_to_rgb_float(run.style.color) or color_rgb
                            rsize = max(5.0, min(96.0, float(run.style.font_size or fsize)))
                            base_y = (run.baseline_y if run.baseline_y is not None else (run.bbox.y + rsize * 0.88)) + dy
                            rx0 = run.bbox.x + dx
                            page.insert_text(
                                pymupdf.Point(rx0, base_y),
                                run.text,
                                fontname=rf,
                                fontsize=rsize,
                                color=rc_rgb,
                                overlay=True,
                            )
                            run_w = max(2.0, pymupdf.get_text_length(run.text, fontname=rf, fontsize=rsize))
                            if run.style.underline and run.text.strip():
                                lead_ws = run.text[:len(run.text) - len(run.text.lstrip(" "))]
                                lead_w = pymupdf.get_text_length(lead_ws, fontname=rf, fontsize=rsize) if lead_ws else 0.0
                                trim_w = max(1.0, pymupdf.get_text_length(run.text.strip(), fontname=rf, fontsize=rsize))
                                uy = base_y + max(0.9, rsize * 0.13)
                                ush = page.new_shape()
                                ush.draw_line(pymupdf.Point(rx0 + lead_w, uy), pymupdf.Point(rx0 + lead_w + trim_w, uy))
                                ush.finish(color=rc_rgb, width=max(0.45, rsize * 0.06), stroke_opacity=1.0)
                                ush.commit(overlay=True)
                            if run.style.link_uri and run.text.strip():
                                l_rect = pymupdf.Rect(rx0, run.bbox.y + dy, rx0 + run_w, run.bbox.y2 + dy + 1.0)
                                l_key = (round(base_y, 1), run.style.link_uri)
                                grouped_link_rects[l_key] = (grouped_link_rects[l_key] | l_rect) if l_key in grouped_link_rects else l_rect
                        for (_, l_uri), l_rect in grouped_link_rects.items():
                            try:
                                page.insert_link({"kind": pymupdf.LINK_URI, "from": l_rect, "uri": l_uri})
                            except Exception:
                                pass
                        continue

                    target_x2 = t.bbox.x2 + 6.0
                    is_single_line = "\n" not in t.text and "\n" not in (t.provenance.original_text or "")
                    if is_single_line:
                        measured_w = pymupdf.get_text_length(t.text, fontname=font_code, fontsize=fsize) + 8.0
                        if measured_w > (target_x2 - t.bbox.x):
                            max_x2 = page_model.width_pt - 8.0
                            if page_model.columns and 0 <= t.column_index < len(page_model.columns):
                                col_box = page_model.columns[t.column_index]
                                if col_box.x2 > t.bbox.x + 20.0:
                                    max_x2 = min(max_x2, col_box.x2 - 4.0)
                            # Respect any neighboring text object on the same horizontal row to the right
                            for other in page_model.texts:
                                if other.id == t.id or other.provenance.deleted:
                                    continue
                                y_ov = min(t.bbox.y2, other.bbox.y2) - max(t.bbox.y, other.bbox.y)
                                if y_ov >= min(t.bbox.height, other.bbox.height) * 0.45 and other.bbox.x > t.bbox.x + 8.0:
                                    max_x2 = min(max_x2, other.bbox.x - 4.0)
                            target_x2 = max(target_x2, min(max_x2, t.bbox.x + measured_w))

                    vis_rect = BoundingBox(
                        x=t.bbox.x,
                        y=t.bbox.y - 1.0,
                        width=max(4.0, target_x2 - t.bbox.x),
                        height=max(8.0, (t.bbox.y2 + max(4.0, fsize * 0.55)) - (t.bbox.y - 1.0)),
                    )
                    rc = page.insert_textbox(
                        to_pdf_rect(vis_rect),
                        t.text,
                        fontname=font_code,
                        fontsize=fsize,
                        color=color_rgb,
                        align=align_val,
                        lineheight=lineheight,
                        rotate=img_insert_rot,
                        overlay=True,
                    )
                    if rc < 0:
                        expanded_vis = BoundingBox(
                            x=vis_rect.x,
                            y=vis_rect.y,
                            width=vis_rect.width + 18.0,
                            height=min(page_model.height_pt - vis_rect.y, vis_rect.height + fsize * 3.5),
                        )
                        rc2 = page.insert_textbox(
                            to_pdf_rect(expanded_vis),
                            t.text,
                            fontname=font_code,
                            fontsize=fsize,
                            color=color_rgb,
                            align=align_val,
                            lineheight=lineheight,
                            rotate=img_insert_rot,
                            overlay=True,
                        )
                        if rc2 < 0:
                            warnings.append(f"Text object {t.id} exceeded bounding box during PDF export.")

                    # Replicate underline and clickable URI link for modified/edited single-style text blocks
                    if page_rotation == 0 and t.text.strip():
                        has_u = bool(t.style.underline)
                        target_uri = t.style.link_uri or next((r.style.link_uri for r in (t.runs or []) if r.style.link_uri), None)
                        if has_u:
                            for l_idx_u, line_txt in enumerate(t.text.splitlines()):
                                if not line_txt.strip():
                                    continue
                                lw = pymupdf.get_text_length(line_txt, fontname=font_code, fontsize=fsize)
                                u_y = t.bbox.y + (l_idx_u * fsize * lineheight) + fsize * 0.96
                                ush = page.new_shape()
                                ush.draw_line(pymupdf.Point(t.bbox.x, u_y), pymupdf.Point(t.bbox.x + lw, u_y))
                                ush.finish(color=color_rgb, width=max(0.45, fsize * 0.06), stroke_opacity=1.0)
                                ush.commit(overlay=True)
                        if target_uri:
                            try:
                                page.insert_link({
                                    "kind": pymupdf.LINK_URI,
                                    "from": to_pdf_rect(vis_rect),
                                    "uri": target_uri,
                                })
                            except Exception:
                                pass

        out_bytes = doc.tobytes(garbage=3, deflate=True)
        return out_bytes, warnings
    finally:
        doc.close()


def _reconstruct_permissive(original_pdf_bytes: bytes, doc_model: DocumentModel) -> Tuple[bytes, List[str]]:
    """Permissive-license reconstruction using pypdf (BSD) + reportlab (BSD)."""
    from pypdf import PdfReader, PdfWriter
    from reportlab.lib.colors import HexColor
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    warnings: List[str] = []
    reader = PdfReader(io.BytesIO(original_pdf_bytes))
    writer = PdfWriter()

    for page_idx, orig_page in enumerate(reader.pages):
        if page_idx >= len(doc_model.pages):
            writer.add_page(orig_page)
            continue

        pm = doc_model.pages[page_idx]
        modified_texts = [t for t in pm.texts if _text_is_modified(t)]
        modified_images = [im for im in pm.images if not im.is_page_background and (_is_obj_modified(im) or im.crop_box is not None)]
        modified_icons = [ico for ico in (pm.icons or []) if _is_obj_modified(ico)]
        modified_vectors = [v for v in pm.vectors if _is_obj_modified(v)]
        if not modified_texts and not modified_images and not modified_icons and not modified_vectors:
            writer.add_page(orig_page)
            continue

        packet = io.BytesIO()
        c = rl_canvas.Canvas(packet, pagesize=(pm.width_pt, pm.height_pt))

        def rl_erase(ob: Optional[BoundingBox], pad: float = 1.0) -> None:
            if ob is None:
                return
            rl_y = pm.height_pt - ob.y2 - pad
            c.setFillColor(HexColor("#FFFFFF"))
            c.rect(ob.x - pad, rl_y, ob.width + 2 * pad, ob.height + 2 * pad, stroke=0, fill=1)

        for v in modified_vectors:
            if v.provenance.origin != "inserted":
                rl_erase(v.provenance.original_bbox)
            if not v.provenance.deleted:
                if v.style.fill_color:
                    c.setFillColor(HexColor(v.style.fill_color))
                if v.style.stroke_color:
                    c.setStrokeColor(HexColor(v.style.stroke_color))
                    c.setLineWidth(max(0.5, float(v.style.stroke_width or 1.0)))
                if v.shape_type == "line" and len(v.points) >= 2:
                    c.line(v.points[0][0], pm.height_pt - v.points[0][1], v.points[1][0], pm.height_pt - v.points[1][1])
                elif v.shape_type == "circle":
                    c.ellipse(v.bbox.x, pm.height_pt - v.bbox.y2, v.bbox.x2, pm.height_pt - v.bbox.y, stroke=1 if v.style.stroke_color else 0, fill=1 if v.style.fill_color else 0)
                else:
                    c.rect(v.bbox.x, pm.height_pt - v.bbox.y2, v.bbox.width, v.bbox.height, stroke=1 if v.style.stroke_color else 0, fill=1 if v.style.fill_color else 0)

        for im in modified_images:
            if im.provenance.origin != "inserted":
                rl_erase(im.provenance.original_bbox)
            if not im.provenance.deleted:
                img_bytes = _resolve_asset_bytes(im, doc_model)
                if img_bytes:
                    img_bytes = _apply_crop_and_rotation_if_needed(img_bytes, im.crop_box, im.rotation)
                    rl_y = pm.height_pt - im.bbox.y2
                    c.drawImage(ImageReader(io.BytesIO(img_bytes)), im.bbox.x, rl_y, im.bbox.width, im.bbox.height, mask="auto")

        for ico in modified_icons:
            if ico.provenance.origin != "inserted":
                rl_erase(ico.provenance.original_bbox)
            if not ico.provenance.deleted:
                img_bytes = _resolve_asset_bytes(ico, doc_model)
                if img_bytes:
                    rl_y = pm.height_pt - ico.bbox.y2
                    c.drawImage(ImageReader(io.BytesIO(img_bytes)), ico.bbox.x, rl_y, ico.bbox.width, ico.bbox.height, mask="auto")
                else:
                    col = ico.style.stroke_color or ico.style.fill_color or ico.style.color or "#000000"
                    c.setFillColor(HexColor(col))
                    c.circle(ico.bbox.x + ico.bbox.width / 2.0, pm.height_pt - (ico.bbox.y + ico.bbox.height / 2.0), min(ico.bbox.width, ico.bbox.height) / 2.0, stroke=0, fill=1)

        for t in modified_texts:
            if t.provenance.original_bbox is not None and t.provenance.origin != "inserted":
                rl_erase(t.provenance.original_bbox)
            if not t.provenance.deleted and t.text.strip():
                c.setFillColor(HexColor(t.style.color or "#000000"))
                fsize = max(5.0, float(t.style.font_size or 10.0))
                rl_font = "Helvetica-Bold" if t.style.font_weight == "bold" else "Helvetica"
                c.setFont(rl_font, fsize)
                cur_y = pm.height_pt - t.bbox.y - fsize
                for line in t.text.splitlines():
                    c.drawString(t.bbox.x, cur_y, line)
                    cur_y -= fsize * (t.style.line_height or 1.25)

        c.save()
        packet.seek(0)
        overlay_reader = PdfReader(packet)
        writer.add_page(orig_page)
        writer.pages[-1].merge_page(overlay_reader.pages[0])

    out_buf = io.BytesIO()
    writer.write(out_buf)
    return out_buf.getvalue(), warnings
