"""
BioTailr AI — Native-First PDF Reconstruction & Selective Export FastAPI Microservice.

Endpoints:
  GET  /api/pdf/health
  POST /api/pdf/reconstruct   (upload PDF -> inspect, extract, OCR, spatial layout -> DocumentModel)
  POST /api/pdf/export        (DocumentModel -> selective PDF reconstruction -> validated PDF bytes)
  POST /api/pdf/validate      (validate current DocumentModel export against original PDF)
"""

from __future__ import annotations

import base64
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from backend.engines.inspector import get_preferred_pdf_engine, inspect_pdf_document
from backend.engines.layout_reconstructor import reconstruct_page_layout
from backend.engines.native_extractor import extract_native_page
from backend.engines.ocr_engine import run_ocr_recovery
from backend.engines.reconstructor import reconstruct_pdf_bytes
from backend.engines.validator import validate_reconstructed_pdf, verify_and_reconcile_model_no_duplicates
from backend.engines.visual_fallback import recover_visual_elements_fallback
from backend.models.document_model import DocumentModel, PageModel, VisualAsset


app = FastAPI(
    title="BioTailr Native PDF Reconstruction Engine",
    version="1.0.0",
    description="Native-first PDF inspection, spatial layout reconstruction, selective OCR, and object-level PDF export.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory bounded session store keeping original PDF bytes untouched & recoverable
_DOCUMENT_STORE: Dict[str, Dict[str, Any]] = {}
_MAX_STORED_DOCS = 24


def _store_original_pdf(doc_id: str, pdf_bytes: bytes, filename: str) -> None:
    if len(_DOCUMENT_STORE) >= _MAX_STORED_DOCS:
        oldest_key = min(_DOCUMENT_STORE.keys(), key=lambda k: _DOCUMENT_STORE[k]["ts"])
        _DOCUMENT_STORE.pop(oldest_key, None)
    _DOCUMENT_STORE[doc_id] = {
        "bytes": pdf_bytes,
        "filename": filename,
        "ts": time.time(),
    }


class ExportRequest(BaseModel):
    document_model: DocumentModel
    original_pdf_base64: Optional[str] = None
    include_validation: bool = True


@app.get("/api/pdf/health")
def health_check() -> Dict[str, Any]:
    engine = get_preferred_pdf_engine()
    ocr_available = False
    ocr_engine = "none"
    try:
        import paddleocr  # noqa: F401
        ocr_available = True
        ocr_engine = "paddleocr"
    except Exception:
        try:
            import rapidocr_onnxruntime  # noqa: F401
            ocr_available = True
            ocr_engine = "rapidocr_onnxruntime"
        except Exception:
            pass
    return {
        "status": "ok",
        "pdf_engine": engine,
        "ocr_available": ocr_available,
        "ocr_engine": ocr_engine,
        "stored_docs": len(_DOCUMENT_STORE),
    }


def process_pdf_bytes_to_model(pdf_bytes: bytes, filename: str = "resume.pdf") -> DocumentModel:
    """Core reusable pipeline: Inspect -> Native Extract -> Selective OCR -> Spatial Reconstruct."""
    inspection = inspect_pdf_document(pdf_bytes, filename)
    engine = inspection["engine"]
    doc_id = uuid.uuid4().hex[:16]
    _store_original_pdf(doc_id, pdf_bytes, filename)

    pages: List[PageModel] = []
    assets_registry: Dict[str, VisualAsset] = {}
    all_embedded_fonts: Dict[str, str] = {}
    all_font_subs: Dict[str, str] = {}
    all_warnings: List[str] = list(inspection.get("warnings", []))
    ocr_engine_used: Optional[str] = None

    for page_meta in inspection["pages"]:
        p_idx = page_meta["page_index"]
        cls = page_meta["classification"]

        native_data = extract_native_page(pdf_bytes, p_idx, engine=engine, assets_registry=assets_registry)
        all_font_subs.update(native_data.get("font_substitutions", {}))
        for fk, fv in (native_data.get("embedded_fonts_data") or {}).items():
            if fk not in all_embedded_fonts and len(all_embedded_fonts) < 24:
                all_embedded_fonts[fk] = fv

        ocr_data = run_ocr_recovery(
            pdf_bytes=pdf_bytes,
            page_index=p_idx,
            native_lines=native_data["lines"],
            strategy=cls.strategy,
            engine=engine,
        )
        if ocr_data.get("ocr_engine"):
            ocr_engine_used = ocr_data["ocr_engine"]
        cls.skew_angle_deg = float(ocr_data.get("skew_angle_deg", 0.0))

        # Localized OpenCV visual recovery fallback for unrecovered photos/logos/icons/dividers on scanned/mixed pages
        all_images = list(native_data["images"])
        all_icons = list(native_data.get("icons", []))
        all_vectors = list(native_data["vectors"])
        fallback_warnings: List[str] = []

        if cls.strategy in ("ocr_full_page", "hybrid_native_plus_ocr"):
            fb_data = recover_visual_elements_fallback(
                pdf_bytes=pdf_bytes,
                page_index=p_idx,
                strategy=cls.strategy,
                width_pt=native_data["width_pt"],
                height_pt=native_data["height_pt"],
                existing_texts=native_data["lines"] + ocr_data["ocr_lines"],
                existing_images=all_images,
                existing_icons=all_icons,
                existing_vectors=all_vectors,
                assets_registry=assets_registry,
                engine=engine,
            )
            all_images.extend(fb_data["images"])
            all_icons.extend(fb_data["icons"])
            all_vectors.extend(fb_data["vectors"])
            fallback_warnings = fb_data.get("warnings", [])
            cls.fallback_visual_regions_count = (
                len(fb_data["images"]) + len(fb_data["icons"]) + len(fb_data["vectors"])
            )

        combined_warnings = (
            list(native_data.get("warnings", []))
            + list(ocr_data.get("warnings", []))
            + fallback_warnings
        )
        all_warnings.extend(combined_warnings)

        page_model = reconstruct_page_layout(
            page_index=p_idx,
            width_pt=native_data["width_pt"],
            height_pt=native_data["height_pt"],
            rotation=native_data["rotation"],
            classification=cls,
            native_lines=native_data["lines"],
            ocr_lines=ocr_data["ocr_lines"],
            images=all_images,
            vectors=all_vectors,
            icons=all_icons,
            crop_box=native_data.get("crop_box"),
            media_box=native_data.get("media_box"),
            scanned_background_uri=ocr_data.get("scanned_background_uri"),
            suppressed_duplicate_bboxes=native_data.get("suppressed_duplicate_bboxes", []),
            warnings=combined_warnings,
        )
        pages.append(page_model)

    doc_model = DocumentModel(
        doc_id=doc_id,
        filename=filename,
        file_size_bytes=len(pdf_bytes),
        sha256=inspection["sha256"],
        page_count=inspection["page_count"],
        engine_used=engine,
        ocr_engine_used=ocr_engine_used,
        created_at=datetime.now(timezone.utc).isoformat(),
        assets=assets_registry,
        embedded_fonts_data=all_embedded_fonts,
        pages=pages,
        font_substitutions=all_font_subs,
        warnings=all_warnings,
    )
    # Second-pass verification: guarantee DocumentModel has zero overlapping duplicate fields
    verify_and_reconcile_model_no_duplicates(doc_model)
    return doc_model


@app.post("/api/pdf/reconstruct")
async def reconstruct_uploaded_pdf(file: UploadFile = File(...)) -> JSONResponse:
    filename = file.filename or "uploaded_resume.pdf"
    pdf_bytes = await file.read()
    try:
        doc_model = process_pdf_bytes_to_model(pdf_bytes, filename)
        return JSONResponse(content=doc_model.model_dump())
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve)) from ve
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"PDF reconstruction failed: {exc}") from exc


