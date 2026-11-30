/**
 * BioTailr AI — Browser Engine: Full Native-First PDF Reconstruction Pipeline.
 * Orchestrates Inspect -> Native Extract -> Selective OCR -> Visual Fallback ->
 * Spatial Layout Reconstruction -> Duplicate Reconciliation inside Web Worker / browser.
 */

import { inspectPdfDocument, openMuPdfDocument, extractNativePage } from './mupdf-extractor.js';
import { runOcrRecovery, recoverVisualElementsFallback } from './ocr-engine.js';
import { reconstructPageLayout } from './layout-reconstructor.js';
import { verifyAndReconcileModelNoDuplicates } from './duplicate-guard.js';

export async function processPdfBytesToModel(mupdf, pdfBytes, filename = 'resume.pdf', options = {}) {
  const { ocrLang = 'eng', password = null, onProgress = () => {}, signal = null } = options;

  onProgress('Inspecting PDF structure & classifying pages...', 18);
  const inspection = await inspectPdfDocument(mupdf, pdfBytes, filename, password);
  const doc = openMuPdfDocument(mupdf, pdfBytes, filename, password);
  const docId = `local_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  const pages = [];
  const assetsRegistry = {};
  const allEmbeddedFonts = {};
  const allFontSubs = {};
  const allWarnings = [...(inspection.warnings || [])];
  let ocrEngineUsed = null;

  try {
    const totalPages = inspection.page_count;
    for (let idx = 0; idx < totalPages; idx++) {
      if (signal?.aborted) throw new DOMException('Reconstruction cancelled', 'AbortError');
      const pageMeta = inspection.pages[idx];
      const cls = pageMeta.classification;
      const basePct = 25 + Math.round((idx / Math.max(1, totalPages)) * 60);

      onProgress(`Extracting page ${idx + 1} of ${totalPages}...`, basePct);
      const nativeData = await extractNativePage(mupdf, doc, idx, assetsRegistry);
      Object.assign(allFontSubs, nativeData.font_substitutions || {});
      for (const [fk, fv] of Object.entries(nativeData.embedded_fonts_data || {})) {
        if (!(fk in allEmbeddedFonts) && Object.keys(allEmbeddedFonts).length < 24) {
          allEmbeddedFonts[fk] = fv;
        }
      }

      let ocrData = { ocrLines: [], ocrEngine: null, skewAngleDeg: 0, scannedBackgroundUri: null, warnings: [] };
      if (cls.strategy !== 'native_only') {
        onProgress(`Running browser OCR on page ${idx + 1} (${ocrLang})...`, basePct + 12);
        ocrData = await runOcrRecovery({
          mupdf,
          doc,
          pageIndex: idx,
          nativeLines: nativeData.lines,
          strategy: cls.strategy,
          lang: ocrLang,
          dpi: 240,
          onProgress,
          signal,
        });
        if (ocrData.ocrEngine) ocrEngineUsed = ocrData.ocrEngine;
        cls.skew_angle_deg = ocrData.skewAngleDeg || 0;
      }

      const allImages = [...nativeData.images];
      const allIcons = [...(nativeData.icons || [])];
      const allVectors = [...nativeData.vectors];
      let fbWarnings = [];

      if (cls.strategy === 'ocr_full_page' || cls.strategy === 'hybrid_native_plus_ocr') {
        onProgress(`Recovering visual graphics on page ${idx + 1}...`, basePct + 20);
        const fbData = await recoverVisualElementsFallback({
          mupdf,
          doc,
          pageIndex: idx,
          strategy: cls.strategy,
          widthPt: nativeData.width_pt,
          heightPt: nativeData.height_pt,
          existingTexts: [...nativeData.lines, ...ocrData.ocrLines],
          existingImages: allImages,
          existingIcons: allIcons,
          existingVectors: allVectors,
          assetsRegistry,
          dpi: 240,
        });
        allImages.push(...fbData.images);
        allIcons.push(...fbData.icons);
        allVectors.push(...fbData.vectors);
        fbWarnings = fbData.warnings || [];
        cls.fallback_visual_regions_count = fbData.images.length + fbData.icons.length + fbData.vectors.length;
      }

      const combinedWarnings = [...(nativeData.warnings || []), ...(ocrData.warnings || []), ...fbWarnings];
      allWarnings.push(...combinedWarnings);

      const pageModel = reconstructPageLayout({
        pageIndex: idx,
        widthPt: nativeData.width_pt,
        heightPt: nativeData.height_pt,
        rotation: nativeData.rotation,
        classification: cls,
        nativeLines: nativeData.lines,
        ocrLines: ocrData.ocrLines,
        images: allImages,
        vectors: allVectors,
        icons: allIcons,
        cropBox: nativeData.crop_box,
        mediaBox: nativeData.media_box,
        scannedBackgroundUri: ocrData.scannedBackgroundUri,
        suppressedDuplicateBboxes: nativeData.suppressed_duplicate_bboxes || [],
        warnings: combinedWarnings,
      });
      pages.push(pageModel);
    }
  } finally {
    doc.destroy?.();
  }

  const docModel = {
    doc_id: docId,
    filename,
    file_size_bytes: pdfBytes.length,
    sha256: inspection.sha256,
    page_count: inspection.page_count,
    engine_used: 'mupdf_wasm',
    ocr_engine_used: ocrEngineUsed,
    created_at: new Date().toISOString(),
    metadata: inspection.metadata || {},
    assets: assetsRegistry,
    embedded_fonts_data: allEmbeddedFonts,
    pages,
    font_substitutions: allFontSubs,
    warnings: allWarnings,
  };

  verifyAndReconcileModelNoDuplicates(docModel);
  onProgress('Editable Document Model ready.', 98);
  return docModel;
}
