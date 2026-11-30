/**
 * BioTailr AI — Dedicated Web Worker for MuPDF WASM + OCR + Export + Validation + Page Tools.
 * Registers self.onmessage synchronously at startup and lazily loads MuPDF WASM on demand
 * so early messages are never dropped during WASM compilation.
 */

import { processPdfBytesToModel } from '../engine/pipeline.js';
import { reconstructPdfBytes } from '../engine/pdf-reconstructor.js';
import { validateReconstructedPdf } from '../engine/pdf-validator.js';
import * as pdfTools from '../engine/pdf-tools.js';

let mupdfPromise = null;
async function getMuPdf() {
  if (!mupdfPromise) {
    mupdfPromise = import('mupdf');
  }
  return await mupdfPromise;
}

const activeControllers = new Map();

self.onmessage = async (event) => {
  const { id, action, payload } = event.data || {};
  if (action === 'cancel') {
    const ctrl = activeControllers.get(payload?.targetId);
    if (ctrl) ctrl.abort();
    return;
  }

  const controller = new AbortController();
  activeControllers.set(id, controller);
  const postProgress = (message, percent) => {
    self.postMessage({ id, type: 'progress', message, percent });
  };

  try {
    let result;
    const transfer = [];

    if (action === 'health') {
      const mupdf = await getMuPdf();
      result = {
        status: 'ok',
        pdf_engine: mupdf ? 'mupdf_wasm' : 'unavailable',
        ocr_available: true,
        ocr_engine: 'tesseract_js_wasm',
      };
    } else if (action === 'reconstruct') {
      const mupdf = await getMuPdf();
      const pdfBytes = new Uint8Array(payload.pdfBytes);
      result = await processPdfBytesToModel(mupdf, pdfBytes, payload.filename, {
        ocrLang: payload.ocrLang || 'eng',
        password: payload.password || null,
        onProgress: postProgress,
        signal: controller.signal,
      });
    } else if (action === 'export') {
      const mupdf = await getMuPdf();
      const origBytes = new Uint8Array(payload.originalBytes);
      const { pdfBytes, warnings } = await reconstructPdfBytes(mupdf, origBytes, payload.documentModel);
      let validation = null;
      if (payload.includeValidation !== false) {
        validation = await validateReconstructedPdf(mupdf, origBytes, pdfBytes, payload.documentModel);
      }
      transfer.push(pdfBytes.buffer);
      result = { pdfBytes: pdfBytes.buffer, warnings, validation };
    } else if (action === 'validate') {
      const mupdf = await getMuPdf();
      const origBytes = new Uint8Array(payload.originalBytes);
      const { pdfBytes } = await reconstructPdfBytes(mupdf, origBytes, payload.documentModel);
      result = await validateReconstructedPdf(mupdf, origBytes, pdfBytes, payload.documentModel);
    } else if (action === 'thumbnail') {
      const mupdf = await getMuPdf();
      result = pdfTools.renderThumbnailPng(mupdf, new Uint8Array(payload.pdfBytes), payload.pageIndex, payload.widthPx || 160);
    } else if (action === 'search') {
      const mupdf = await getMuPdf();
      result = pdfTools.searchPdfText(mupdf, new Uint8Array(payload.pdfBytes), payload.query);
    } else if (action === 'pageToPng') {
      const mupdf = await getMuPdf();
      const png = pdfTools.pdfPageToPngBytes(mupdf, new Uint8Array(payload.pdfBytes), payload.pageIndex, payload.dpi || 200);
      transfer.push(png.buffer);
      result = { pngBytes: png.buffer };
    } else if (action === 'rotatePage') {
      const out = await pdfTools.rotatePageBytes(new Uint8Array(payload.pdfBytes), payload.pageIndex, payload.deltaDeg);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'deletePage') {
      const out = await pdfTools.deletePageBytes(new Uint8Array(payload.pdfBytes), payload.pageIndex);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'duplicatePage') {
      const out = await pdfTools.duplicatePageBytes(new Uint8Array(payload.pdfBytes), payload.pageIndex);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'reorderPages') {
      const out = await pdfTools.reorderPagesBytes(new Uint8Array(payload.pdfBytes), payload.order);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'extractPages') {
      const out = await pdfTools.extractPagesBytes(new Uint8Array(payload.pdfBytes), payload.indices);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'mergePdfs') {
      const out = await pdfTools.mergePdfBytes(payload.pdfBuffers.map((b) => new Uint8Array(b)));
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'cropResizePage') {
      const out = await pdfTools.cropOrResizePageBytes(new Uint8Array(payload.pdfBytes), payload.pageIndex, payload.opts);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'imagesToPdf') {
      const out = await pdfTools.imagesToPdfBytes(payload.imageBuffers.map((b) => new Uint8Array(b)));
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'compressPdf') {
      const mupdf = await getMuPdf();
      const out = pdfTools.compressPdfBytes(mupdf, new Uint8Array(payload.pdfBytes));
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else if (action === 'updateMetadata') {
      const out = await pdfTools.updatePdfMetadata(new Uint8Array(payload.pdfBytes), payload.metadata);
      transfer.push(out.buffer);
      result = { pdfBytes: out.buffer };
    } else {
      throw new Error(`Unknown worker action: ${action}`);
    }

    self.postMessage({ id, type: 'result', result }, transfer);
  } catch (err) {
    self.postMessage({
      id,
      type: 'error',
      error: { message: err?.message || String(err), code: err?.code || 'WORKER_ERROR', name: err?.name || 'Error' },
    });
  } finally {
    activeControllers.delete(id);
  }
};
