/**
 * BioTailr AI — Reconstruction Service Client & Offline PDF.js Fallback.
 *
 * Primary: Calls /api/pdf/reconstruct, /api/pdf/export, /api/pdf/validate
 * (served via Node server.cjs proxy -> Python FastAPI + PyMuPDF/pdfplumber + RapidOCR + OpenCV).
 *
 * Fallback (when static/GitHub Pages without backend): Uses PDF.js spatial text & geometry
 * extraction (plus Tesseract.js OCR for scanned pages) to construct the exact same
 * DocumentModel schema without converting the resume to an ATS template.
 */

export class ReconstructionClient {
  constructor() {
    this.originalPdfBytes = null;
    this.originalPdfBase64 = null;
    this.backendAvailable = null;
  }

  async checkBackendHealth() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1800);
      const res = await fetch('/api/pdf/health', { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        this.backendAvailable = data.status === 'ok';
        return data;
      }
    } catch (e) {}
    this.backendAvailable = false;
    return null;
  }

  async reconstructPdf(file, onProgress = () => {}) {
    if (!file || (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'))) {
      throw new Error('Only valid PDF files (.pdf) are supported.');
    }
    if (file.size > 50 * 1024 * 1024) {
      throw new Error('PDF file exceeds 50 MB limit.');
    }

    onProgress('Reading original PDF binary...', 10);
    const arrayBuffer = await file.arrayBuffer();
    this.originalPdfBytes = new Uint8Array(arrayBuffer);
    this.originalPdfBase64 = arrayBufferToBase64(arrayBuffer);

    onProgress('Inspecting document & checking native reconstruction engine...', 22);
    const health = await this.checkBackendHealth();

    if (health && health.status === 'ok') {
      onProgress('Running native PDF extraction, OCR check & spatial layout reconstruction...', 48);
      const formData = new FormData();
      formData.append('file', file, file.name);

      const resp = await fetch('/api/pdf/reconstruct', {
        method: 'POST',
        body: formData
      });

      if (!resp.ok) {
        let errDetail = `Reconstruction error (${resp.status})`;
        try {
          const j = await resp.json();
          if (j.detail) errDetail = j.detail;
        } catch (e) {}
        throw new Error(errDetail);
      }

      onProgress('Building editable Document Model...', 88);
      const model = await resp.json();
      onProgress('Reconstruction ready.', 100);
      return { model, originalBytes: this.originalPdfBytes, mode: 'backend' };
    }

    // Fallback: Pure browser PDF.js + Tesseract.js spatial DocumentModel construction
    onProgress('Local backend offline — running browser PDF.js spatial reconstruction...', 40);
    const model = await buildFallbackDocumentModelWithPdfJs(arrayBuffer, file.name, onProgress);
    onProgress('Browser reconstruction ready.', 100);
    return { model, originalBytes: this.originalPdfBytes, mode: 'client_fallback' };
  }

  async exportReconstructedPdf(documentModel) {
    if (!this.backendAvailable) {
      return { ok: false, reason: 'backend_unavailable' };
    }

    const resp = await fetch('/api/pdf/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        document_model: documentModel,
        original_pdf_base64: this.originalPdfBase64,
        include_validation: true
      })
    });

    if (!resp.ok) {
      let detail = `Export failed (${resp.status})`;
      try {
        const j = await resp.json();
        if (j.detail) detail = j.detail;
      } catch (e) {}
      throw new Error(detail);
    }

    const blob = await resp.blob();
    const validationSummary = {
      passed: resp.headers.get('X-BioTailr-Validation-Passed') === 'true',
      noDuplicationVerified: resp.headers.get('X-BioTailr-No-Duplication') !== 'false',
      duplicateFields: parseInt(resp.headers.get('X-BioTailr-Duplicates') || '0', 10),
      visualSimilarity: parseFloat(resp.headers.get('X-BioTailr-Visual-Similarity') || '1'),
      textIntegrity: parseFloat(resp.headers.get('X-BioTailr-Text-Integrity') || '1'),
      engine: resp.headers.get('X-BioTailr-Engine') || documentModel.engine_used,
      warningsCount: parseInt(resp.headers.get('X-BioTailr-Warnings') || '0', 10)
    };
    return { ok: true, blob, validationSummary };
  }

  async validateDocument(documentModel) {
    if (!this.backendAvailable) {
      return null;
    }
    const resp = await fetch('/api/pdf/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        document_model: documentModel,
        original_pdf_base64: this.originalPdfBase64,
        include_validation: true
      })
    });
    if (!resp.ok) {
      throw new Error(`Validation failed (${resp.status})`);
    }
    return await resp.json();
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function buildFallbackDocumentModelWithPdfJs(arrayBuffer, filename, onProgress) {
  if (typeof window.pdfjsLib === 'undefined') {
    throw new Error('PDF.js is not loaded and backend service is unavailable.');
  }

  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
  const pages = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    onProgress(`Reconstructing page ${p} of ${pdf.numPages}...`, 40 + Math.round((p / pdf.numPages) * 45));
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    const pw = viewport.width;
    const ph = viewport.height;
    const content = await page.getTextContent();

    // Group PDF.js items into spatial lines preserving exact x, y, font size
    const items = (content.items || [])
      .filter(it => it.str && it.str.trim().length > 0)
      .map(it => {
        const tx = window.pdfjsLib.Util.transform(viewport.transform, it.transform);
        const fontSize = Math.max(6, Math.hypot(tx[2], tx[3]) || it.height || 10);
        return {
          str: it.str,
          x: tx[4],
          y: tx[5] - fontSize,
          width: Math.max(4, it.width || it.str.length * fontSize * 0.5),
          height: fontSize * 1.2,
          fontSize,
          fontName: it.fontName || 'Helvetica'
        };
      })
      .sort((a, b) => (Math.abs(a.y - b.y) > 3 ? a.y - b.y : a.x - b.x));

    const texts = [];
    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(3, last.fontSize * 0.45) && (it.x - (last.x + last.width)) < it.fontSize * 1.8) {
        const gap = it.x - (last.x + last.width);
        last.str += (gap > it.fontSize * 0.18 ? ' ' : '') + it.str;
        last.width = Math.max(last.width, (it.x + it.width) - last.x);
      } else {
        lines.push({ ...it });
      }
    }

    const isScanned = lines.length < 4;
    let scannedBgUri = null;
    if (isScanned) {
      const renderVp = page.getViewport({ scale: 2.0 });
      const cvs = document.createElement('canvas');
      cvs.width = renderVp.width;
      cvs.height = renderVp.height;
      await page.render({ canvasContext: cvs.getContext('2d'), viewport: renderVp }).promise;
      scannedBgUri = cvs.toDataURL('image/png');

      if (typeof window.Tesseract !== 'undefined') {
        onProgress(`Running browser OCR on scanned page ${p}...`, 75);
        const ocrRes = await window.Tesseract.recognize(cvs, 'eng');
        (ocrRes.data?.lines || []).forEach((ln, idx) => {
          const txt = (ln.text || '').trim();
          if (!txt) return;
          const b = ln.bbox;
          texts.push({
            id: `p${p - 1}_ocr_${idx + 1}`,
            kind: 'text',
            role: 'paragraph',
            text: txt,
            bbox: { x: b.x0 / 2.0, y: b.y0 / 2.0, width: Math.max(10, (b.x1 - b.x0) / 2.0), height: Math.max(8, (b.y1 - b.y0) / 2.0) },
            rotation: 0,
            z_index: 120 + idx,
            reading_order: idx + 1,
            column_index: 0,
            editable: true,
            style: { font_family: 'Helvetica', font_size: Math.max(7, ((b.y1 - b.y0) / 2.0) * 0.78), font_weight: 'normal', font_style: 'normal', color: '#000000', align: 'left', line_height: 1.25 },
            runs: [],
            provenance: { origin: 'ocr', confidence: (ln.confidence || 75) / 100, low_confidence: (ln.confidence || 75) < 72, source_engine: 'tesseract_js', ocr_engine: 'tesseract_js', original_bbox: { x: b.x0 / 2.0, y: b.y0 / 2.0, width: Math.max(10, (b.x1 - b.x0) / 2.0), height: Math.max(8, (b.y1 - b.y0) / 2.0) }, original_text: txt, dirty: false, deleted: false }
          });
        });
      }
    } else {
      lines.forEach((ln, idx) => {
        const box = { x: ln.x, y: ln.y, width: ln.width, height: ln.height };
        texts.push({
          id: `p${p - 1}_txt_${idx + 1}`,
          kind: 'text',
          role: 'paragraph',
          text: ln.str,
          bbox: box,
          rotation: 0,
          z_index: 100 + idx,
          reading_order: idx + 1,
          column_index: 0,
          editable: true,
          style: { font_family: 'Helvetica', font_size: Math.round(ln.fontSize * 10) / 10, font_weight: 'normal', font_style: 'normal', color: '#000000', align: 'left', line_height: 1.25 },
          runs: [],
          provenance: { origin: 'native', confidence: 1.0, low_confidence: false, source_engine: 'pdfjs_fallback', original_bbox: { ...box }, original_text: ln.str, dirty: false, deleted: false }
        });
      });
    }

    pages.push({
      page_index: p - 1,
      width_pt: pw,
      height_pt: ph,
      rotation: page.rotate || 0,
      background_color: '#FFFFFF',
      scanned_background_uri: scannedBgUri,
      classification: {
        kind: isScanned ? 'scanned' : 'born_digital',
        strategy: isScanned ? 'ocr_full_page' : 'native_only',
        native_char_count: lines.reduce((acc, l) => acc + l.str.length, 0),
        native_word_count: lines.reduce((acc, l) => acc + l.str.split(/\s+/).length, 0),
        ocr_required: isScanned,
        notes: ['Reconstructed via browser PDF.js fallback (start node server.cjs for full PyMuPDF + RapidOCR + OpenCV pipeline).']
      },
      columns: [{ x: 0, y: 0, width: pw, height: ph }],
      texts,
      images: [],
      vectors: [],
      tables: [],
      groups: [],
      warnings: []
    });
  }

  return {
    doc_id: `local_${Date.now().toString(36)}`,
    filename,
    file_size_bytes: arrayBuffer.byteLength,
    sha256: '',
    page_count: pdf.numPages,
    engine_used: 'pdfjs_fallback',
    ocr_engine_used: null,
    created_at: new Date().toISOString(),
    pages,
    font_substitutions: {},
    warnings: ['Python reconstruction service offline; using client-side PDF.js fallback.']
  };
}
