/**
 * BioTailr AI — 100% Browser-Only Reconstruction Client (Zero Backend APIs).
 *
 * Delegates all PDF inspection, native extraction, selective OCR, layout
 * reconstruction, selective MuPDF redaction + pdf-lib export, structural/SSIM
 * validation, and page management to the dedicated Web Worker (`pdfWorkerClient`),
 * and persists recent projects locally via IndexedDB (`storage-manager.js`).
 */

import { pdfWorkerClient } from './workers/pdf-worker-client.js';
import {
  saveProjectToIndexedDb,
  listSavedProjects,
  loadProjectFromIndexedDb,
  getMostRecentProject,
  deleteProjectFromIndexedDb,
  getStorageStats,
  clearAllLocalData,
} from './storage-manager.js';

export class ReconstructionClient {
  constructor() {
    this.originalPdfBytes = null;
    this.lastFilename = 'document.pdf';
    this.lastPassword = null;
    this.backendAvailable = true; // Browser WASM + Worker engine is always available locally
    this._activeAbort = null;
  }

  async checkBackendHealth() {
    return await pdfWorkerClient.runTask('health');
  }

  cancelActiveTask() {
    if (this._activeAbort) {
      this._activeAbort.abort();
      this._activeAbort = null;
    }
  }

  async reconstructPdf(file, onProgress = () => {}, options = {}) {
    if (!file || (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'))) {
      throw new Error('Only valid PDF files (.pdf) are supported.');
    }
    if (file.size > 50 * 1024 * 1024) {
      throw new Error('PDF file exceeds 50 MB limit.');
    }

    onProgress('Reading original PDF binary...', 10);
    const arrayBuffer = await file.arrayBuffer();
    return await this.reconstructFromBytes(new Uint8Array(arrayBuffer), file.name, onProgress, options);
  }

  async reconstructFromBytes(pdfBytes, filename = 'resume.pdf', onProgress = () => {}, options = {}) {
    this.originalPdfBytes = pdfBytes instanceof Uint8Array ? new Uint8Array(pdfBytes) : new Uint8Array(pdfBytes);
    this.lastFilename = filename;
    this.lastPassword = options.password || null;

    this.cancelActiveTask();
    const controller = new AbortController();
    this._activeAbort = controller;

    try {
      const workerBuf = this.originalPdfBytes.slice().buffer;
      onProgress('Initializing browser MuPDF WASM engine...', 15);
      const model = await pdfWorkerClient.runTask(
        'reconstruct',
        {
          pdfBytes: workerBuf,
          filename,
          ocrLang: options.ocrLang || (typeof localStorage !== 'undefined' ? localStorage.getItem('biotailr_ocr_lang') : null) || 'eng',
          password: this.lastPassword,
        },
        {
          onProgress,
          transfer: [workerBuf],
          signal: controller.signal,
        }
      );

      // Persist project locally in IndexedDB (privacy-preserving)
      await saveProjectToIndexedDb({
        docId: model.doc_id,
        filename: model.filename,
        originalBytes: this.originalPdfBytes,
        documentModel: model,
      });

      onProgress('Browser reconstruction ready.', 100);
      return { model, originalBytes: this.originalPdfBytes, mode: 'browser_wasm' };
    } finally {
      if (this._activeAbort === controller) this._activeAbort = null;
    }
  }

  async saveCurrentModel(documentModel) {
    if (!documentModel || !this.originalPdfBytes) return null;
    return await saveProjectToIndexedDb({
      docId: documentModel.doc_id,
      filename: documentModel.filename || this.lastFilename,
      originalBytes: this.originalPdfBytes,
      documentModel,
    });
  }

  async exportReconstructedPdf(documentModel, { includeValidation = true, pageIndices = null } = {}) {
    if (!this.originalPdfBytes) {
      throw new Error('Original PDF bytes are missing. Please upload or restore a document.');
    }

    const origCopy = this.originalPdfBytes.slice().buffer;
    const res = await pdfWorkerClient.runTask(
      'export',
      {
        originalBytes: origCopy,
        documentModel,
        includeValidation,
      },
      { transfer: [origCopy] }
    );

    let outBytes = new Uint8Array(res.pdfBytes);
    if (Array.isArray(pageIndices) && pageIndices.length > 0) {
      const splitCopy = outBytes.slice().buffer;
      const splitRes = await pdfWorkerClient.runTask(
        'extractPages',
        { pdfBytes: splitCopy, indices: pageIndices },
        { transfer: [splitCopy] }
      );
      outBytes = new Uint8Array(splitRes.pdfBytes);
    }

    const blob = new Blob([outBytes], { type: 'application/pdf' });
    const v = res.validation;
    const validationSummary = v
      ? {
          passed: Boolean(v.overall_passed),
          noDuplicationVerified: Boolean(v.overall_no_duplication_verified),
          duplicateFields: Number(v.total_duplicate_fields || 0),
          visualSimilarity: Number(v.overall_visual_similarity || 1),
          textIntegrity: Number(v.overall_text_integrity || 1),
          engine: documentModel.engine_used || 'mupdf_wasm',
          warningsCount: (v.warnings || []).length + (res.warnings || []).length,
          report: v,
        }
      : null;

    return { ok: true, blob, pdfBytes: outBytes, validationSummary };
  }

  async validateDocument(documentModel) {
    if (!this.originalPdfBytes || !documentModel) return null;
    const origCopy = this.originalPdfBytes.slice().buffer;
    return await pdfWorkerClient.runTask(
      'validate',
      {
        originalBytes: origCopy,
        documentModel,
      },
      { transfer: [origCopy] }
    );
  }

  // ─── Page & Document Manipulation Tools (100% Browser-Side) ──────────────

  async getPageThumbnail(pageIndex, widthPx = 160) {
    if (!this.originalPdfBytes) return null;
    const copy = this.originalPdfBytes.slice().buffer;
    return await pdfWorkerClient.runTask('thumbnail', { pdfBytes: copy, pageIndex, widthPx }, { transfer: [copy] });
  }

  async searchPdf(query) {
    if (!this.originalPdfBytes) return [];
    const copy = this.originalPdfBytes.slice().buffer;
    return await pdfWorkerClient.runTask('search', { pdfBytes: copy, query }, { transfer: [copy] });
  }

  async exportPageAsPng(pageIndex, dpi = 200) {
    if (!this.originalPdfBytes) return null;
    const copy = this.originalPdfBytes.slice().buffer;
    const res = await pdfWorkerClient.runTask('pageToPng', { pdfBytes: copy, pageIndex, dpi }, { transfer: [copy] });
    return new Blob([new Uint8Array(res.pngBytes)], { type: 'image/png' });
  }

  async mutatePagesAndReconstruct(action, payload, onProgress = () => {}) {
    if (!this.originalPdfBytes) throw new Error('No active PDF loaded.');
    const copy = this.originalPdfBytes.slice().buffer;
    const res = await pdfWorkerClient.runTask(action, { pdfBytes: copy, ...payload }, { transfer: [copy] });
    const nextBytes = new Uint8Array(res.pdfBytes);
    return await this.reconstructFromBytes(nextBytes, this.lastFilename, onProgress, { password: this.lastPassword });
  }

  async mergeAdditionalFiles(files, onProgress = () => {}) {
    const buffers = [];
    if (this.originalPdfBytes) buffers.push(this.originalPdfBytes.slice().buffer);
    for (const f of files) {
      const ab = await f.arrayBuffer();
      buffers.push(ab);
    }
    const res = await pdfWorkerClient.runTask('mergePdfs', { pdfBuffers: buffers }, { transfer: [...buffers] });
    const nextBytes = new Uint8Array(res.pdfBytes);
    const mergedName = this.lastFilename ? this.lastFilename.replace(/\.pdf$/i, '_Merged.pdf') : 'Merged_Document.pdf';
    return await this.reconstructFromBytes(nextBytes, mergedName, onProgress);
  }

  async imagesToPdfAndLoad(imageFiles, onProgress = () => {}) {
    const buffers = [];
    for (const f of imageFiles) buffers.push(await f.arrayBuffer());
    const res = await pdfWorkerClient.runTask('imagesToPdf', { imageBuffers: buffers }, { transfer: [...buffers] });
    const nextBytes = new Uint8Array(res.pdfBytes);
    return await this.reconstructFromBytes(nextBytes, 'Images_Document.pdf', onProgress);
  }

  async compressCurrentPdf() {
    if (!this.originalPdfBytes) return null;
    const copy = this.originalPdfBytes.slice().buffer;
    const res = await pdfWorkerClient.runTask('compressPdf', { pdfBytes: copy }, { transfer: [copy] });
    return new Uint8Array(res.pdfBytes);
  }

  async updateMetadata(metadata) {
    if (!this.originalPdfBytes) return null;
    const copy = this.originalPdfBytes.slice().buffer;
    const res = await pdfWorkerClient.runTask('updateMetadata', { pdfBytes: copy, metadata }, { transfer: [copy] });
    this.originalPdfBytes = new Uint8Array(res.pdfBytes);
    return this.originalPdfBytes;
  }

  // ─── Local IndexedDB Project Persistence ─────────────────────────────────

  listSavedProjects() {
    return listSavedProjects();
  }

  loadSavedProject(docId) {
    return loadProjectFromIndexedDb(docId);
  }

  getMostRecentProject() {
    return getMostRecentProject();
  }

  deleteSavedProject(docId) {
    return deleteProjectFromIndexedDb(docId);
  }

  getStorageStats() {
    return getStorageStats();
  }

  clearAllLocalData() {
    return clearAllLocalData();
  }
}
