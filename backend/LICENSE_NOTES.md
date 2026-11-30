# Dependency & Licensing Audit — BioTailr AI PDF Reconstruction Engine

## 1. Core PDF Processing & Reconstruction

| Dependency | Version | License | Commercial / SaaS Implication | Role in BioTailr |
|---|---|---|---|---|
| **PyMuPDF (`pymupdf`)** | `1.28.2` | **GNU AGPLv3** / Commercial | Requires open-sourcing the full networked service under AGPLv3 OR purchasing a commercial OEM license from Artifex for closed-source SaaS. | Primary native extraction (`get_text("rawdict")`, `get_drawings()`, `get_image_info()`) & selective PDF reconstruction (`apply_redactions()`, `insert_textbox()`). Enabled by default for local/AGPL mode; configurable via `BIOTAILR_PDF_ENGINE`. |
| **pdfplumber** | `0.11.5` | **MIT** | Permissive; commercial-safe. | Permissive extraction fallback (`BIOTAILR_PDF_ENGINE=permissive`) and geometric table/character analysis. |
| **pdfminer.six** | `20231228` | **MIT** | Permissive; commercial-safe. | Underlying PDF stream/font parser for `pdfplumber`. |
| **pypdfium2** | `5.12.1` | **Apache 2.0 / BSD-3-Clause** | Permissive; commercial-safe. | Permissive PDF rasterizer for OCR & visual validation when PyMuPDF is disabled. |
| **pypdf** | `6.16.2` | **BSD-3-Clause** | Permissive; commercial-safe. | Permissive PDF page merging & stream preservation fallback. |
| **ReportLab** | `4.0.9` | **BSD** | Permissive; commercial-safe. | Permissive vector/text overlay PDF generation fallback. |

## 2. OCR & Computer Vision

| Dependency | Version | License | Commercial / SaaS Implication | Role in BioTailr |
|---|---|---|---|---|
| **PaddleOCR / PP-StructureV3** | Optional | **Apache 2.0** | Permissive; commercial-safe. Note: full `paddlepaddle` + `paddlex` pulls `opencv-contrib-python` and ~1GB runtime/models. | Supported as an optional primary OCR adapter when installed in the Python environment. |
| **RapidOCR (`rapidocr-onnxruntime`)** | `1.4.4` | **Apache 2.0** | Permissive; commercial-safe. Runs official PaddleOCR PP-OCRv4 models via ONNX Runtime without PaddlePaddle C++ bloat. | Active local CPU OCR engine for scanned pages, mixed-content image regions, and garbled-font recovery. |
| **ONNX Runtime (`onnxruntime`)** | `1.32.0` | **MIT** | Permissive; commercial-safe. | Inference runtime for RapidOCR. |
| **OpenCV (`opencv-python-headless`)** | `5.0.0.93` | **Apache 2.0** | Permissive; commercial-safe. | Deskewing, contrast normalization, background sampling, line/shape/table heuristics, and visual SSIM/diff validation. |

## 3. Frontend & Web API

| Dependency | Version | License | Commercial / SaaS Implication | Role in BioTailr |
|---|---|---|---|---|
| **PDF.js** | `3.11.174` | **Apache 2.0** | Permissive; commercial-safe. | Browser-side original PDF rendering and offline fallback parsing. |
| **Fabric.js** | `6.x` | **MIT** | Permissive; commercial-safe. | Interactive object-level canvas editing synchronized with `DocumentModel`. |
| **FastAPI / Pydantic / Uvicorn** | `0.115` / `2.14` / `0.32` | **MIT / BSD** | Permissive; commercial-safe. | Local HTTP microservice for PDF inspection, extraction, OCR, reconstruction, and validation. |
| **fontTools** | `4.63.0` | **MIT** | Permissive; commercial-safe. | Embedded font metric and style inspection. |

## Switching to Strictly Permissive Mode

Set environment variable `BIOTAILR_PDF_ENGINE=permissive` before starting the server to disable PyMuPDF (`AGPLv3`) completely and route all inspection, extraction, rasterization, and selective overlay export through `pdfplumber` + `pypdfium2` + `pypdf` + `reportlab` (MIT/BSD/Apache 2.0 only).
