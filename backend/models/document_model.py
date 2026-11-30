"""
Authoritative Custom Document Model for Native-First PDF Reconstruction.

Unified Coordinate System:
- Units: PDF points (1 pt = 1/72 inch).
- Origin: Top-left of the visual (post-rotation) page bounding box.
- X increases rightward; Y increases downward.
- Coordinates are completely invariant to UI zoom, viewport size, and DPR.

Separates reusable visual assets (DocumentModel.assets) from per-page
occurrences (ImageObject / IconObject referencing asset_id) so repeated logos
and icons are never duplicated unnecessarily while every occurrence remains
independently editable.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, Field


ObjectOrigin = Literal["native", "ocr", "reconstructed", "inserted", "modified"]
PageKind = Literal["born_digital", "scanned", "mixed", "empty"]
ProcessingStrategy = Literal["native_only", "ocr_full_page", "hybrid_native_plus_ocr"]

ImageSemanticRole = Literal[
    "profile_photo",
    "company_logo",
    "institution_logo",
    "image_icon",
    "qr_code",
    "decorative_image",
    "embedded_photo",
    "background_image",
    "unknown",
]

IconSourceType = Literal["font_icon", "vector_cluster", "image_icon", "fallback_region"]

VectorSemanticRole = Literal[
    "divider",
    "background_panel",
    "shape",
    "decorative",
    "table_rule",
    "vector_graphic",
    "unknown",
]

RelationshipType = Literal[
    "icon_to_text",
    "logo_to_company",
    "photo_to_header",
    "divider_to_section",
    "image_to_caption",
]


class BoundingBox(BaseModel):
    """Axis-aligned bounding box in top-left PDF points (72 DPI)."""

    x: float
    y: float
    width: float
    height: float

    @property
    def x2(self) -> float:
        return self.x + max(0.0, self.width)

    @property
    def y2(self) -> float:
        return self.y + max(0.0, self.height)

    @property
    def area(self) -> float:
        return max(0.0, self.width) * max(0.0, self.height)

    def to_tuple(self) -> tuple[float, float, float, float]:
        return (self.x, self.y, self.x2, self.y2)

    def iou(self, other: "BoundingBox") -> float:
        ix1 = max(self.x, other.x)
        iy1 = max(self.y, other.y)
        ix2 = min(self.x2, other.x2)
        iy2 = min(self.y2, other.y2)
        iw = max(0.0, ix2 - ix1)
        ih = max(0.0, iy2 - iy1)
        inter = iw * ih
        if inter <= 0:
            return 0.0
        union = self.area + other.area - inter
        return inter / union if union > 0 else 0.0

    def intersection_ratio_of_self(self, other: "BoundingBox") -> float:
        if self.area <= 0:
            return 0.0
        ix1 = max(self.x, other.x)
        iy1 = max(self.y, other.y)
        ix2 = min(self.x2, other.x2)
        iy2 = min(self.y2, other.y2)
        inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
        return inter / self.area


class StyleModel(BaseModel):
    font_family: str = "Helvetica"
    original_font_name: str = ""
    mapped_font_family: str = "Helvetica"
    font_substituted: bool = False
    font_size: float = 10.0
    font_weight: Literal["normal", "bold"] = "normal"
    font_style: Literal["normal", "italic"] = "normal"
    color: str = "#000000"
    fill_color: Optional[str] = None
    stroke_color: Optional[str] = None
    stroke_width: float = 0.0
    opacity: float = 1.0
    align: Literal["left", "center", "right", "justify"] = "left"
    line_height: float = 1.25
    underline: bool = False
    linethrough: bool = False
    char_spacing: Optional[int] = None
    link_uri: Optional[str] = None


class Provenance(BaseModel):
    origin: ObjectOrigin = "native"
    confidence: float = 1.0
    low_confidence: bool = False
    source_engine: str = "pymupdf"
    recovery_method: str = "native_pdf"
    pdf_xref: Optional[int] = None
    mask_xref: Optional[int] = None
    original_bbox: Optional[BoundingBox] = None
    original_text: Optional[str] = None
    ocr_engine: Optional[str] = None
    resolution_dpi: Optional[int] = None
    is_fallback_reconstructed: bool = False
    notes: List[str] = Field(default_factory=list)
    dirty: bool = False
    deleted: bool = False


class VisualAsset(BaseModel):
    """Deduplicated binary visual asset referenced by one or more page occurrences."""

    asset_id: str
    digest: str
    mime_type: str = "image/png"
    data_uri: str
    natural_width: int = 0
    natural_height: int = 0
    has_alpha: bool = False
    has_soft_mask: bool = False
    color_space: str = ""
    xres: int = 72
    yres: int = 72
    bpc: int = 8
    source_xref: Optional[int] = None
    mask_xref: Optional[int] = None
    origin: ObjectOrigin = "native"
    occurrence_count: int = 1


class VectorSubpath(BaseModel):
    """Individual vector subpath (local coordinates relative to parent bbox top-left)."""

    svg_path: str
    fill_color: Optional[str] = None
    stroke_color: Optional[str] = None
    stroke_width: float = 0.0
    opacity: float = 1.0
    even_odd: bool = False
    dashes: Optional[str] = None
    commands: List[List[Any]] = Field(default_factory=list)


class TextRun(BaseModel):
    id: str
    text: str
    bbox: BoundingBox
    style: StyleModel = Field(default_factory=StyleModel)
    baseline_y: Optional[float] = None
    direction: tuple[float, float] = (1.0, 0.0)


class TextObject(BaseModel):
    id: str
    kind: Literal["text"] = "text"
    role: Literal["heading", "paragraph", "bullet", "label", "caption", "table_text", "line"] = "paragraph"
    text: str
    bbox: BoundingBox
    rotation: float = 0.0
    z_index: int = 100
    reading_order: int = 0
    column_index: int = 0
    group_id: Optional[str] = None
    editable: bool = True
    locked: bool = False
    alt_text: Optional[str] = None
    comment: Optional[str] = None
    style: StyleModel = Field(default_factory=StyleModel)
    runs: List[TextRun] = Field(default_factory=list)
    provenance: Provenance = Field(default_factory=Provenance)


class ImageObject(BaseModel):
    id: str
    kind: Literal["image"] = "image"
    asset_id: Optional[str] = None
    semantic_role: ImageSemanticRole = "unknown"
    bbox: BoundingBox
    rotation: float = 0.0
    transform: List[float] = Field(default_factory=lambda: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0])
    crop_box: Optional[BoundingBox] = None
    z_index: int = 20
    group_id: Optional[str] = None
    editable: bool = True
    locked: bool = False
    alt_text: Optional[str] = None
    comment: Optional[str] = None
    is_page_background: bool = False
    is_profile_photo: bool = False
    has_alpha: bool = False
    has_soft_mask: bool = False
    color_space: str = ""
    mime_type: str = "image/png"
    data_uri: str = ""
    natural_width: int = 0
    natural_height: int = 0
    opacity: float = 1.0
    provenance: Provenance = Field(default_factory=Provenance)


class IconObject(BaseModel):
    """Independently editable icon recovered from icon font glyphs, vector clusters, images, or OpenCV fallback."""

    id: str
    kind: Literal["icon"] = "icon"
    source_type: IconSourceType = "vector_cluster"
    bbox: BoundingBox
    rotation: float = 0.0
    z_index: int = 60
    group_id: Optional[str] = None
    editable: bool = True
    locked: bool = False
    alt_text: Optional[str] = None
    comment: Optional[str] = None
    svg_path: Optional[str] = None
    subpaths: List[VectorSubpath] = Field(default_factory=list)
    asset_id: Optional[str] = None
    data_uri: str = ""
    original_font: Optional[str] = None
    original_char: Optional[str] = None
    paired_text_id: Optional[str] = None
    style: StyleModel = Field(default_factory=StyleModel)
    provenance: Provenance = Field(default_factory=Provenance)


class VectorObject(BaseModel):
    id: str
    kind: Literal["vector"] = "vector"
    shape_type: Literal["rect", "line", "circle", "path"] = "rect"
    semantic_role: VectorSemanticRole = "shape"
    bbox: BoundingBox
    rotation: float = 0.0
    z_index: int = 10
    group_id: Optional[str] = None
    editable: bool = True
    locked: bool = False
    alt_text: Optional[str] = None
    comment: Optional[str] = None
    points: List[tuple[float, float]] = Field(default_factory=list)
    svg_path: Optional[str] = None
    subpaths: List[VectorSubpath] = Field(default_factory=list)
    dashes: Optional[str] = None
    even_odd: bool = False
    clip_bbox: Optional[BoundingBox] = None
    style: StyleModel = Field(default_factory=StyleModel)
    provenance: Provenance = Field(default_factory=Provenance)


class TableCell(BaseModel):
    id: str
    row: int
    col: int
    row_span: int = 1
    col_span: int = 1
    bbox: BoundingBox
    text: str = ""
    text_object_ids: List[str] = Field(default_factory=list)
    fill_color: Optional[str] = None
    border_color: Optional[str] = "#333333"


class TableObject(BaseModel):
    id: str
    kind: Literal["table"] = "table"
    bbox: BoundingBox
    rows: int
    cols: int
    z_index: int = 50
    editable: bool = True
    cells: List[TableCell] = Field(default_factory=list)
    provenance: Provenance = Field(default_factory=Provenance)


class GroupObject(BaseModel):
    id: str
    kind: Literal["group"] = "group"
    group_type: Literal["column", "section", "header", "card", "composite_graphic", "user_group"] = "section"
    label: str = ""
    bbox: BoundingBox
    column_index: int = 0
    reading_order: int = 0
    child_ids: List[str] = Field(default_factory=list)


class ObjectRelationship(BaseModel):
    id: str
    rel_type: RelationshipType
    source_id: str
    target_id: str
    confidence: float = 1.0


class PageClassification(BaseModel):
    kind: PageKind
    strategy: ProcessingStrategy
    native_char_count: int = 0
    native_word_count: int = 0
    native_text_coverage: float = 0.0
    text_block_density: int = 0
    text_spatial_spread: float = 0.0
    image_count: int = 0
    image_coverage: float = 0.0
    vector_count: int = 0
    icon_count: int = 0
    embedded_font_count: int = 0
    embedded_fonts: List[str] = Field(default_factory=list)
    garbled_text_ratio: float = 0.0
    skew_angle_deg: float = 0.0
    ocr_required: bool = False
    ocr_regions_count: int = 0
    fallback_visual_regions_count: int = 0
    notes: List[str] = Field(default_factory=list)


class PageModel(BaseModel):
    page_index: int
    width_pt: float
    height_pt: float
    rotation: int = 0
    crop_box: Optional[BoundingBox] = None
    media_box: Optional[BoundingBox] = None
    background_color: str = "#FFFFFF"
    scanned_background_uri: Optional[str] = None
    classification: PageClassification
    columns: List[BoundingBox] = Field(default_factory=list)
    texts: List[TextObject] = Field(default_factory=list)
    images: List[ImageObject] = Field(default_factory=list)
    icons: List[IconObject] = Field(default_factory=list)
    vectors: List[VectorObject] = Field(default_factory=list)
    tables: List[TableObject] = Field(default_factory=list)
    groups: List[GroupObject] = Field(default_factory=list)
    relationships: List[ObjectRelationship] = Field(default_factory=list)
    suppressed_duplicate_bboxes: List[BoundingBox] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)


class DocumentModel(BaseModel):
    doc_id: str
    filename: str
    file_size_bytes: int
    sha256: str
    page_count: int
    engine_used: str
    ocr_engine_used: Optional[str] = None
    created_at: str
    assets: Dict[str, VisualAsset] = Field(default_factory=dict)
    embedded_fonts_data: Dict[str, str] = Field(default_factory=dict)
    pages: List[PageModel] = Field(default_factory=list)
    font_substitutions: Dict[str, str] = Field(default_factory=dict)
    warnings: List[str] = Field(default_factory=list)


class PageValidationResult(BaseModel):
    page_index: int
    passed: bool
    dimensions_match: bool
    rotation_match: bool
    original_size_pt: tuple[float, float]
    reconstructed_size_pt: tuple[float, float]
    original_text_count: int
    reconstructed_text_count: int
    text_integrity_ratio: float
    edited_texts_verified: int
    edited_texts_missing: List[str] = Field(default_factory=list)
    original_image_count: int = 0
    recovered_image_count: int = 0
    masked_image_count: int = 0
    original_vector_count: int = 0
    recovered_vector_count: int = 0
    recovered_icon_count: int = 0
    visual_similarity_score: float = 1.0
    pixel_diff_ratio: float = 0.0
    overlap_warnings: List[str] = Field(default_factory=list)
    clipping_warnings: List[str] = Field(default_factory=list)
    duplicate_fields_count: int = 0
    duplicate_fields_details: List[str] = Field(default_factory=list)
    no_duplication_verified: bool = True
    notes: List[str] = Field(default_factory=list)


class ValidationReport(BaseModel):
    doc_id: str
    valid_pdf: bool
    page_count_match: bool
    overall_passed: bool
    overall_visual_similarity: float
    overall_text_integrity: float
    overall_no_duplication_verified: bool = True
    total_duplicate_fields: int = 0
    asset_count: int = 0
    pages: List[PageValidationResult] = Field(default_factory=list)
    warnings: List[str] = Field(default_factory=list)
    errors: List[str] = Field(default_factory=list)


def texts_are_spatial_duplicates(
    b_a: BoundingBox,
    txt_a: str,
    b_b: BoundingBox,
    txt_b: str,
) -> bool:
    """
    Source- and geometry-aware check deciding whether two text items occupy the
    same region with identical or near-identical content (never deleting
    legitimate repeated strings in distinct locations).
    """
    ta = " ".join((txt_a or "").lower().split())
    tb = " ".join((txt_b or "").lower().split())
    if not ta or not tb:
        return False

    ix1 = max(b_a.x, b_b.x)
    iy1 = max(b_a.y, b_b.y)
    ix2 = min(b_a.x2, b_b.x2)
    iy2 = min(b_a.y2, b_b.y2)
    if ix2 <= ix1 or iy2 <= iy1:
        return False

    y_ov = (iy2 - iy1) / max(1.0, min(b_a.height, b_b.height))
    x_ov = (ix2 - ix1) / max(1.0, min(b_a.width, b_b.width))
    cy_diff = abs((b_a.y + b_a.y2) / 2.0 - (b_b.y + b_b.y2) / 2.0)

    if y_ov < 0.28 or x_ov < 0.45 or cy_diff > max(6.5, max(b_a.height, b_b.height) * 0.68):
        return False

    if ta == tb:
        return True

    from rapidfuzz import fuzz
    if fuzz.ratio(ta, tb) >= 88:
        return True
    if min(len(ta), len(tb)) >= 3 and (ta in tb or tb in ta) and x_ov >= 0.65 and y_ov >= 0.35:
        return True
    if fuzz.partial_ratio(ta, tb) >= 92 and x_ov >= 0.60 and y_ov >= 0.40:
        return True
    return False


# ─── Coordinate Conversion Helpers ────────────────────────────────────────────

def pt_to_px(val_pt: float, dpi: float = 150.0) -> float:
    return val_pt * (dpi / 72.0)


def px_to_pt(val_px: float, dpi: float = 150.0) -> float:
    return val_px * (72.0 / dpi)


def ocr_quad_to_bbox_pt(quad: List[List[float]], dpi: float = 200.0) -> BoundingBox:
    xs = [float(pt[0]) for pt in quad]
    ys = [float(pt[1]) for pt in quad]
    x1 = px_to_pt(min(xs), dpi)
    y1 = px_to_pt(min(ys), dpi)
    x2 = px_to_pt(max(xs), dpi)
    y2 = px_to_pt(max(ys), dpi)
    return BoundingBox(x=x1, y=y1, width=max(1.0, x2 - x1), height=max(1.0, y2 - y1))
