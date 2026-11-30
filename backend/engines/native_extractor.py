"""
Phase 3, 4 & 5: Complete Native PDF Visual & Text Extraction Engine.

Extracts full native PDF content without flattening:
  - Text runs/lines (bbox, baseline, font name, size, weight, italic, color, direction)
  - Embedded images with soft-mask/alpha merging, affine transform, color space,
    and content-hash asset deduplication (Asset vs. Occurrence separation)
  - Vector drawings with full Bezier/line/rect/quad SVG path serialization,
    dashes, opacity, clipping bounds, and z-order
  - Font-based icons & PUA glyphs recovered as crisp vector SVG paths via MuPDF
  - Vector icon clustering (grouping multi-path small drawings into single IconObjects)
Includes a permissive-license fallback (pdfplumber + pypdfium2) when
BIOTAILR_PDF_ENGINE=permissive.
"""

from __future__ import annotations

import base64
import hashlib
import io
import math
import re
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

from backend.models.document_model import (
    BoundingBox,
    IconObject,
    ImageObject,
    Provenance,
    StyleModel,
    TextObject,
    TextRun,
    VectorObject,
    VectorSubpath,
    VisualAsset,
)

ICON_FONT_NAME_RE = re.compile(
    r"(?:fontawesome|fa[-_ ]?(?:solid|regular|brands|light)|material[-_ ]?icons|"
    r"ionicons|feather|lucide|bootstrap[-_ ]?icons|wingdings|webdings|zapfdingbats|"
    r"icomoon|remixicon|tabler[-_ ]?icons|octicons|devicons|academicons|marvosym|"
    r"typicons|segoe\s*mdl2|fluent\s*system\s*icons)",
    re.IGNORECASE,
)

SVG_TOKEN_RE = re.compile(r"[MmLlHhVvCcSsQqTtZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?")
SVG_MATRIX_RE = re.compile(r"matrix\(\s*([^)]+)\)")


def int_rgb_to_hex(color_val: Any) -> str:
    if color_val is None:
        return "#000000"
    if isinstance(color_val, int):
        r = (color_val >> 16) & 0xFF
        g = (color_val >> 8) & 0xFF
        b = color_val & 0xFF
        return f"#{r:02x}{g:02x}{b:02x}"
    if isinstance(color_val, (list, tuple)):
        if len(color_val) == 3:
            r, g, b = [
                max(0, min(255, int(round(c * 255 if c <= 1.0 and any(isinstance(x, float) for x in color_val) else c))))
                for c in color_val
            ]
            return f"#{r:02x}{g:02x}{b:02x}"
        if len(color_val) == 1:
            g = max(0, min(255, int(round(color_val[0] * 255))))
            return f"#{g:02x}{g:02x}{g:02x}"
    return "#000000"


def _is_pua_or_icon_char(ch: str) -> bool:
    code = ord(ch)
    if ch == "\ufffd":
        return True
    if 0xE000 <= code <= 0xF8FF:
        return True
    if 0xF0000 <= code <= 0x10FFFF:
        return True
    if 0x2600 <= code <= 0x27BF:
        return True
    return False


def is_icon_span(text: str, font_name: str) -> bool:
    stripped = (text or "").strip()
    if not stripped:
        return False
    if ICON_FONT_NAME_RE.search(font_name or ""):
        return True
    non_ws = [c for c in stripped if not c.isspace()]
    if non_ws and len(non_ws) <= 3 and all(_is_pua_or_icon_char(c) for c in non_ws):
        return True
    return False


def map_pdf_font_to_web(pdf_font_name: str, flags: int = 0) -> Tuple[str, str, str, bool]:
    """
    Map PDF embedded/subset font name (e.g. 'ABCDEE+Calibri-Bold') to a safe
    CSS/PDF font family, weight, style, and substitution flag.
    """
    raw = (pdf_font_name or "").strip()
    clean = raw.split("+", 1)[-1] if "+" in raw else raw
    lower = clean.lower()

    is_bold = bool(flags & (1 << 4)) or any(
        k in lower
        for k in (
            "bold", "black", "heavy", "semibold", "demi", "medi",
            "-bd", "_bd", "bdmt", "cmbx", "sfbx", "ecbx", "tcbx",
            "extrab", "ultrab", "xbold", "600", "700", "800", "900", "w6", "w7", "w8",
        )
    )
    is_italic = bool(flags & (1 << 1)) or any(k in lower for k in ("italic", "oblique", "slant", "cmti", "cmsl"))
    is_mono = bool(flags & (1 << 3)) or any(k in lower for k in ("mono", "courier", "consolas", "menlo", "code", "jetbrains", "cmtt"))
    is_serif = bool(flags & (1 << 2)) or any(
        k in lower
        for k in (
            "times", "georgia", "garamond", "cambria", "serif", "palatino", "palladio",
            "baskerville", "charter", "libertine", "cmr", "cmbx", "cmti", "lmroman", "sourceserif",
        )
    )

    weight = "bold" if is_bold else "normal"
    style = "italic" if is_italic else "normal"

    known_map = [
        (("times", "nimbusrom", "liberationserif", "texgyretermes", "lmroman", "cmr", "cmbx"), "Times New Roman"),
        (("georgia", "charter", "xcharter", "libertine", "palatino", "palladio"), "Georgia"),
        (("garamond", "ebgaramond"), "Garamond"),
        (("cambria",), "Cambria"),
        (("inter",), "Inter"),
        (("open sans", "opensans", "sourcesans"), "Open Sans"),
        (("plus jakarta",), "Plus Jakarta Sans"),
        (("roboto",), "Roboto"),
        (("lato",), "Lato"),
        (("montserrat",), "Montserrat"),
        (("poppins",), "Poppins"),
        (("calibri", "carlito"), "Calibri"),
        (("arial", "helvetica", "nimbussans", "liberationsans", "cmss"), "Helvetica"),
        (("segoe",), "Segoe UI"),
        (("verdana",), "Verdana"),
        (("courier", "consolas", "jetbrains", "fira"), "Courier New"),
        (("merriweather", "sourceserif"), "Merriweather"),
    ]
    for keys, family in known_map:
        if any(k in lower for k in keys):
            substituted = clean.lower() not in (family.lower(), f"{family.lower()}mt")
            return family, weight, style, substituted

    if is_mono:
        return "Courier New", weight, style, True
    if is_serif:
        return "Times New Roman", weight, style, True
    return "Helvetica", weight, style, bool(clean)


