"""
Phase 6: Spatial Layout Reconstruction Engine.

Reconstructs document structure purely from spatial geometry, font hierarchy,
vector separators/panels, and OCR provenance — without assuming a single-column
layout, fixed template, or regex resume section rules.
"""

from __future__ import annotations

import math
import re
import statistics
from typing import Dict, List, Optional, Tuple

from backend.models.document_model import (
    BoundingBox,
    GroupObject,
    IconObject,
    ImageObject,
    ObjectRelationship,
    PageModel,
    Provenance,
    StyleModel,
    TableCell,
    TableObject,
    TextObject,
    VectorObject,
)

BULLET_PREFIX_RE = re.compile(r"^\s*(?:[•·▪▫◦●○■□‣⁃\-–—*]|\d{1,2}[.)])\s+")


def _merge_boxes(boxes: List[BoundingBox]) -> BoundingBox:
    x1 = min(b.x for b in boxes)
    y1 = min(b.y for b in boxes)
    x2 = max(b.x2 for b in boxes)
    y2 = max(b.y2 for b in boxes)
    return BoundingBox(x=x1, y=y1, width=max(1.0, x2 - x1), height=max(1.0, y2 - y1))


def detect_columns(
    lines: List[TextObject],
    vectors: List[VectorObject],
    page_width: float,
    page_height: float,
) -> List[BoundingBox]:
    """
    Detect vertical columns using:
      1. Colored sidebar/panel vectors.
      2. Vertical divider lines.
      3. X-projection whitespace valleys across non-banner text lines.
    Returns bounding boxes for column zones in reading order.
    """
    if not lines:
        return [BoundingBox(x=0, y=0, width=page_width, height=page_height)]

    # 1. Check for prominent colored sidebar panel (tall rectangle < 55% page width)
    sidebar_panels = [
        v for v in vectors
        if v.shape_type == "rect"
        and v.style.fill_color
        and v.style.fill_color.lower() not in ("#ffffff", "#fefefe", "#fafafa")
        and v.bbox.height >= page_height * 0.35
        and 0.14 * page_width <= v.bbox.width <= 0.52 * page_width
    ]
    if sidebar_panels:
        panel = max(sidebar_panels, key=lambda v: v.bbox.area)
        if panel.bbox.x < page_width * 0.25:
            split_x = panel.bbox.x2
            return [
                BoundingBox(x=0, y=0, width=split_x, height=page_height),
                BoundingBox(x=split_x, y=0, width=max(1.0, page_width - split_x), height=page_height),
            ]
        if panel.bbox.x > page_width * 0.45:
            split_x = panel.bbox.x
            return [
                BoundingBox(x=0, y=0, width=split_x, height=page_height),
                BoundingBox(x=split_x, y=0, width=max(1.0, page_width - split_x), height=page_height),
            ]

    # 2. Check for vertical divider lines spanning >= 28% of page height
    v_dividers = [
        v for v in vectors
        if v.bbox.width <= 4.0
        and v.bbox.height >= page_height * 0.28
        and 0.18 * page_width <= v.bbox.x <= 0.82 * page_width
    ]
    if v_dividers:
        xs = sorted(v.bbox.x + v.bbox.width / 2.0 for v in v_dividers)
        # Deduplicate close dividers
        splits: List[float] = []
        for x in xs:
            if not splits or abs(x - splits[-1]) > 35.0:
                splits.append(x)
        if splits:
            zones: List[BoundingBox] = []
            prev = 0.0
            for sx in splits:
                zones.append(BoundingBox(x=prev, y=0, width=max(1.0, sx - prev), height=page_height))
                prev = sx
            zones.append(BoundingBox(x=prev, y=0, width=max(1.0, page_width - prev), height=page_height))
            return zones

    # 3. X-projection whitespace valley detection on lines narrower than 56% of page width
    narrow_lines = [ln for ln in lines if ln.bbox.width <= page_width * 0.56 and len(ln.text.strip()) >= 2]
    if len(narrow_lines) < 6:
        return [BoundingBox(x=0, y=0, width=page_width, height=page_height)]

    bins = int(max(100, round(page_width)))
    proj = [0] * bins
    for ln in narrow_lines:
        x_start = max(0, int(ln.bbox.x))
        x_end = min(bins - 1, int(ln.bbox.x2))
        for xi in range(x_start, x_end + 1):
            proj[xi] += 1

    # Find widest internal zero-coverage gutter between 20% and 80% of page width
    min_search = int(page_width * 0.20)
    max_search = int(page_width * 0.80)
    best_gutter: Optional[Tuple[int, int]] = None
    cur_start: Optional[int] = None
    for xi in range(min_search, max_search):
        if proj[xi] == 0:
            if cur_start is None:
                cur_start = xi
        else:
            if cur_start is not None:
                if best_gutter is None or (xi - cur_start) > (best_gutter[1] - best_gutter[0]):
                    best_gutter = (cur_start, xi)
                cur_start = None
    if cur_start is not None:
        if best_gutter is None or (max_search - cur_start) > (best_gutter[1] - best_gutter[0]):
            best_gutter = (cur_start, max_search)

    if best_gutter and (best_gutter[1] - best_gutter[0]) >= 14:
        gutter_mid = (best_gutter[0] + best_gutter[1]) / 2.0
        left_count = sum(1 for ln in narrow_lines if (ln.bbox.x + ln.bbox.width / 2.0) < gutter_mid)
        right_count = sum(1 for ln in narrow_lines if (ln.bbox.x + ln.bbox.width / 2.0) >= gutter_mid)
        if left_count >= 3 and right_count >= 3:
            return [
                BoundingBox(x=0, y=0, width=gutter_mid, height=page_height),
                BoundingBox(x=gutter_mid, y=0, width=max(1.0, page_width - gutter_mid), height=page_height),
            ]

    return [BoundingBox(x=0, y=0, width=page_width, height=page_height)]