def _resolve_original_bytes(req: ExportRequest) -> bytes:
    stored = _DOCUMENT_STORE.get(req.document_model.doc_id)
    if stored and stored.get("bytes"):
        return stored["bytes"]
    if req.original_pdf_base64:
        try:
            raw = req.original_pdf_base64.split(",", 1)[-1]
            return base64.b64decode(raw)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid original_pdf_base64 payload: {exc}") from exc
    raise HTTPException(
        status_code=404,
        detail="Original PDF session expired or missing. Please re-upload or pass original_pdf_base64.",
    )


@app.post("/api/pdf/export")
async def export_reconstructed_pdf(req: ExportRequest) -> Response:
    orig_bytes = _resolve_original_bytes(req)
    out_bytes, rec_warnings = reconstruct_pdf_bytes(orig_bytes, req.document_model)

    validation = None
    if req.include_validation:
        validation = validate_reconstructed_pdf(orig_bytes, out_bytes, req.document_model)

    safe_name = (req.document_model.filename or "Reconstructed_Resume.pdf").replace('"', "")
    if not safe_name.lower().endswith(".pdf"):
        safe_name += ".pdf"

    headers = {
        "Content-Disposition": f'attachment; filename="{safe_name}"',
        "X-BioTailr-Engine": req.document_model.engine_used,
        "X-BioTailr-Warnings": str(len(rec_warnings)),
    }
    if validation is not None:
        headers["X-BioTailr-Validation-Passed"] = str(validation.overall_passed).lower()
        headers["X-BioTailr-Visual-Similarity"] = str(validation.overall_visual_similarity)
        headers["X-BioTailr-Text-Integrity"] = str(validation.overall_text_integrity)
        headers["X-BioTailr-Duplicates"] = str(validation.total_duplicate_fields)
        headers["X-BioTailr-No-Duplication"] = str(validation.overall_no_duplication_verified).lower()

    return Response(content=out_bytes, media_type="application/pdf", headers=headers)


@app.post("/api/pdf/validate")
async def validate_pdf_edits(req: ExportRequest) -> JSONResponse:
    orig_bytes = _resolve_original_bytes(req)
    out_bytes, rec_warnings = reconstruct_pdf_bytes(orig_bytes, req.document_model)
    report = validate_reconstructed_pdf(orig_bytes, out_bytes, req.document_model)
    payload = report.model_dump()
    payload["reconstruction_warnings"] = rec_warnings
    return JSONResponse(content=payload)