def _transform_svg_path(
    d: str,
    matrix: Tuple[float, float, float, float, float, float],
    offset_x: float = 0.0,
    offset_y: float = 0.0,
) -> Tuple[str, Optional[BoundingBox]]:
    """
    Parse MuPDF glyph SVG path string, apply 2D affine matrix (a,b,c,d,e,f),
    and emit absolute-page-transformed path plus its tight bounding box.
    """
    a, b, c, dm, e, f = matrix
    tokens = SVG_TOKEN_RE.findall(d or "")
    if not tokens:
        return "", None

    def tx_pt(px: float, py: float) -> Tuple[float, float]:
        nx = a * px + c * py + e - offset_x
        ny = b * px + dm * py + f - offset_y
        return (nx, ny)

    out: List[str] = []
    xs: List[float] = []
    ys: List[float] = []

    i = 0
    cmd = ""
    cur_x = 0.0
    cur_y = 0.0
    start_x = 0.0
    start_y = 0.0

    def is_num(tok: str) -> bool:
        return not (len(tok) == 1 and tok.isalpha())

    while i < len(tokens):
        if not is_num(tokens[i]):
            cmd = tokens[i]
            i += 1
            if cmd in ("Z", "z"):
                out.append("Z")
                cur_x, cur_y = start_x, start_y
                continue

        if cmd in ("M", "m"):
            first = True
            while i + 1 < len(tokens) and is_num(tokens[i]) and is_num(tokens[i + 1]):
                vx = float(tokens[i])
                vy = float(tokens[i + 1])
                i += 2
                if cmd == "m":
                    cur_x += vx
                    cur_y += vy
                else:
                    cur_x, cur_y = vx, vy
                gx, gy = tx_pt(cur_x, cur_y)
                xs.append(gx)
                ys.append(gy)
                if first:
                    start_x, start_y = cur_x, cur_y
                    out.append(f"M {gx:.3f} {gy:.3f}")
                    first = False
                else:
                    out.append(f"L {gx:.3f} {gy:.3f}")
        elif cmd in ("L", "l"):
            while i + 1 < len(tokens) and is_num(tokens[i]) and is_num(tokens[i + 1]):
                vx, vy = float(tokens[i]), float(tokens[i + 1])
                i += 2
                if cmd == "l":
                    cur_x += vx
                    cur_y += vy
                else:
                    cur_x, cur_y = vx, vy
                gx, gy = tx_pt(cur_x, cur_y)
                xs.append(gx)
                ys.append(gy)
                out.append(f"L {gx:.3f} {gy:.3f}")
        elif cmd in ("H", "h"):
            while i < len(tokens) and is_num(tokens[i]):
                vx = float(tokens[i])
                i += 1
                cur_x = cur_x + vx if cmd == "h" else vx
                gx, gy = tx_pt(cur_x, cur_y)
                xs.append(gx)
                ys.append(gy)
                out.append(f"L {gx:.3f} {gy:.3f}")
        elif cmd in ("V", "v"):
            while i < len(tokens) and is_num(tokens[i]):
                vy = float(tokens[i])
                i += 1
                cur_y = cur_y + vy if cmd == "v" else vy
                gx, gy = tx_pt(cur_x, cur_y)
                xs.append(gx)
                ys.append(gy)
                out.append(f"L {gx:.3f} {gy:.3f}")
        elif cmd in ("C", "c"):
            while i + 5 < len(tokens) and all(is_num(tokens[i + k]) for k in range(6)):
                vals = [float(tokens[i + k]) for k in range(6)]
                i += 6
                if cmd == "c":
                    p1 = (cur_x + vals[0], cur_y + vals[1])
                    p2 = (cur_x + vals[2], cur_y + vals[3])
                    p3 = (cur_x + vals[4], cur_y + vals[5])
                else:
                    p1 = (vals[0], vals[1])
                    p2 = (vals[2], vals[3])
                    p3 = (vals[4], vals[5])
                cur_x, cur_y = p3
                gp1, gp2, gp3 = tx_pt(*p1), tx_pt(*p2), tx_pt(*p3)
                for gx, gy in (gp1, gp2, gp3):
                    xs.append(gx)
                    ys.append(gy)
                out.append(
                    f"C {gp1[0]:.3f} {gp1[1]:.3f} {gp2[0]:.3f} {gp2[1]:.3f} {gp3[0]:.3f} {gp3[1]:.3f}"
                )
        elif cmd in ("Q", "q"):
            while i + 3 < len(tokens) and all(is_num(tokens[i + k]) for k in range(4)):
                vals = [float(tokens[i + k]) for k in range(4)]
                i += 4
                if cmd == "q":
                    p1 = (cur_x + vals[0], cur_y + vals[1])
                    p2 = (cur_x + vals[2], cur_y + vals[3])
                else:
                    p1 = (vals[0], vals[1])
                    p2 = (vals[2], vals[3])
                cur_x, cur_y = p2
                gp1, gp2 = tx_pt(*p1), tx_pt(*p2)
                for gx, gy in (gp1, gp2):
                    xs.append(gx)
                    ys.append(gy)
                out.append(f"Q {gp1[0]:.3f} {gp1[1]:.3f} {gp2[0]:.3f} {gp2[1]:.3f}")
        else:
            # Advance safely on unexpected commands
            i += 1

    if not xs or not ys:
        return " ".join(out), None
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    bbox = BoundingBox(
        x=min_x,
        y=min_y,
        width=max(1.0, max_x - min_x),
        height=max(1.0, max_y - min_y),
    )
    return " ".join(out), bbox


def _shift_svg_path_to_local(page_svg_path: str, origin_x: float, origin_y: float) -> str:
    """Translate an absolute page-space SVG path to local [0..w, 0..h] coordinates."""
    return _transform_svg_path(page_svg_path, (1.0, 0.0, 0.0, 1.0, 0.0, 0.0), origin_x, origin_y)[0]


def _extract_svg_glyph_entries(page) -> List[Dict[str, Any]]:
    """Extract all glyph vector occurrences from PyMuPDF's native SVG representation."""
    try:
        svg_text = page.get_svg_image(text_as_path=1)
        root = ET.fromstring(svg_text)
    except Exception:
        return []

    path_defs: Dict[str, str] = {}
    entries: List[Dict[str, Any]] = []

    for elem in root.iter():
        tag = elem.tag.split("}")[-1]
        if tag == "path" and elem.attrib.get("id") and elem.attrib.get("d"):
            path_defs[elem.attrib["id"]] = elem.attrib["d"]
        elif tag == "use":
            href = ""
            for k, v in elem.attrib.items():
                if k.endswith("href"):
                    href = v.lstrip("#")
                    break
            d_raw = path_defs.get(href)
            if not d_raw:
                continue
            tf_str = elem.attrib.get("transform", "")
            m = SVG_MATRIX_RE.search(tf_str)
            if not m:
                continue
            nums = [float(x) for x in m.group(1).replace(",", " ").split()]
            if len(nums) != 6:
                continue
            mat = (nums[0], nums[1], nums[2], nums[3], nums[4], nums[5])
            page_d, bbox = _transform_svg_path(d_raw, mat)
            if page_d and bbox:
                entries.append({
                    "page_svg": page_d,
                    "bbox": bbox,
                    "origin": (mat[4], mat[5]),
                    "fill": elem.attrib.get("fill", "#000000"),
                    "data_text": elem.attrib.get("data-text", ""),
                })
    return entries


def _is_circular_curve_path(
    items: List[Any],
    rx0: float,
    ry0: float,
    rw: float,
    rh: float,
) -> bool:
    """Verify curve endpoints lie near the ellipse perimeter so curved icons (e.g. phone) are never misclassified as circles."""
    if abs(rw - rh) > 1.2 or rw < 2.0 or rw > 220.0:
        return False
    cx = rx0 + rw / 2.0
    cy = ry0 + rh / 2.0
    rx = max(0.5, rw / 2.0)
    ry = max(0.5, rh / 2.0)
    checked = 0
    for it in items:
        op = it[0]
        pt = it[4] if op == "c" else (it[2] if op == "l" else None)
        if pt is None or not (hasattr(pt, "x") and hasattr(pt, "y")):
            continue
        norm_r = math.hypot((float(pt.x) - cx) / rx, (float(pt.y) - cy) / ry)
        checked += 1
        if norm_r < 0.80 or norm_r > 1.18:
            return False
    return checked >= 3


def _drawing_items_to_svg_and_cmds(
    items: List[Any],
    origin_x: float,
    origin_y: float,
    close_path: bool = False,
) -> Tuple[str, List[List[Any]], List[Tuple[float, float]]]:
    """
    Serialize PyMuPDF drawing items into a continuous SVG path (connecting contiguous
    line/Bezier segments inside a subpath so Canvas/Fabric fill solid shapes instead
    of hollow segment outlines) plus structured commands.
    """
    parts: List[str] = []
    cmds: List[List[Any]] = []
    pts: List[Tuple[float, float]] = []

    cur_x: Optional[float] = None
    cur_y: Optional[float] = None
    start_x: Optional[float] = None
    start_y: Optional[float] = None

    def near(ax: float, ay: float, bx: Optional[float], by: Optional[float]) -> bool:
        return bx is not None and by is not None and abs(ax - bx) <= 0.28 and abs(ay - by) <= 0.28

    for it in items:
        op = it[0]
        if op == "l":
            p1, p2 = it[1], it[2]
            x1, y1 = float(p1.x) - origin_x, float(p1.y) - origin_y
            x2, y2 = float(p2.x) - origin_x, float(p2.y) - origin_y
            if not near(x1, y1, cur_x, cur_y):
                if start_x is not None and near(cur_x or 0.0, cur_y or 0.0, start_x, start_y):
                    parts.append("Z")
                parts.append(f"M {x1:.3f} {y1:.3f}")
                start_x, start_y = x1, y1
            parts.append(f"L {x2:.3f} {y2:.3f}")
            cur_x, cur_y = x2, y2
            cmds.append(["l", [float(p1.x), float(p1.y)], [float(p2.x), float(p2.y)]])
            pts = [(float(p1.x), float(p1.y)), (float(p2.x), float(p2.y))]
        elif op == "re":
            r = it[1]
            rx, ry = float(r.x0) - origin_x, float(r.y0) - origin_y
            rw, rh = float(r.width), float(r.height)
            parts.append(f"M {rx:.3f} {ry:.3f} L {rx + rw:.3f} {ry:.3f} L {rx + rw:.3f} {ry + rh:.3f} L {rx:.3f} {ry + rh:.3f} Z")
            cur_x, cur_y = rx, ry
            start_x, start_y = rx, ry
            cmds.append(["re", [float(r.x0), float(r.y0), float(r.x1), float(r.y1)]])
        elif op == "c":
            p1, p2, p3, p4 = it[1], it[2], it[3], it[4]
            x1, y1 = float(p1.x) - origin_x, float(p1.y) - origin_y
            x2, y2 = float(p2.x) - origin_x, float(p2.y) - origin_y
            x3, y3 = float(p3.x) - origin_x, float(p3.y) - origin_y
            x4, y4 = float(p4.x) - origin_x, float(p4.y) - origin_y
            if not near(x1, y1, cur_x, cur_y):
                if start_x is not None and near(cur_x or 0.0, cur_y or 0.0, start_x, start_y):
                    parts.append("Z")
                parts.append(f"M {x1:.3f} {y1:.3f}")
                start_x, start_y = x1, y1
            parts.append(f"C {x2:.3f} {y2:.3f} {x3:.3f} {y3:.3f} {x4:.3f} {y4:.3f}")
            cur_x, cur_y = x4, y4
            cmds.append([
                "c",
                [float(p1.x), float(p1.y)],
                [float(p2.x), float(p2.y)],
                [float(p3.x), float(p3.y)],
                [float(p4.x), float(p4.y)],
            ])
        elif op == "qu":
            q = it[1]
            qpts = [q.ul, q.ur, q.lr, q.ll]
            coords = [(float(pt.x) - origin_x, float(pt.y) - origin_y) for pt in qpts]
            parts.append(
                f"M {coords[0][0]:.3f} {coords[0][1]:.3f} "
                f"L {coords[1][0]:.3f} {coords[1][1]:.3f} "
                f"L {coords[2][0]:.3f} {coords[2][1]:.3f} "
                f"L {coords[3][0]:.3f} {coords[3][1]:.3f} Z"
            )
            cur_x, cur_y = coords[0]
            start_x, start_y = coords[0]
            cmds.append(["qu", [[float(pt.x), float(pt.y)] for pt in qpts]])

    if close_path or (start_x is not None and near(cur_x or 0.0, cur_y or 0.0, start_x, start_y)):
        if not parts or parts[-1] != "Z":
            parts.append("Z")

    return " ".join(parts), cmds, pts