def detect_tables(
    lines: List[TextObject],
    vectors: List[VectorObject],
    page_index: int,
) -> Tuple[List[TableObject], set[str]]:
    """
    Recover vector-grid tables when horizontal & vertical rules form a clear grid.
    Returns (tables, consumed_line_ids).
    """
    h_lines = [v for v in vectors if v.bbox.height <= 3.0 and v.bbox.width >= 40.0]
    v_lines = [v for v in vectors if v.bbox.width <= 3.0 and v.bbox.height >= 25.0]
    if len(h_lines) < 3 or len(v_lines) < 3:
        return [], set()

    # Cluster x and y grid coordinates
    def cluster_coords(vals: List[float], tol: float = 4.0) -> List[float]:
        out: List[float] = []
        for val in sorted(vals):
            if not out or abs(val - out[-1]) > tol:
                out.append(val)
        return out

    xs = cluster_coords([v.bbox.x for v in v_lines])
    ys = cluster_coords([h.bbox.y for h in h_lines])
    if len(xs) < 3 or len(ys) < 3:
        return [], set()

    table_bbox = BoundingBox(
        x=xs[0],
        y=ys[0],
        width=max(1.0, xs[-1] - xs[0]),
        height=max(1.0, ys[-1] - ys[0]),
    )
    # Require that at least 4 lines reside inside this grid
    inside_lines = [
        ln for ln in lines
        if ln.bbox.x >= table_bbox.x - 4
        and ln.bbox.x2 <= table_bbox.x2 + 4
        and ln.bbox.y >= table_bbox.y - 4
        and ln.bbox.y2 <= table_bbox.y2 + 4
    ]
    if len(inside_lines) < 4:
        return [], set()

    cells: List[TableCell] = []
    consumed: set[str] = set()
    for r in range(len(ys) - 1):
        for c in range(len(xs) - 1):
            cell_box = BoundingBox(
                x=xs[c],
                y=ys[r],
                width=max(1.0, xs[c + 1] - xs[c]),
                height=max(1.0, ys[r + 1] - ys[r]),
            )
            cell_lines = [
                ln for ln in inside_lines
                if cell_box.x - 2 <= (ln.bbox.x + ln.bbox.width / 2.0) <= cell_box.x2 + 2
                and cell_box.y - 2 <= (ln.bbox.y + ln.bbox.height / 2.0) <= cell_box.y2 + 2
            ]
            cell_lines.sort(key=lambda l: (l.bbox.y, l.bbox.x))
            for ln in cell_lines:
                consumed.add(ln.id)
                ln.role = "table_text"
            cells.append(TableCell(
                id=f"p{page_index}_tbl1_r{r}_c{c}",
                row=r,
                col=c,
                bbox=cell_box,
                text="\n".join(l.text.strip() for l in cell_lines),
                text_object_ids=[l.id for l in cell_lines],
            ))

    table_obj = TableObject(
        id=f"p{page_index}_tbl_1",
        bbox=table_bbox,
        rows=len(ys) - 1,
        cols=len(xs) - 1,
        cells=cells,
        provenance=Provenance(origin="reconstructed", confidence=0.95, source_engine="spatial_grid"),
    )
    return [table_obj], consumed


def _assign_column_index(line: TextObject, columns: List[BoundingBox], page_width: float) -> int:
    if len(columns) <= 1:
        return 0
    # Full-width header/banner lines stay in zone -1 (printed before column split)
    if line.bbox.width > page_width * 0.58:
        return -1
    cx = line.bbox.x + line.bbox.width / 2.0
    for idx, col in enumerate(columns):
        if col.x <= cx <= col.x2:
            return idx
    return 0


def _is_bullet_marker_adjacent(
    line: TextObject,
    bullet_markers: List[BoundingBox],
) -> bool:
    """Detect whether a vector dot/square or icon glyph acts as the list bullet for `line`."""
    if BULLET_PREFIX_RE.match(line.text):
        return True
    lcy = (line.bbox.y + line.bbox.y2) / 2.0
    tol_y = max(4.5, line.bbox.height * 0.55)
    for mb in bullet_markers:
        mcy = (mb.y + mb.y2) / 2.0
        gap_x = line.bbox.x - mb.x2
        if -2.0 <= gap_x <= 26.0 and abs(mcy - lcy) <= tol_y:
            return True
    return False


def _can_merge_lines(prev: TextObject, cur: TextObject, cur_is_bullet_start: bool = False) -> bool:
    """Decide whether two consecutive lines in the same column belong to one editable paragraph/bullet."""
    # Never merge rotated text or differing OCR/native origin across gaps
    if abs(prev.rotation - cur.rotation) > 1.0:
        return False
    # Never merge lines on nearly the same baseline (e.g., left title + right-aligned date)
    if abs(prev.bbox.y - cur.bbox.y) < max(3.0, prev.style.font_size * 0.45):
        return False
    # If next line starts with an explicit bullet symbol or vector/icon bullet marker, keep separate bullet object
    if cur_is_bullet_start or BULLET_PREFIX_RE.match(cur.text):
        return False
    # Style compatibility check
    if abs(prev.style.font_size - cur.style.font_size) > 1.0:
        return False
    if prev.style.font_weight != cur.style.font_weight:
        return False
    if prev.style.color.lower() != cur.style.color.lower():
        return False
    prev_links = tuple(r.style.link_uri for r in (prev.runs or []) if r.style.link_uri)
    cur_links = tuple(r.style.link_uri for r in (cur.runs or []) if r.style.link_uri)
    if (prev_links or cur_links) and prev_links != cur_links:
        return False

    # Vertical gap check
    v_gap = cur.bbox.y - prev.bbox.y2
    max_gap = max(3.0, prev.style.font_size * 0.72)
    if v_gap < -2.0 or v_gap > max_gap:
        return False

    # Horizontal alignment check (allow wrapped bullet continuation slightly indented)
    x_diff = abs(cur.bbox.x - prev.bbox.x)
    prev_is_bullet = bool(BULLET_PREFIX_RE.match(prev.text)) or prev.role == "bullet"
    if prev_is_bullet and 0 <= (cur.bbox.x - prev.bbox.x) <= 24.0:
        return True
    if x_diff > 18.0:
        return False

    # Avoid merging very short standalone label/heading with next paragraph
    if prev.bbox.width < 95.0 and len(prev.text.strip()) < 26 and not prev_is_bullet:
        return False

    return True