def _is_qr_like_image(raw_bytes: bytes) -> bool:
    try:
        arr = np.frombuffer(raw_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_GRAYSCALE)
        if img is None or img.shape[0] < 20 or img.shape[1] < 20:
            return False
        # QR codes are nearly binary (high fraction of near-black & near-white pixels)
        near_bw = float(np.mean((img < 45) | (img > 210)))
        edges = cv2.Canny(img, 80, 200)
        edge_density = float(np.mean(edges > 0))
        return near_bw > 0.86 and edge_density > 0.14
    except Exception:
        return False


def _classify_image_role(
    bbox: BoundingBox,
    page_width: float,
    page_height: float,
    raw_bytes: bytes,
) -> str:
    page_area = max(1.0, page_width * page_height)
    cov = bbox.area / page_area
    if cov >= 0.70:
        return "background_image"

    iw, ih = bbox.width, bbox.height
    aspect = iw / max(1.0, ih)

    if max(iw, ih) <= 34.0 and min(iw, ih) >= 4.0:
        return "image_icon"

    if 0.82 <= aspect <= 1.22 and 35.0 <= iw <= 150.0 and _is_qr_like_image(raw_bytes):
        return "qr_code"

    if 0.55 <= aspect <= 1.55 and 35.0 <= iw <= 200.0 and 35.0 <= ih <= 220.0 and bbox.y < page_height * 0.50:
        return "profile_photo"

    if (16.0 <= ih <= 95.0 and 18.0 <= iw <= 220.0) or (iw / max(1.0, ih) >= 1.6 and ih <= 85.0):
        return "company_logo"

    if bbox.area > page_area * 0.02:
        return "embedded_photo"
    return "decorative_image"


def _cluster_vector_icons(
    vectors: List[VectorObject],
    page_index: int,
) -> Tuple[List[VectorObject], List[IconObject]]:
    """
    Group spatially adjacent small vector drawings into unified IconObjects so
    multi-path vector icons (phone, globe, envelope, GitHub, badges) remain
    together as one editable icon instead of scattered subpaths.
    """
    small_indices: List[int] = []
    for idx, v in enumerate(vectors):
        if v.semantic_role in ("divider", "background_panel"):
            continue
        if v.bbox.width <= 38.0 and v.bbox.height <= 38.0 and max(v.bbox.width, v.bbox.height) >= 4.0:
            small_indices.append(idx)

    if not small_indices:
        return vectors, []

    # Connected components over expanded bounding boxes (+3.5pt pad)
    pad = 3.5
    adj: Dict[int, List[int]] = {i: [] for i in small_indices}
    for a_i in range(len(small_indices)):
        i = small_indices[a_i]
        bi = vectors[i].bbox
        for b_i in range(a_i + 1, len(small_indices)):
            j = small_indices[b_i]
            bj = vectors[j].bbox
            if not (
                bi.x2 + pad < bj.x
                or bj.x2 + pad < bi.x
                or bi.y2 + pad < bj.y
                or bj.y2 + pad < bi.y
            ):
                adj[i].append(j)
                adj[j].append(i)

    visited = set()
    consumed_vector_indices = set()
    icons: List[IconObject] = []
    icon_seq = 0

    for seed in small_indices:
        if seed in visited:
            continue
        stack = [seed]
        comp: List[int] = []
        visited.add(seed)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for nxt in adj[cur]:
                if nxt not in visited:
                    visited.add(nxt)
                    stack.append(nxt)

        # Promote cluster if multi-path (>= 2 paths) OR single complex curved/polygon icon path
        v0 = vectors[comp[0]]
        max_dim = max(v0.bbox.width, v0.bbox.height)
        cmd_count = sum(len(sp.commands) for sp in v0.subpaths)
        is_complex_single = len(comp) == 1 and (
            v0.shape_type == "path"
            and len(v0.subpaths) >= 1
            and 4.5 <= max_dim <= 36.0
            and ((max_dim >= 6.0 and cmd_count >= 2) or (max_dim >= 4.5 and cmd_count >= 4))
        )
        if len(comp) < 2 and not is_complex_single:
            continue

        boxes = [vectors[i].bbox for i in comp]
        x1 = min(b.x for b in boxes)
        y1 = min(b.y for b in boxes)
        x2 = max(b.x2 for b in boxes)
        y2 = max(b.y2 for b in boxes)
        merged = BoundingBox(x=x1, y=y1, width=max(1.0, x2 - x1), height=max(1.0, y2 - y1))
        if merged.width > 56.0 or merged.height > 56.0:
            continue

        subpaths: List[VectorSubpath] = []
        dominant_color = "#000000"
        for i in sorted(comp):
            consumed_vector_indices.add(i)
            vi = vectors[i]
            dx = vi.bbox.x - merged.x
            dy = vi.bbox.y - merged.y
            if vi.subpaths:
                for sp in vi.subpaths:
                    shifted_svg = _shift_svg_path_to_local(sp.svg_path, -dx, -dy) if (dx or dy) else sp.svg_path
                    subpaths.append(VectorSubpath(
                        svg_path=shifted_svg,
                        fill_color=sp.fill_color,
                        stroke_color=sp.stroke_color,
                        stroke_width=sp.stroke_width,
                        opacity=sp.opacity,
                        even_odd=sp.even_odd,
                        dashes=sp.dashes,
                        commands=sp.commands,
                    ))
                if vi.subpaths[0].fill_color or vi.subpaths[0].stroke_color:
                    dominant_color = vi.subpaths[0].fill_color or vi.subpaths[0].stroke_color or dominant_color
            elif vi.svg_path:
                shifted_svg = _shift_svg_path_to_local(vi.svg_path, -dx, -dy) if (dx or dy) else vi.svg_path
                subpaths.append(VectorSubpath(
                    svg_path=shifted_svg,
                    fill_color=vi.style.fill_color,
                    stroke_color=vi.style.stroke_color,
                    stroke_width=vi.style.stroke_width,
                    opacity=vi.style.opacity,
                    even_odd=vi.even_odd,
                    dashes=vi.dashes,
                ))

        icon_seq += 1
        icons.append(IconObject(
            id=f"p{page_index}_ico_vec_{icon_seq}",
            source_type="vector_cluster",
            bbox=merged,
            z_index=60 + icon_seq,
            svg_path=" ".join(sp.svg_path for sp in subpaths if sp.svg_path),
            subpaths=subpaths,
            style=StyleModel(
                color=dominant_color,
                fill_color=subpaths[0].fill_color if subpaths else None,
                stroke_color=subpaths[0].stroke_color if subpaths else dominant_color,
                stroke_width=subpaths[0].stroke_width if subpaths else 0.0,
            ),
            provenance=Provenance(
                origin="native",
                confidence=0.98,
                source_engine="pymupdf",
                recovery_method="vector_cluster",
                original_bbox=merged.model_copy(deep=True),
            ),
        ))

    remaining_vectors = [v for idx, v in enumerate(vectors) if idx not in consumed_vector_indices]
    return remaining_vectors, icons


def _compute_clip_bbox_from_items(d: Dict[str, Any]) -> Optional[BoundingBox]:
    rect = d.get("rect")
    if rect:
        return BoundingBox(
            x=float(rect.x0),
            y=float(rect.y0),
            width=max(0.5, float(rect.width)),
            height=max(0.5, float(rect.height)),
        )
    xs: List[float] = []
    ys: List[float] = []
    for it in d.get("items", []):
        op = it[0]
        if op == "re":
            r = it[1]
            xs.extend([float(r.x0), float(r.x1)])
            ys.extend([float(r.y0), float(r.y1)])
        elif op == "qu":
            q = it[1]
            for pt in (q.ul, q.ur, q.ll, q.lr):
                xs.append(float(pt.x))
                ys.append(float(pt.y))
        else:
            for val in it[1:]:
                if hasattr(val, "x") and hasattr(val, "y"):
                    xs.append(float(val.x))
                    ys.append(float(val.y))
    if not xs or not ys:
        return None
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    return BoundingBox(x=x0, y=y0, width=max(0.5, x1 - x0), height=max(0.5, y1 - y0))