def _infer_text_role(obj: TextObject, body_font_size: float) -> str:
    txt = obj.text.strip()
    if BULLET_PREFIX_RE.match(txt):
        return "bullet"
    if obj.style.font_size >= body_font_size + 1.4 or (
        obj.style.font_weight == "bold" and len(txt) <= 64 and "\n" not in txt
    ):
        return "heading"
    if len(txt) <= 30 and ":" in txt and "\n" not in txt:
        return "label"
    return "paragraph"


def _infer_visual_relationships(
    page_index: int,
    texts: List[TextObject],
    images: List[ImageObject],
    icons: List[IconObject],
    vectors: List[VectorObject],
) -> List[ObjectRelationship]:
    """Associate icons->text, logos->company/headings, photos->header, and dividers->headings."""
    rels: List[ObjectRelationship] = []
    rel_seq = 0

    # 1. Icon -> Text spatial pairing
    for ico in icons:
        ico_cy = ico.bbox.y + ico.bbox.height / 2.0
        best_txt = None
        best_dist = 1e9
        for t in texts:
            t_first_line_cy = t.bbox.y + min(t.bbox.height, max(8.0, t.style.font_size * 1.2)) / 2.0
            dy = abs(ico_cy - t_first_line_cy)
            dx = t.bbox.x - ico.bbox.x2
            if dy <= max(10.0, t.style.font_size * 0.9) and -6.0 <= dx <= 28.0:
                if dx + dy < best_dist:
                    best_dist = dx + dy
                    best_txt = t
        if best_txt is not None:
            rel_seq += 1
            ico.paired_text_id = best_txt.id
            rels.append(ObjectRelationship(
                id=f"p{page_index}_rel_{rel_seq}",
                rel_type="icon_to_text",
                source_id=ico.id,
                target_id=best_txt.id,
                confidence=0.92,
            ))

    # 2. Logos -> Company / Institution text & Profile photo -> Header text
    for im in images:
        if im.is_page_background:
            continue
        if im.semantic_role in ("company_logo", "institution_logo"):
            im_cy = im.bbox.y + im.bbox.height / 2.0
            best_t = None
            best_d = 1e9
            for t in texts:
                t_cy = t.bbox.y + t.bbox.height / 2.0
                d = math.hypot(max(0.0, t.bbox.x - im.bbox.x2), t_cy - im_cy)
                if d <= 65.0 and d < best_d:
                    best_d = d
                    best_t = t
            if best_t:
                rel_seq += 1
                rels.append(ObjectRelationship(
                    id=f"p{page_index}_rel_{rel_seq}",
                    rel_type="logo_to_company",
                    source_id=im.id,
                    target_id=best_t.id,
                    confidence=0.85,
                ))
        elif im.is_profile_photo:
            headings = [t for t in texts if t.role == "heading"]
            if headings:
                rel_seq += 1
                rels.append(ObjectRelationship(
                    id=f"p{page_index}_rel_{rel_seq}",
                    rel_type="photo_to_header",
                    source_id=im.id,
                    target_id=headings[0].id,
                    confidence=0.90,
                ))

    # 3. Horizontal Divider -> Section Heading
    for v in vectors:
        if v.semantic_role != "divider" or v.bbox.width < 40.0 or v.bbox.height > 4.0:
            continue
        for t in texts:
            if t.role != "heading":
                continue
            dy = v.bbox.y - t.bbox.y2
            if -2.0 <= dy <= 14.0 and abs(v.bbox.x - t.bbox.x) <= 45.0:
                rel_seq += 1
                rels.append(ObjectRelationship(
                    id=f"p{page_index}_rel_{rel_seq}",
                    rel_type="divider_to_section",
                    source_id=v.id,
                    target_id=t.id,
                    confidence=0.90,
                ))
                break

    return rels