def _sample_bezier_points(p0, p1, p2, p3, steps: int = 12) -> List[Tuple[float, float]]:
    pts: List[Tuple[float, float]] = []
    for i in range(1, steps + 1):
        t = i / steps
        mt = 1.0 - t
        x = mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0]
        y = mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]
        pts.append((x, y))
    return pts


def _apply_curved_clip_alpha_mask(
    raw_bytes: bytes,
    clip_items: List[Any],
    im_bbox: BoundingBox,
) -> Optional[Tuple[bytes, int, int]]:
    """Rasterize a PDF Bezier/curved clip path into the image's alpha channel so CSS/PDF circular/rounded crops survive."""
    try:
        from PIL import Image, ImageDraw
        pil_im = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
        nat_w, nat_h = pil_im.size
        if nat_w < 4 or nat_h < 4 or im_bbox.width <= 0 or im_bbox.height <= 0:
            return None

        scale = 2
        mw, mh = nat_w * scale, nat_h * scale
        poly_pts: List[Tuple[float, float]] = []

        def to_mask_pt(px: float, py: float) -> Tuple[float, float]:
            nx = ((px - im_bbox.x) / im_bbox.width) * mw
            ny = ((py - im_bbox.y) / im_bbox.height) * mh
            return (nx, ny)

        for it in clip_items:
            op = it[0]
            if op == "re":
                r = it[1]
                x0, y0 = to_mask_pt(float(r.x0), float(r.y0))
                x1, y1 = to_mask_pt(float(r.x1), float(r.y1))
                poly_pts.extend([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
            elif op == "l":
                p1 = to_mask_pt(float(it[1].x), float(it[1].y))
                p2 = to_mask_pt(float(it[2].x), float(it[2].y))
                if not poly_pts:
                    poly_pts.append(p1)
                poly_pts.append(p2)
            elif op == "c":
                p0 = to_mask_pt(float(it[1].x), float(it[1].y))
                p1 = to_mask_pt(float(it[2].x), float(it[2].y))
                p2 = to_mask_pt(float(it[3].x), float(it[3].y))
                p3 = to_mask_pt(float(it[4].x), float(it[4].y))
                if not poly_pts:
                    poly_pts.append(p0)
                poly_pts.extend(_sample_bezier_points(p0, p1, p2, p3, steps=10))
            elif op == "qu":
                q = it[1]
                for pt in (q.ul, q.ur, q.lr, q.ll):
                    poly_pts.append(to_mask_pt(float(pt.x), float(pt.y)))

        if len(poly_pts) < 3:
            return None

        mask_hi = Image.new("L", (mw, mh), 0)
        ImageDraw.Draw(mask_hi).polygon(poly_pts, fill=255)
        mask = mask_hi.resize((nat_w, nat_h), Image.LANCZOS)

        # Multiply against existing alpha channel
        r_ch, g_ch, b_ch, a_ch = pil_im.split()
        a_arr = np.minimum(np.array(a_ch, dtype=np.uint16), np.array(mask, dtype=np.uint16)).astype(np.uint8)
        if np.all(a_arr == 255):
            return None
        out_im = Image.merge("RGBA", (r_ch, g_ch, b_ch, Image.fromarray(a_arr, mode="L")))
        buf = io.BytesIO()
        out_im.save(buf, format="PNG")
        return buf.getvalue(), nat_w, nat_h
    except Exception:
        return None


def _transform_svg_path_with_matrix(svg_path: str, old_x: float, old_y: float, new_x: float, new_y: float, mat) -> str:
    if not svg_path:
        return svg_path
    import pymupdf
    import re as _re
    tokens = _re.findall(r"[A-Za-z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", svg_path)
    out: List[str] = []
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok.isalpha():
            out.append(tok)
            i += 1
        elif i + 1 < len(tokens) and not tokens[i + 1].isalpha():
            lx = float(tokens[i]) + old_x
            ly = float(tokens[i + 1]) + old_y
            pt = pymupdf.Point(lx, ly) * mat
            out.append(f"{pt.x - new_x:.2f}")
            out.append(f"{pt.y - new_y:.2f}")
            i += 2
        else:
            out.append(tok)
            i += 1
    return " ".join(out)


def _normalize_extracted_page_rotation(
    page,
    raw_lines: List[TextObject],
    images: List[ImageObject],
    icons: List[IconObject],
    vectors: List[VectorObject],
    crop_box: Optional[BoundingBox],
    media_box: Optional[BoundingBox],
    suppressed_dup_bboxes: Optional[List[BoundingBox]] = None,
) -> Tuple[Optional[BoundingBox], Optional[BoundingBox]]:
    rot = int(page.rotation or 0) % 360
    if rot == 0:
        return crop_box, media_box
    import pymupdf
    rot_mat = page.rotation_matrix

    def xform_bbox(b: Optional[BoundingBox]) -> Optional[BoundingBox]:
        if b is None:
            return None
        r = pymupdf.Rect(b.x, b.y, b.x2, b.y2) * rot_mat
        r.normalize()
        return BoundingBox(
            x=round(float(r.x0), 4),
            y=round(float(r.y0), 4),
            width=max(0.5, round(float(r.width), 4)),
            height=max(0.5, round(float(r.height), 4)),
        )

    for t in raw_lines:
        t.bbox = xform_bbox(t.bbox)
        t.provenance.original_bbox = xform_bbox(t.provenance.original_bbox)
        for run in t.runs:
            run.bbox = xform_bbox(run.bbox)
            run.baseline_y = None

    for im in images:
        im.bbox = xform_bbox(im.bbox)
        im.provenance.original_bbox = xform_bbox(im.provenance.original_bbox)

    for ico in icons:
        old_b = ico.bbox.model_copy(deep=True)
        ico.bbox = xform_bbox(ico.bbox)
        ico.provenance.original_bbox = xform_bbox(ico.provenance.original_bbox)
        if ico.svg_path:
            ico.svg_path = _transform_svg_path_with_matrix(ico.svg_path, old_b.x, old_b.y, ico.bbox.x, ico.bbox.y, rot_mat)
        for sp in ico.subpaths:
            if sp.svg_path:
                sp.svg_path = _transform_svg_path_with_matrix(sp.svg_path, old_b.x, old_b.y, ico.bbox.x, ico.bbox.y, rot_mat)

    for v in vectors:
        old_b = v.bbox.model_copy(deep=True)
        v.bbox = xform_bbox(v.bbox)
        v.provenance.original_bbox = xform_bbox(v.provenance.original_bbox)
        if v.clip_bbox is not None:
            v.clip_bbox = xform_bbox(v.clip_bbox)
        if v.points:
            new_pts = []
            for px_v, py_v in v.points:
                np_pt = pymupdf.Point(px_v, py_v) * rot_mat
                new_pts.append((round(float(np_pt.x), 3), round(float(np_pt.y), 3)))
            v.points = new_pts
        if v.svg_path:
            v.svg_path = _transform_svg_path_with_matrix(v.svg_path, old_b.x, old_b.y, v.bbox.x, v.bbox.y, rot_mat)
        for sp in v.subpaths:
            if sp.svg_path:
                sp.svg_path = _transform_svg_path_with_matrix(sp.svg_path, old_b.x, old_b.y, v.bbox.x, v.bbox.y, rot_mat)

    for sp_list_b_idx, sp_box in enumerate(suppressed_dup_bboxes or []):
        suppressed_dup_bboxes[sp_list_b_idx] = xform_bbox(sp_box)

    return xform_bbox(crop_box), xform_bbox(media_box)


def _attach_links_and_underlines(
    page,
    raw_lines: List[TextObject],
    vectors: List[VectorObject],
) -> List[VectorObject]:
    """
    1. Map PDF URI link annotations (page.get_links()) onto matching TextRuns/TextObjects.
    2. Attach horizontal text-underline vectors (including Chromium skip-ink fragments)
       to TextRun.style.underline and consume them so underlines move/edit cleanly with text.
    """
    try:
        links = page.get_links() or []
    except Exception:
        links = []

    uri_boxes: List[Tuple[BoundingBox, str]] = []
    for lnk in links:
        uri = str(lnk.get("uri") or "").strip()
        fr = lnk.get("from")
        if not uri or fr is None:
            continue
        lb = BoundingBox(
            x=float(fr.x0),
            y=float(fr.y0),
            width=max(1.0, float(fr.width)),
            height=max(1.0, float(fr.height)),
        )
        uri_boxes.append((lb, uri))

    if uri_boxes:
        for t in raw_lines:
            for r in t.runs:
                if not r.text.strip():
                    continue
                for lb, uri in uri_boxes:
                    ix1 = max(r.bbox.x, lb.x)
                    iy1 = max(r.bbox.y, lb.y)
                    ix2 = min(r.bbox.x2, lb.x2)
                    iy2 = min(r.bbox.y2, lb.y2)
                    if ix2 > ix1 and iy2 > iy1:
                        inter = (ix2 - ix1) * (iy2 - iy1)
                        if inter >= 0.40 * max(1.0, r.bbox.area):
                            r.style.link_uri = uri
                            break
            non_ws_links = [r.style.link_uri for r in t.runs if r.text.strip()]
            if non_ws_links and all(lu == non_ws_links[0] and lu for lu in non_ws_links):
                t.style.link_uri = non_ws_links[0]

    consumed_vec_ids = set()
    for v in vectors:
        if v.semantic_role == "background_panel":
            continue
        if v.shape_type not in ("line", "rect", "path"):
            continue
        if v.bbox.height > 2.6 or v.bbox.width < 1.0 or v.bbox.width < v.bbox.height * 1.1:
            continue

        matched_runs: List[TextRun] = []
        matched_line: Optional[TextObject] = None
        for t in raw_lines:
            if abs(t.rotation) > 2.0:
                continue
            # Underline must remain horizontally scoped to the text line (never consume wide section dividers)
            if v.bbox.width > t.bbox.width + 12.0:
                continue
            if v.bbox.x < t.bbox.x - 4.5 or v.bbox.x2 > t.bbox.x2 + 6.5:
                continue

            for r in t.runs:
                if not r.text.strip():
                    continue
                base_y = r.baseline_y if r.baseline_y is not None else (r.bbox.y + r.style.font_size * 0.85)
                y_low = base_y - 0.6
                y_high = max(r.bbox.y2 + 2.2, base_y + max(2.2, r.style.font_size * 0.36))
                if not (y_low <= v.bbox.y <= y_high):
                    continue
                ov_x = min(v.bbox.x2, r.bbox.x2) - max(v.bbox.x, r.bbox.x)
                if ov_x > 0 and (ov_x >= r.bbox.width * 0.45 or ov_x >= v.bbox.width * 0.45):
                    matched_runs.append(r)
                    matched_line = t

        if matched_runs and matched_line is not None:
            for mr in matched_runs:
                mr.style.underline = True
            consumed_vec_ids.add(v.id)

    if consumed_vec_ids:
        for t in raw_lines:
            non_ws_u = [bool(r.style.underline) for r in t.runs if r.text.strip()]
            if non_ws_u and all(non_ws_u):
                t.style.underline = True
        vectors = [v for v in vectors if v.id not in consumed_vec_ids]

    return vectors


def extract_native_page(
    pdf_bytes: bytes,
    page_index: int,
    engine: str = "pymupdf",
    assets_registry: Optional[Dict[str, VisualAsset]] = None,
) -> Dict[str, Any]:
    """Extract raw native spans/lines, masked/deduplicated images, vectors, and icons."""
    if assets_registry is None:
        assets_registry = {}

    if engine == "pymupdf":
        try:
            return _extract_page_pymupdf(pdf_bytes, page_index, assets_registry)
        except Exception as exc:
            res = _extract_page_permissive(pdf_bytes, page_index, assets_registry)
            res["warnings"].append(f"PyMuPDF native extraction fallback: {exc}")
            return res
    return _extract_page_permissive(pdf_bytes, page_index, assets_registry)


def _extract_page_pymupdf(
    pdf_bytes: bytes,
    page_index: int,
    assets_registry: Dict[str, VisualAsset],
) -> Dict[str, Any]:
    import pymupdf

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        page = doc[page_index]
        pw = float(page.rect.width)
        ph = float(page.rect.height)
        page_area = max(1.0, pw * ph)

        crop_r = page.cropbox
        media_r = page.mediabox
        crop_box = BoundingBox(x=float(crop_r.x0), y=float(crop_r.y0), width=float(crop_r.width), height=float(crop_r.height))
        media_box = BoundingBox(x=float(media_r.x0), y=float(media_r.y0), width=float(media_r.width), height=float(media_r.height))

        raw_lines: List[TextObject] = []
        icons: List[IconObject] = []
        font_substitutions: Dict[str, str] = {}
        warnings: List[str] = []

        # Pre-pass: check if page has any candidate icon-font / PUA glyphs
        text_dict = page.get_text("dict")
        has_icon_candidates = False
        for block in text_dict.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                for sp in line.get("spans", []):
                    if is_icon_span(sp.get("text", ""), sp.get("font", "")):
                        has_icon_candidates = True
                        break
                if has_icon_candidates:
                    break
            if has_icon_candidates:
                break

        svg_glyphs = _extract_svg_glyph_entries(page) if has_icon_candidates else []
        used_svg_indices = set()
        font_icon_seq = 0
        line_seq = 0

        for b_idx, block in enumerate(text_dict.get("blocks", [])):
            if block.get("type") != 0:
                continue
            for l_idx, line in enumerate(block.get("lines", [])):
                spans = line.get("spans", [])
                if not spans:
                    continue

                lx0, ly0, lx1, ly1 = line.get("bbox", (0, 0, 0, 0))
                direction = tuple(line.get("dir", (1.0, 0.0)))
                if direction[0] >= 0.7 and abs(direction[1]) < 0.3 and len(spans) > 1:
                    spans = sorted(spans, key=lambda s: float((s.get("bbox") or (lx0,))[0]))

                line_text_parts: List[str] = []
                runs: List[TextRun] = []
                dominant_style: Optional[StyleModel] = None
                dominant_len = -1

                for s_idx, sp in enumerate(spans):
                    stext = sp.get("text", "")
                    if not stext:
                        continue
                    sb = sp.get("bbox", (lx0, ly0, lx1, ly1))
                    sw = max(0.5, float(sb[2] - sb[0]))
                    sh = max(1.0, float(sb[3] - sb[1]))
                    orig_font = sp.get("font", "")
                    flags = int(sp.get("flags", 0))
                    fsize = float(sp.get("size", 10.0))
                    color_hex = int_rgb_to_hex(sp.get("color", 0))
                    origin_pt = sp.get("origin")

                    # Check for font-based / PUA icon span
                    if is_icon_span(stext, orig_font):
                        sp_box = BoundingBox(x=float(sb[0]), y=float(sb[1]), width=sw, height=sh)
                        # Match SVG glyph vector path from MuPDF SVG output
                        best_idx = None
                        best_dist = 1e9
                        ox = float(origin_pt[0]) if origin_pt else sp_box.x
                        oy = float(origin_pt[1]) if origin_pt else sp_box.y2
                        for g_i, g_entry in enumerate(svg_glyphs):
                            if g_i in used_svg_indices:
                                continue
                            gox, goy = g_entry["origin"]
                            dist = math.hypot(gox - ox, goy - oy)
                            if dist < best_dist and (dist <= max(10.0, fsize) or sp_box.iou(g_entry["bbox"]) > 0.15):
                                best_dist = dist
                                best_idx = g_i

                        if best_idx is not None:
                            used_svg_indices.add(best_idx)
                            g_entry = svg_glyphs[best_idx]
                            g_box = g_entry["bbox"]
                            local_svg = _shift_svg_path_to_local(g_entry["page_svg"], g_box.x, g_box.y)
                            font_icon_seq += 1
                            icons.append(IconObject(
                                id=f"p{page_index}_ico_font_{font_icon_seq}",
                                source_type="font_icon",
                                bbox=g_box,
                                z_index=65 + font_icon_seq,
                                svg_path=local_svg,
                                subpaths=[VectorSubpath(svg_path=local_svg, fill_color=color_hex, even_odd=True)],
                                original_font=orig_font,
                                original_char=stext.strip(),
                                style=StyleModel(
                                    color=color_hex,
                                    fill_color=color_hex,
                                    font_size=round(fsize, 2),
                                ),
                                provenance=Provenance(
                                    origin="native",
                                    confidence=0.99,
                                    source_engine="pymupdf",
                                    recovery_method="font_glyph_svg",
                                    original_bbox=sp_box,
                                    original_text=stext,
                                ),
                            ))
                        continue

                    family, weight, fstyle, substituted = map_pdf_font_to_web(orig_font, flags)
                    if orig_font and substituted:
                        font_substitutions[orig_font] = family

                    style_obj = StyleModel(
                        font_family=family,
                        original_font_name=orig_font,
                        mapped_font_family=family,
                        font_substituted=substituted,
                        font_size=round(fsize, 2),
                        font_weight=weight,
                        font_style=fstyle,
                        color=color_hex,
                    )
                    if len(stext.strip()) > dominant_len:
                        dominant_len = len(stext.strip())
                        dominant_style = style_obj

                    runs.append(TextRun(
                        id=f"p{page_index}_run_{b_idx}_{l_idx}_{s_idx}",
                        text=stext,
                        bbox=BoundingBox(x=float(sb[0]), y=float(sb[1]), width=sw, height=sh),
                        style=style_obj,
                        baseline_y=float(origin_pt[1]) if origin_pt else None,
                        direction=(float(direction[0]), float(direction[1])),
                    ))
                    line_text_parts.append(stext)

                full_line_text = "".join(line_text_parts)
                if not full_line_text.strip() or not runs:
                    continue

                line_seq += 1
                # Compute tight line bbox from remaining non-icon runs
                rx1 = min(r.bbox.x for r in runs)
                ry1 = min(r.bbox.y for r in runs)
                rx2 = max(r.bbox.x2 for r in runs)
                ry2 = max(r.bbox.y2 for r in runs)
                line_bbox = BoundingBox(
                    x=rx1,
                    y=ry1,
                    width=max(1.0, rx2 - rx1),
                    height=max(1.0, ry2 - ry1),
                )

                angle_deg = math.degrees(math.atan2(-direction[1], direction[0])) if direction else 0.0

                raw_lines.append(TextObject(
                    id=f"p{page_index}_txt_{line_seq}",
                    role="line",
                    text=full_line_text,
                    bbox=line_bbox,
                    rotation=round(angle_deg, 2),
                    z_index=100 + line_seq,
                    style=dominant_style.model_copy(deep=True) if dominant_style else StyleModel(),
                    runs=runs,
                    provenance=Provenance(
                        origin="native",
                        confidence=1.0,
                        source_engine="pymupdf",
                        original_bbox=line_bbox.model_copy(deep=True),
                        original_text=full_line_text,
                    ),
                ))

        # Deduplicate double-drawn / shadowed / hidden-layer / widget-overlaid overlapping native text lines
        suppressed_dup_bboxes: List[BoundingBox] = []
        if len(raw_lines) > 1:
            from backend.models.document_model import texts_are_spatial_duplicates
            deduped_lines: List[TextObject] = []
            for cand in raw_lines:
                cb = cand.bbox
                dup_found = False
                for idx_k, kept in enumerate(deduped_lines):
                    if texts_are_spatial_duplicates(cb, cand.text, kept.bbox, kept.text):
                        dup_found = True
                        if cand.style.font_weight == "bold" and kept.style.font_weight != "bold":
                            suppressed_dup_bboxes.append(kept.bbox.model_copy(deep=True))
                            deduped_lines[idx_k] = cand
                        else:
                            suppressed_dup_bboxes.append(cb.model_copy(deep=True))
                        break
                if not dup_found:
                    deduped_lines.append(cand)
            raw_lines = deduped_lines

        # Pre-collect extended drawings so we can match curved/circular clip paths against embedded images
        drawings = page.get_drawings(extended=True)
        curved_clips: List[Tuple[BoundingBox, List[Any]]] = []
        for cd in drawings:
            if cd.get("type") == "clip":
                c_items = cd.get("items") or []
                if any(it[0] in ("c", "qu") for it in c_items):
                    c_bbox = _compute_clip_bbox_from_items(cd)
                    if c_bbox is not None:
                        curved_clips.append((c_bbox, c_items))

        # Extract Images (native xrefs + inline xref==0 images + curved/circular clip masks + soft masks)
        images: List[ImageObject] = []
        img_infos = page.get_image_info(xrefs=True)
        seen_same_spot: List[Tuple[int, BoundingBox]] = []
        img_icon_seq = 0

        for idx_img, info in enumerate(img_infos):
            xref = int(info.get("xref", 0) or 0)
            ib = info.get("bbox")
            if not ib:
                continue
            ix0, iy0, ix1, iy1 = [float(v) for v in ib]
            iw = max(1.0, ix1 - ix0)
            ih = max(1.0, iy1 - iy0)
            bbox = BoundingBox(x=ix0, y=iy0, width=iw, height=ih)

            # Skip only true duplicate entries at the exact same location with same xref (or same inline spot)
            if any(sx == xref and bbox.iou(sb) > 0.97 for sx, sb in seen_same_spot):
                continue
            seen_same_spot.append((xref, bbox))

            try:
                is_inline = xref <= 0
                smask = 0
                cs_name = str(info.get("cs-name") or "")
                xres = int(info.get("xres") or 72)
                yres = int(info.get("yres") or 72)
                bpc = int(info.get("bpc") or 8)
                has_alpha = False

                if is_inline:
                    # Inline PDF image (BI/ID/EI) has no standalone xref: recover crisp clip raster
                    vis_clip = pymupdf.Rect(ix0, iy0, ix1, iy1)
                    if int(page.rotation or 0) % 360 != 0:
                        vis_clip = vis_clip * page.rotation_matrix
                        vis_clip.normalize()
                    nat_w = int(info.get("width", 0) or 0)
                    nat_h = int(info.get("height", 0) or 0)
                    est_dpi = max(
                        216,
                        min(360, int(max((nat_w / max(1.0, iw)) * 72.0, (nat_h / max(1.0, ih)) * 72.0))),
                    )
                    pix = page.get_pixmap(clip=vis_clip, dpi=est_dpi, alpha=False)
                    final_bytes = pix.tobytes("png")
                    mime = "image/png"
                    nat_w = pix.width
                    nat_h = pix.height
                    has_mask_flag = False
                else:
                    extracted = doc.extract_image(xref)
                    raw_bytes = extracted.get("image", b"")
                    ext = str(extracted.get("ext", "png")).lower()
                    smask = int(extracted.get("smask") or 0)
                    has_mask_flag = bool(info.get("has-mask")) or smask > 0
                    cs_name = str(info.get("cs-name") or extracted.get("cs-name") or "")
                    xres = int(info.get("xres") or extracted.get("xres") or 72)
                    yres = int(info.get("yres") or extracted.get("yres") or 72)
                    bpc = int(info.get("bpc") or extracted.get("bpc") or 8)

                    final_bytes = raw_bytes
                    mime = f"image/{'jpeg' if ext in ('jpg', 'jpeg') else ext}"
                    nat_w = int(extracted.get("width", info.get("width", 0)) or 0)
                    nat_h = int(extracted.get("height", info.get("height", 0)) or 0)

                    if has_mask_flag:
                        try:
                            pix = pymupdf.Pixmap(doc, xref)
                            if pix.colorspace is None or (pix.n - pix.alpha) not in (1, 3):
                                pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                            if smask > 0:
                                mpix = pymupdf.Pixmap(doc, smask)
                                if mpix.n > 1:
                                    mpix = pymupdf.Pixmap(pymupdf.csGRAY, mpix)
                                if pix.n - pix.alpha != 3:
                                    pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                                pix = pymupdf.Pixmap(pix, mpix)
                            elif pix.alpha == 0 and pix.n == 1:
                                pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
                            final_bytes = pix.tobytes("png")
                            mime = "image/png"
                            has_alpha = bool(pix.alpha)
                            nat_w = pix.width
                            nat_h = pix.height
                        except Exception as mask_exc:
                            warnings.append(f"Mask merge warning on image xref {xref}: {mask_exc}")

                # Check if an active curved/circular PDF clip path clips this image (e.g. CSS border-radius: 50%)
                clip_applied = False
                if final_bytes and curved_clips:
                    for c_bbox, c_items in curved_clips:
                        if bbox.iou(c_bbox) >= 0.65:
                            clipped = _apply_curved_clip_alpha_mask(final_bytes, c_items, bbox)
                            if clipped is not None:
                                final_bytes, nat_w, nat_h = clipped
                                mime = "image/png"
                                has_alpha = True
                                clip_applied = True
                                break

                if not final_bytes:
                    continue

                digest = hashlib.sha256(final_bytes).hexdigest()[:16]
                asset_id = f"asset_{digest}"
                if asset_id in assets_registry:
                    assets_registry[asset_id].occurrence_count += 1
                    data_uri = ""  # Deduplicated: occurrence references assets_registry[asset_id]
                else:
                    b64 = base64.b64encode(final_bytes).decode("ascii")
                    data_uri = f"data:{mime};base64,{b64}"
                    assets_registry[asset_id] = VisualAsset(
                        asset_id=asset_id,
                        digest=digest,
                        mime_type=mime,
                        data_uri=data_uri,
                        natural_width=nat_w,
                        natural_height=nat_h,
                        has_alpha=has_alpha,
                        has_soft_mask=(smask > 0 or clip_applied),
                        color_space=cs_name,
                        xres=xres,
                        yres=yres,
                        bpc=bpc,
                        source_xref=xref if not is_inline else None,
                        mask_xref=smask if smask > 0 else None,
                        origin="native",
                        occurrence_count=1,
                    )
            except Exception as exc:
                warnings.append(f"Image xref {xref} extraction skipped: {exc}")
                continue

            tf = [round(float(v), 4) for v in info.get("transform", (iw, 0.0, 0.0, ih, ix0, iy0))]
            rot_deg = round(math.degrees(math.atan2(tf[1], tf[0])), 2) if len(tf) >= 4 and abs(tf[1]) > 1e-3 else 0.0
            role = _classify_image_role(bbox, pw, ph, final_bytes)

            if role == "image_icon":
                img_icon_seq += 1
                icons.append(IconObject(
                    id=f"p{page_index}_ico_img_{img_icon_seq}",
                    source_type="image_icon",
                    bbox=bbox,
                    rotation=rot_deg,
                    z_index=62 + img_icon_seq,
                    asset_id=asset_id,
                    provenance=Provenance(
                        origin="native",
                        confidence=1.0,
                        source_engine="pymupdf",
                        recovery_method="native_inline_image" if is_inline else "embedded_image_icon",
                        pdf_xref=0 if is_inline else xref,
                        mask_xref=smask if smask > 0 else None,
                        original_bbox=bbox.model_copy(deep=True),
                    ),
                ))
                continue

            is_bg = role == "background_image"
            images.append(ImageObject(
                id=f"p{page_index}_img_{idx_img + 1}",
                asset_id=asset_id,
                semantic_role=role,
                bbox=bbox,
                rotation=rot_deg,
                transform=tf,
                z_index=5 if is_bg else 30 + idx_img,
                is_page_background=is_bg,
                is_profile_photo=(role == "profile_photo"),
                has_alpha=has_alpha,
                has_soft_mask=(smask > 0 or clip_applied),
                color_space=cs_name,
                mime_type=mime,
                natural_width=nat_w,
                natural_height=nat_h,
                provenance=Provenance(
                    origin="native",
                    confidence=1.0,
                    source_engine="pymupdf",
                    recovery_method="native_inline_image" if is_inline else ("native_image_clipped" if clip_applied else "native_image_xref"),
                    pdf_xref=0 if is_inline else xref,
                    mask_xref=smask if smask > 0 else None,
                    original_bbox=bbox.model_copy(deep=True),
                ),
            ))

        # Extract Vector Drawings (full path serialization + clipping + dashes)
        vectors: List[VectorObject] = []
        clip_stack: List[Tuple[int, BoundingBox]] = []

        for d_idx, d in enumerate(drawings):
            dtype = d.get("type", "")
            lvl = int(d.get("level", 0) or 0)
            while clip_stack and clip_stack[-1][0] >= lvl:
                clip_stack.pop()

            rect = d.get("rect")
            if dtype == "clip":
                if rect:
                    clip_stack.append((
                        lvl,
                        BoundingBox(
                            x=float(rect.x0),
                            y=float(rect.y0),
                            width=max(0.5, float(rect.width)),
                            height=max(0.5, float(rect.height)),
                        ),
                    ))
                continue
            if dtype == "group" or not rect:
                continue

            rx0, ry0, rx1, ry1 = float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)
            rw = max(0.5, rx1 - rx0)
            rh = max(0.5, ry1 - ry0)

            fill_rgb = d.get("fill")
            stroke_rgb = d.get("color")
            fill_hex = int_rgb_to_hex(fill_rgb) if fill_rgb is not None else None
            stroke_hex = int_rgb_to_hex(stroke_rgb) if stroke_rgb is not None else None
            stroke_width = float(d.get("width") or 0.0)
            fill_op = float(d.get("fill_opacity") if d.get("fill_opacity") is not None else 1.0)
            stroke_op = float(d.get("stroke_opacity") if d.get("stroke_opacity") is not None else 1.0)
            opacity = round(min(fill_op, stroke_op), 2)
            dashes = d.get("dashes")
            even_odd = bool(d.get("even_odd", False))

            if rw * rh >= page_area * 0.92 and (fill_hex in (None, "#ffffff") and stroke_hex is None):
                continue

            items = d.get("items", [])
            svg_path, cmds, pts = _drawing_items_to_svg_and_cmds(items, rx0, ry0, close_path=bool(d.get("closePath")))

            shape_type = "rect"
            semantic_role = "shape"
            if len(items) == 1 and items[0][0] == "l":
                shape_type = "line"
                semantic_role = "divider"
                if stroke_width <= 0:
                    stroke_width = 0.75
                if not stroke_hex:
                    stroke_hex = fill_hex or "#000000"
            elif rh <= 2.6 and rw >= 1.2 and rw >= rh * 1.15 and stroke_hex is None and fill_hex:
                shape_type = "line"
                semantic_role = "divider"
                pts = [(rx0, ry0 + rh / 2.0), (rx1, ry0 + rh / 2.0)]
                stroke_hex = fill_hex
                stroke_width = max(0.45, rh)
            elif rw <= 2.6 and rh >= 1.2 and rh >= rw * 1.15 and stroke_hex is None and fill_hex:
                shape_type = "line"
                semantic_role = "divider"
                pts = [(rx0 + rw / 2.0, ry0), (rx0 + rw / 2.0, ry1)]
                stroke_hex = fill_hex
                stroke_width = max(0.45, rw)
            elif (
                items
                and svg_path.count("M ") == 1
                and _is_circular_curve_path(items, rx0, ry0, rw, rh)
                and (
                    (all(it[0] == "c" for it in items) and len(items) in (4, 8, 12, 16))
                    or (
                        rw <= 5.5
                        and rh <= 5.5
                        and fill_hex is not None
                        and sum(1 for it in items if it[0] == "c") >= 2
                        and all(it[0] in ("c", "l") for it in items)
                        and len(items) <= 24
                    )
                )
            ):
                shape_type = "circle"
            elif any(it[0] in ("c", "qu") for it in items) or len(items) > 1:
                shape_type = "path"
                semantic_role = "vector_graphic"

            bbox = BoundingBox(x=rx0, y=ry0, width=rw, height=rh)
            is_bg_panel = (rw * rh) > (page_area * 0.06) and fill_hex is not None
            if is_bg_panel:
                semantic_role = "background_panel"
            z_idx = 8 if is_bg_panel else 22

            subpath = VectorSubpath(
                svg_path=svg_path,
                fill_color=fill_hex,
                stroke_color=stroke_hex,
                stroke_width=round(stroke_width, 2),
                opacity=opacity,
                even_odd=even_odd,
                dashes=dashes,
                commands=cmds,
            )

            vectors.append(VectorObject(
                id=f"p{page_index}_vec_{d_idx + 1}",
                shape_type=shape_type,
                semantic_role=semantic_role,
                bbox=bbox,
                z_index=z_idx,
                points=pts,
                svg_path=svg_path,
                subpaths=[subpath] if svg_path else [],
                dashes=dashes,
                even_odd=even_odd,
                clip_bbox=clip_stack[-1][1] if clip_stack else None,
                style=StyleModel(
                    color=stroke_hex or fill_hex or "#000000",
                    fill_color=fill_hex,
                    stroke_color=stroke_hex,
                    stroke_width=round(stroke_width, 2),
                    opacity=opacity,
                ),
                provenance=Provenance(
                    origin="native",
                    confidence=1.0,
                    source_engine="pymupdf",
                    recovery_method="native_vector_drawing",
                    original_bbox=bbox.model_copy(deep=True),
                ),
            ))

        # Cluster small multi-path vector icons into single IconObjects
        vectors, clustered_icons = _cluster_vector_icons(vectors, page_index)
        icons.extend(clustered_icons)

        # Normalize unrotated PyMuPDF coordinates into visual page.rect space when page.rotation != 0
        crop_box, media_box = _normalize_extracted_page_rotation(
            page, raw_lines, images, icons, vectors, crop_box, media_box, suppressed_dup_bboxes
        )

        # Attach clickable PDF URI links and inline underline vectors onto matching TextRuns/TextObjects
        vectors = _attach_links_and_underlines(page, raw_lines, vectors)

        # Extract verified embedded TTF/OTF PDF fonts so Fabric Canvas renders exact PDF typography
        embedded_fonts_data: Dict[str, str] = {}
        try:
            from fontTools.ttLib import TTFont
            seen_fxrefs = set()
            for fx in page.get_fonts(full=True):
                fxref, fext, _, fraw_name = fx[0], str(fx[1] or "").lower(), fx[2], str(fx[3] or "")
                if fxref in seen_fxrefs or fext not in ("ttf", "otf") or not fraw_name:
                    continue
                seen_fxrefs.add(fxref)
                clean_font_key = fraw_name.split("+", 1)[-1].strip()
                if not clean_font_key or len(embedded_fonts_data) >= 24:
                    continue
                _, ext_out, _, fbytes = doc.extract_font(fxref)
                if not fbytes or len(fbytes) > 600_000:
                    continue
                ext_norm = str(ext_out or fext).lower()
                if ext_norm not in ("ttf", "otf"):
                    continue
                tt = TTFont(io.BytesIO(fbytes))
                cmap = tt.getBestCmap() or {}
                printable_ascii = sum(1 for cp in cmap.keys() if 0x20 <= cp <= 0x7E)
                if printable_ascii >= 1:
                    mime_font = "font/otf" if ext_norm == "otf" else "font/ttf"
                    store_key = clean_font_key
                    if store_key in embedded_fonts_data:
                        sub_idx = 2
                        while f"{clean_font_key}__sub{sub_idx}" in embedded_fonts_data:
                            sub_idx += 1
                        store_key = f"{clean_font_key}__sub{sub_idx}"
                    embedded_fonts_data[store_key] = f"data:{mime_font};base64,{base64.b64encode(fbytes).decode('ascii')}"
        except Exception:
            pass

        # Render every extracted icon cleanly to a transparent PNG VisualAsset at exact ico.bbox dimensions (no extra margin shrink)
        if icons:
            for ico in icons:
                if ico.asset_id and ico.asset_id in assets_registry and assets_registry[ico.asset_id].has_alpha:
                    continue
                try:
                    clip_r = pymupdf.Rect(
                        max(0.0, ico.bbox.x),
                        max(0.0, ico.bbox.y),
                        min(pw, ico.bbox.x2),
                        min(ph, ico.bbox.y2),
                    )
                    if clip_r.width < 1.0 or clip_r.height < 1.0:
                        continue
                    target_dpi = max(240, min(360, int(round(48.0 / max(1.0, min(ico.bbox.width, ico.bbox.height)) * 72.0))))
                    pix_ico = page.get_pixmap(clip=clip_r, dpi=target_dpi, alpha=False)
                    arr = np.frombuffer(pix_ico.samples, dtype=np.uint8).reshape(pix_ico.height, pix_ico.width, pix_ico.n).copy()
                    if arr.shape[0] < 4 or arr.shape[1] < 4:
                        continue
                    # Sample 1px outer ring (or padded ring for tiny icons) so solid dark icons never invert to white
                    sample_arr = arr
                    if max(ico.bbox.width, ico.bbox.height) <= 12.0:
                        pad_r = pymupdf.Rect(
                            max(0.0, clip_r.x0 - 1.5),
                            max(0.0, clip_r.y0 - 1.5),
                            min(pw, clip_r.x1 + 1.5),
                            min(ph, clip_r.y1 + 1.5),
                        )
                        pix_pad = page.get_pixmap(clip=pad_r, dpi=target_dpi, alpha=False)
                        sample_arr = np.frombuffer(pix_pad.samples, dtype=np.uint8).reshape(pix_pad.height, pix_pad.width, pix_pad.n)
                    border = np.concatenate([
                        sample_arr[0:1, :].reshape(-1, 3),
                        sample_arr[-1:, :].reshape(-1, 3),
                        sample_arr[:, 0:1].reshape(-1, 3),
                        sample_arr[:, -1:].reshape(-1, 3),
                    ], axis=0)
                    bg_rgb = np.median(border, axis=0).astype(np.float32)
                    dist = np.linalg.norm(arr.astype(np.float32) - bg_rgb, axis=2)
                    if float(np.max(dist)) > 20.0:
                        alpha = np.clip((dist - 16.0) * (255.0 / 26.0), 0, 255).astype(np.uint8)
                        rgba = np.dstack([arr, alpha])
                        from PIL import Image
                        buf_ico = io.BytesIO()
                        Image.fromarray(rgba, mode="RGBA").save(buf_ico, format="PNG")
                        ico_bytes = buf_ico.getvalue()
                        dig = hashlib.sha256(ico_bytes).hexdigest()[:16]
                        aid = f"asset_{dig}"
                        if aid in assets_registry:
                            assets_registry[aid].occurrence_count += 1
                        else:
                            b64_ico = base64.b64encode(ico_bytes).decode("ascii")
                            assets_registry[aid] = VisualAsset(
                                asset_id=aid,
                                digest=dig,
                                mime_type="image/png",
                                data_uri=f"data:image/png;base64,{b64_ico}",
                                natural_width=pix_ico.width,
                                natural_height=pix_ico.height,
                                has_alpha=True,
                                has_soft_mask=False,
                                color_space="RGBA",
                                xres=target_dpi,
                                yres=target_dpi,
                                bpc=8,
                                origin="native",
                                occurrence_count=1,
                            )
                        ico.asset_id = aid
                except Exception:
                    pass

        return {
            "width_pt": pw,
            "height_pt": ph,
            "rotation": int(page.rotation or 0),
            "crop_box": crop_box,
            "media_box": media_box,
            "lines": raw_lines,
            "images": images,
            "icons": icons,
            "vectors": vectors,
            "suppressed_duplicate_bboxes": suppressed_dup_bboxes,
            "embedded_fonts_data": embedded_fonts_data,
            "font_substitutions": font_substitutions,
            "warnings": warnings,
        }
    finally:
        doc.close()


def _extract_page_permissive(
    pdf_bytes: bytes,
    page_index: int,
    assets_registry: Dict[str, VisualAsset],
) -> Dict[str, Any]:
    """Permissive-license extraction using pdfplumber (MIT) + pypdfium2 (Apache 2.0)."""
    import pdfplumber

    lines_out: List[TextObject] = []
    vectors_out: List[VectorObject] = []
    images_out: List[ImageObject] = []
    icons_out: List[IconObject] = []
    font_subs: Dict[str, str] = {}

    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        page = pdf.pages[page_index]
        pw = float(page.width)
        ph = float(page.height)

        chars = page.chars or []
        line_buckets: List[List[Dict[str, Any]]] = []
        for ch in sorted(chars, key=lambda c: (round(float(c.get("top", 0)) / 3.0), float(c.get("x0", 0)))):
            if not line_buckets:
                line_buckets.append([ch])
                continue
            prev = line_buckets[-1][0]
            if abs(float(ch.get("top", 0)) - float(prev.get("top", 0))) <= max(2.5, float(prev.get("size", 10)) * 0.35):
                line_buckets[-1].append(ch)
            else:
                line_buckets.append([ch])

        for idx, bucket in enumerate(line_buckets, start=1):
            bucket.sort(key=lambda c: float(c.get("x0", 0)))
            text_chars: List[str] = []
            prev_x1: Optional[float] = None
            for c in bucket:
                x0 = float(c.get("x0", 0))
                size = float(c.get("size", 10) or 10)
                if prev_x1 is not None and (x0 - prev_x1) > size * 0.22:
                    text_chars.append(" ")
                text_chars.append(c.get("text", ""))
                prev_x1 = float(c.get("x1", x0))

            line_text = "".join(text_chars)
            if not line_text.strip():
                continue

            lx0 = min(float(c.get("x0", 0)) for c in bucket)
            ly0 = min(float(c.get("top", 0)) for c in bucket)
            lx1 = max(float(c.get("x1", 0)) for c in bucket)
            ly1 = max(float(c.get("bottom", 0)) for c in bucket)

            sample = bucket[0]
            orig_font = sample.get("fontname", "")
            fsize = float(sample.get("size", 10) or 10)
            family, weight, fstyle, subs = map_pdf_font_to_web(orig_font)
            if orig_font and subs:
                font_subs[orig_font] = family
            color_hex = int_rgb_to_hex(sample.get("non_stroking_color"))

            bbox = BoundingBox(
                x=lx0,
                y=ly0,
                width=max(1.0, lx1 - lx0),
                height=max(1.0, ly1 - ly0),
            )
            lines_out.append(TextObject(
                id=f"p{page_index}_txt_{idx}",
                role="line",
                text=line_text,
                bbox=bbox,
                z_index=100 + idx,
                style=StyleModel(
                    font_family=family,
                    original_font_name=orig_font,
                    mapped_font_family=family,
                    font_substituted=subs,
                    font_size=round(fsize, 2),
                    font_weight=weight,
                    font_style=fstyle,
                    color=color_hex,
                ),
                provenance=Provenance(
                    origin="native",
                    confidence=0.95,
                    source_engine="pdfplumber",
                    recovery_method="pdfplumber_chars",
                    original_bbox=bbox.model_copy(deep=True),
                    original_text=line_text,
                ),
            ))

        for r_idx, rect in enumerate(page.rects or [], start=1):
            rx0, ry0, rx1, ry1 = float(rect["x0"]), float(rect["top"]), float(rect["x1"]), float(rect["bottom"])
            fill_hex = int_rgb_to_hex(rect.get("non_stroking_color")) if rect.get("fill") else None
            stroke_hex = int_rgb_to_hex(rect.get("stroking_color")) if rect.get("stroke") else None
            bbox = BoundingBox(x=rx0, y=ry0, width=max(0.5, rx1 - rx0), height=max(0.5, ry1 - ry0))
            vectors_out.append(VectorObject(
                id=f"p{page_index}_vec_r{r_idx}",
                shape_type="rect",
                bbox=bbox,
                z_index=10,
                style=StyleModel(fill_color=fill_hex, stroke_color=stroke_hex, stroke_width=float(rect.get("linewidth") or 0.5)),
                provenance=Provenance(origin="native", source_engine="pdfplumber", original_bbox=bbox.model_copy(deep=True)),
            ))

        for l_idx, ln in enumerate(page.lines or [], start=1):
            x0, y0, x1, y1 = float(ln["x0"]), float(ln["top"]), float(ln["x1"]), float(ln["bottom"])
            stroke_hex = int_rgb_to_hex(ln.get("stroking_color"))
            bbox = BoundingBox(x=min(x0, x1), y=min(y0, y1), width=max(0.5, abs(x1 - x0)), height=max(0.5, abs(y1 - y0)))
            vectors_out.append(VectorObject(
                id=f"p{page_index}_vec_l{l_idx}",
                shape_type="line",
                semantic_role="divider",
                bbox=bbox,
                points=[(x0, y0), (x1, y1)],
                z_index=20,
                style=StyleModel(stroke_color=stroke_hex, stroke_width=float(ln.get("linewidth") or 0.75)),
                provenance=Provenance(origin="native", source_engine="pdfplumber", original_bbox=bbox.model_copy(deep=True)),
            ))

    return {
        "width_pt": pw,
        "height_pt": ph,
        "rotation": int(page.rotation or 0),
        "crop_box": BoundingBox(x=0, y=0, width=pw, height=ph),
        "media_box": BoundingBox(x=0, y=0, width=pw, height=ph),
        "lines": lines_out,
        "images": images_out,
        "icons": icons_out,
        "vectors": vectors_out,
        "font_substitutions": font_subs,
        "warnings": [],
    }