def reconstruct_page_layout(
    page_index: int,
    width_pt: float,
    height_pt: float,
    rotation: int,
    classification,
    native_lines: List[TextObject],
    ocr_lines: List[TextObject],
    images: List[ImageObject],
    vectors: List[VectorObject],
    icons: Optional[List[IconObject]] = None,
    crop_box: Optional[BoundingBox] = None,
    media_box: Optional[BoundingBox] = None,
    scanned_background_uri: Optional[str] = None,
    suppressed_duplicate_bboxes: Optional[List[BoundingBox]] = None,
    warnings: Optional[List[str]] = None,
) -> PageModel:
    """
    Combine native objects + selective OCR objects + spatial layout analysis
    into a unified PageModel with preserved visual geometry and reading order.
    """
    all_lines = list(native_lines) + list(ocr_lines)
    columns = detect_columns(all_lines, vectors, width_pt, height_pt)
    tables, table_consumed_ids = detect_tables(all_lines, vectors, page_index)

    # Estimate median body font size for semantic role hints (not rewriting!)
    sizes = [ln.style.font_size for ln in all_lines if ln.style.font_size > 0]
    body_font_size = statistics.median(sizes) if sizes else 10.0

    # Partition non-table lines into reading zones: banner (-1) then column 0, 1, ...
    zone_buckets: Dict[int, List[TextObject]] = {-1: []}
    for ci in range(len(columns)):
        zone_buckets[ci] = []

    table_lines: List[TextObject] = []
    for ln in all_lines:
        if ln.id in table_consumed_ids:
            table_lines.append(ln)
            continue
        col_idx = _assign_column_index(ln, columns, width_pt)
        ln.column_index = max(0, col_idx)
        zone_buckets.setdefault(col_idx, []).append(ln)

    merged_texts: List[TextObject] = []
    groups: List[GroupObject] = []
    reading_counter = 0

    # Collect candidate bullet marker boxes (small vector dots/squares & small font/vector icons)
    bullet_markers: List[BoundingBox] = [
        v.bbox for v in vectors
        if v.semantic_role != "divider" and max(v.bbox.width, v.bbox.height) <= 10.5 and min(v.bbox.width, v.bbox.height) >= 1.5
    ] + [
        ic.bbox for ic in (icons or [])
        if ic.source_type in ("font_icon", "vector_cluster") and max(ic.bbox.width, ic.bbox.height) <= 11.0
    ]

    def _line_baseline(ln_obj: TextObject) -> float:
        for r in (ln_obj.runs or []):
            if r.baseline_y is not None:
                return float(r.baseline_y)
        return float(ln_obj.bbox.y + ln_obj.style.font_size * 0.90)

    for z_idx in sorted(zone_buckets.keys()):
        z_lines = zone_buckets[z_idx]
        if not z_lines:
            continue
        z_lines.sort(key=lambda l: (round(l.bbox.y, 1), l.bbox.x))

        grouped_in_zone: List[TextObject] = []
        zone_baselines: List[List[float]] = []
        for ln in z_lines:
            cur_is_bullet = _is_bullet_marker_adjacent(ln, bullet_markers)
            if grouped_in_zone and _can_merge_lines(grouped_in_zone[-1], ln, cur_is_bullet_start=cur_is_bullet):
                prev = grouped_in_zone[-1]
                prev.text = f"{prev.text.rstrip()}\n{ln.text.lstrip()}"
                prev.bbox = _merge_boxes([prev.bbox, ln.bbox])
                prev.runs.extend(ln.runs)
                if prev.provenance.original_bbox:
                    prev.provenance.original_bbox = _merge_boxes([prev.provenance.original_bbox, ln.bbox])
                prev.provenance.original_text = prev.text
                if ln.provenance.low_confidence:
                    prev.provenance.low_confidence = True
                prev.provenance.confidence = min(prev.provenance.confidence, ln.provenance.confidence)
                zone_baselines[-1].append(_line_baseline(ln))
            else:
                copy_obj = ln.model_copy(deep=True)
                if cur_is_bullet:
                    copy_obj.role = "bullet"
                grouped_in_zone.append(copy_obj)
                zone_baselines.append([_line_baseline(ln)])

        child_ids: List[str] = []
        for obj, b_list in zip(grouped_in_zone, zone_baselines):
            reading_counter += 1
            obj.reading_order = reading_counter
            if obj.role != "bullet":
                obj.role = _infer_text_role(obj, body_font_size)
            # Compute true PDF baseline-to-baseline line height when multiline
            if len(b_list) > 1 and obj.style.font_size > 0:
                deltas = [b_list[k] - b_list[k - 1] for k in range(1, len(b_list)) if b_list[k] > b_list[k - 1]]
                if deltas:
                    est_lh = statistics.median(deltas) / obj.style.font_size
                    obj.style.line_height = round(max(1.0, min(2.2, est_lh)), 3)
            grp_id = f"p{page_index}_grp_{'hdr' if z_idx == -1 else f'col{z_idx}'}"
            obj.group_id = grp_id
            child_ids.append(obj.id)
            merged_texts.append(obj)

        groups.append(GroupObject(
            id=f"p{page_index}_grp_{'hdr' if z_idx == -1 else f'col{z_idx}'}",
            group_type="header" if z_idx == -1 else "column",
            label="Full-Width Header Zone" if z_idx == -1 else f"Column {z_idx + 1}",
            bbox=_merge_boxes([o.bbox for o in grouped_in_zone]),
            column_index=max(0, z_idx),
            reading_order=z_idx + 1,
            child_ids=child_ids,
        ))

    # Include table text objects so they are also individually editable
    for tl in table_lines:
        reading_counter += 1
        tl.reading_order = reading_counter
        merged_texts.append(tl)

    # Final spatial + textual deduplication guard across native & OCR objects
    suppressed_boxes: List[BoundingBox] = list(suppressed_duplicate_bboxes or [])
    if len(merged_texts) > 1:
        from backend.models.document_model import texts_are_spatial_duplicates
        # Sort so native lines take priority over OCR lines
        prioritized = sorted(
            enumerate(merged_texts),
            key=lambda pair: (1 if pair[1].provenance.origin == "ocr" else 0, pair[0]),
        )
        kept_pairs: List[Tuple[int, TextObject]] = []
        removed_ids = set()
        for orig_idx, cand in prioritized:
            is_dup = any(texts_are_spatial_duplicates(cand.bbox, cand.text, kept.bbox, kept.text) for _, kept in kept_pairs)
            if is_dup:
                removed_ids.add(cand.id)
                if cand.provenance.origin == "native":
                    suppressed_boxes.append(cand.bbox.model_copy(deep=True))
            else:
                kept_pairs.append((orig_idx, cand))
        if removed_ids:
            merged_texts = [obj for _, obj in sorted(kept_pairs, key=lambda pair: pair[0])]
            for grp in groups:
                grp.child_ids = [cid for cid in grp.child_ids if cid not in removed_ids]

    icon_list = list(icons or [])
    relationships = _infer_visual_relationships(page_index, merged_texts, images, icon_list, vectors)

    classification.ocr_regions_count = len(ocr_lines)
    classification.icon_count = len(icon_list)

    return PageModel(
        page_index=page_index,
        width_pt=width_pt,
        height_pt=height_pt,
        rotation=rotation,
        crop_box=crop_box,
        media_box=media_box,
        scanned_background_uri=scanned_background_uri,
        classification=classification,
        columns=columns,
        texts=merged_texts,
        images=images,
        icons=icon_list,
        vectors=vectors,
        tables=tables,
        groups=groups,
        relationships=relationships,
        suppressed_duplicate_bboxes=suppressed_boxes,
        warnings=list(warnings or []),
    )
