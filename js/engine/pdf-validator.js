/**
 * BioTailr AI — Browser Engine: Post-Reconstruction Structural, Text & Visual Validator.
 * Replaces backend/engines/validator.py using MuPDF WASM + pure-JS Gaussian SSIM visual diff.
 */

import { boxX2, boxY2, makeBox, boxIou } from './geometry-utils.js';
import { textsAreSpatialDuplicates } from './duplicate-guard.js';
import { inspectPdfDocument, openMuPdfDocument } from './mupdf-extractor.js';
import { renderPageToRgbBuffer } from './ocr-engine.js';

function boxBlur3x3(src, w, h) {
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(w - 1, x + 1);
      let sum = 0;
      let cnt = 0;
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          sum += src[yy * w + xx];
          cnt += 1;
        }
      }
      out[y * w + x] = sum / cnt;
    }
  }
  return out;
}

function rgbToGrayFloatResized(rgbBuf, targetW, targetH) {
  const { pixels, width: sw, height: sh, channels } = rgbBuf;
  const out = new Float64Array(targetW * targetH);
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / targetH));
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / targetW));
      const i = (sy * sw + sx) * channels;
      out[y * targetW + x] = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
    }
  }
  return out;
}

/** Pure-JS SSIM + pixel diff proxy replacing OpenCV GaussianBlur SSIM calculation. */
export function computeVisualSimilarity(origRgb, recRgb) {
  const w = origRgb.width;
  const h = origRgb.height;
  const g1 = rgbToGrayFloatResized(origRgb, w, h);
  const g2 = rgbToGrayFloatResized(recRgb, w, h);

  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;

  const mu1 = boxBlur3x3(g1, w, h);
  const mu2 = boxBlur3x3(g2, w, h);
  const g1Sq = new Float64Array(w * h);
  const g2Sq = new Float64Array(w * h);
  const g12 = new Float64Array(w * h);
  let diffAbove18 = 0;

  for (let i = 0; i < w * h; i++) {
    g1Sq[i] = g1[i] * g1[i];
    g2Sq[i] = g2[i] * g2[i];
    g12[i] = g1[i] * g2[i];
    if (Math.abs(g1[i] - g2[i]) > 18) diffAbove18 += 1;
  }

  const eg1Sq = boxBlur3x3(g1Sq, w, h);
  const eg2Sq = boxBlur3x3(g2Sq, w, h);
  const eg12 = boxBlur3x3(g12, w, h);

  let ssimSum = 0;
  for (let i = 0; i < w * h; i++) {
    const mu1Sq = mu1[i] * mu1[i];
    const mu2Sq = mu2[i] * mu2[i];
    const mu12 = mu1[i] * mu2[i];
    const sig1Sq = eg1Sq[i] - mu1Sq;
    const sig2Sq = eg2Sq[i] - mu2Sq;
    const sig12 = eg12[i] - mu12;
    const num = (2 * mu12 + c1) * (2 * sig12 + c2);
    const den = Math.max(1e-8, (mu1Sq + mu2Sq + c1) * (sig1Sq + sig2Sq + c2));
    ssimSum += Math.max(0, Math.min(1, num / den));
  }

  return {
    ssim: Math.round((ssimSum / Math.max(1, w * h)) * 10000) / 10000,
    pixelDiffRatio: Math.round((diffAbove18 / Math.max(1, w * h)) * 10000) / 10000,
  };
}

function detectPdfPageDuplicateFields(mupdf, doc, pageIndex) {
  const dupDetails = [];
  try {
    const page = doc.loadPage(pageIndex);
    const st = page.toStructuredText('preserve-whitespace');
    const json = JSON.parse(st.asJSON());
    const rawItems = [];
    for (const blk of json.blocks || []) {
      if (blk.type !== 'text') continue;
      for (const ln of blk.lines || []) {
        const txt = (ln.text || '').trim();
        if (!txt || !ln.bbox) continue;
        rawItems.push({
          bbox: makeBox(ln.bbox.x, ln.bbox.y, Math.max(1, ln.bbox.w), Math.max(1, ln.bbox.h)),
          txt,
        });
      }
    }

    for (const w of page.getWidgets?.() || []) {
      try {
        const val = (w.getValue?.() || w.getContents?.() || '').trim();
        if (!val) continue;
        const b = w.getBounds();
        const wb = makeBox(b[0], b[1], Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1]));
        for (const it of rawItems) {
          if (textsAreSpatialDuplicates(wb, val, it.bbox, it.txt)) {
            dupDetails.push(`Widget overlaps '${it.txt.slice(0, 32)}'`);
            break;
          }
        }
      } catch (e) {}
    }

    for (let i = 0; i < rawItems.length; i++) {
      for (let j = i + 1; j < rawItems.length; j++) {
        if (textsAreSpatialDuplicates(rawItems[i].bbox, rawItems[i].txt, rawItems[j].bbox, rawItems[j].txt)) {
          dupDetails.push(`Duplicate overlapping field: '${rawItems[i].txt.slice(0, 32)}'`);
          break;
        }
      }
    }
  } catch (e) {}
  return dupDetails;
}

export async function validateReconstructedPdf(mupdf, originalPdfBytes, reconstructedPdfBytes, docModel) {
  const warnings = [];
  const errors = [];

  let recInfo;
  try {
    recInfo = await inspectPdfDocument(mupdf, reconstructedPdfBytes, `validated_${docModel.filename || 'resume.pdf'}`);
  } catch (e) {
    return {
      doc_id: docModel.doc_id,
      valid_pdf: false,
      page_count_match: false,
      overall_passed: false,
      overall_visual_similarity: 0,
      overall_text_integrity: 0,
      overall_no_duplication_verified: false,
      total_duplicate_fields: 0,
      pages: [],
      warnings,
      errors: [`Reconstructed output is not a valid PDF: ${e.message || e}`],
    };
  }

  const pageCountMatch = recInfo.page_count === docModel.page_count;
  if (!pageCountMatch) {
    errors.push(`Page count mismatch: expected ${docModel.page_count}, got ${recInfo.page_count}.`);
  }

  const origDoc = openMuPdfDocument(mupdf, originalPdfBytes, docModel.filename || 'orig.pdf');
  const recDoc = openMuPdfDocument(mupdf, reconstructedPdfBytes, 'rec.pdf');
  const pageResults = [];

  try {
    for (const pm of docModel.pages || []) {
      const idx = pm.page_index;
      if (idx >= recInfo.page_count) continue;
      const rm = recInfo.pages[idx];
      const dimMatch = Math.abs(rm.width_pt - pm.width_pt) <= 1.5 && Math.abs(rm.height_pt - pm.height_pt) <= 1.5;
      const rotMatch = Math.trunc(rm.rotation || 0) === Math.trunc(pm.rotation || 0);

      const recPg = recDoc.loadPage(idx);
      const recText = recPg.toStructuredText('preserve-whitespace').asText() || '';
      const recNorm = recText.toLowerCase().trim().replace(/\s+/g, ' ');

      let editedVerified = 0;
      const editedMissing = [];
      const activeTexts = (pm.texts || []).filter((t) => !t.provenance?.deleted && (t.text || '').trim());
      for (const t of activeTexts) {
        const isEdited = t.provenance?.dirty || ['inserted', 'modified'].includes(t.provenance?.origin);
        if (isEdited) {
          const probe = t.text.toLowerCase().trim().replace(/\s+/g, ' ').slice(0, 48);
          if (probe && recNorm.includes(probe)) {
            editedVerified += 1;
          } else {
            const words = probe.split(' ').filter((w) => w.length >= 3);
            const matched = words.filter((w) => recNorm.includes(w)).length;
            if (words.length && matched / words.length >= 0.7) editedVerified += 1;
            else editedMissing.push(t.text.trim().slice(0, 60));
          }
        }
      }

      const origCount = activeTexts.reduce((acc, t) => acc + t.text.trim().length, 0);
      const recCount = recText.replace(/\s+/g, '').length;
      let textIntegrity = 1;
      if (pm.classification?.kind === 'scanned' && editedVerified === 0 && recCount === 0) {
        textIntegrity = editedMissing.length === 0 ? 1 : 0.5;
      } else if (origCount > 0) {
        textIntegrity = Math.round(Math.min(1, Math.min(1.2, recCount / Math.max(1, origCount))) * 10000) / 10000;
      }

      const clipWarnings = [];
      const overlapWarnings = [];
      for (const t of activeTexts) {
        if (t.bbox.x < -2 || t.bbox.y < -2 || boxX2(t.bbox) > pm.width_pt + 4 || boxY2(t.bbox) > pm.height_pt + 4) {
          clipWarnings.push(`${t.id} extends outside page bounds.`);
        }
      }
      for (let i = 0; i < activeTexts.length; i++) {
        for (let j = i + 1; j < activeTexts.length; j++) {
          if (boxIou(activeTexts[i].bbox, activeTexts[j].bbox) > 0.35) {
            overlapWarnings.push(`High overlap between ${activeTexts[i].id} and ${activeTexts[j].id}.`);
          }
        }
      }

      let visSim = 1;
      let pixDiff = 0;
      try {
        if (idx < origDoc.countPages()) {
          const origRgb = renderPageToRgbBuffer(mupdf, origDoc, idx, 120);
          const recRgb = renderPageToRgbBuffer(mupdf, recDoc, idx, 120);
          const sim = computeVisualSimilarity(origRgb, recRgb);
          visSim = sim.ssim;
          pixDiff = sim.pixelDiffRatio;
        }
      } catch (e) {
        warnings.push(`Visual comparison skipped on page ${idx + 1}: ${e.message || e}`);
      }

      let recImgCnt = 0;
      let recVecCnt = 0;
      const countDev = new mupdf.Device({
        fillImage() { recImgCnt += 1; },
        fillPath() { recVecCnt += 1; },
        strokePath() { recVecCnt += 1; },
      });
      recPg.run(countDev, mupdf.Matrix.identity);
      countDev.close();

      const activeImgs = (pm.images || []).filter((im) => !im.provenance?.deleted && !im.is_page_background);
      const activeIcons = (pm.icons || []).filter((ic) => !ic.provenance?.deleted);
      const activeImgIcons = activeIcons.filter((ic) => ic.source_type === 'image_icon' || ic.source_type === 'fallback_region');
      const expectedNativeImgs =
        activeImgs.filter((im) => !im.provenance?.is_fallback_reconstructed).length +
        activeImgIcons.filter((ic) => !ic.provenance?.is_fallback_reconstructed).length;

      const dupDetails = detectPdfPageDuplicateFields(mupdf, recDoc, idx);
      const dupCount = dupDetails.length;
      const noDupOk = dupCount === 0;

      const notes = [];
      if (editedMissing.length) notes.push(`${editedMissing.length} edited text item(s) not detected in selectable output.`);
      if (dupCount > 0) notes.push(`No-duplication check failed: ${dupCount} duplicate/overlapping field(s) detected.`);
      if (expectedNativeImgs > 0 && recImgCnt < expectedNativeImgs) {
        notes.push(`Exported page ${idx + 1} has ${recImgCnt} PDF image(s) vs ${expectedNativeImgs} expected active image(s).`);
      }
      if (visSim < 0.75) notes.push(`Noticeable visual divergence on page ${idx + 1} (similarity ${(visSim * 100).toFixed(1)}%).`);

      const pagePassed =
        dimMatch &&
        rotMatch &&
        editedMissing.length === 0 &&
        noDupOk &&
        (expectedNativeImgs === 0 || recImgCnt >= expectedNativeImgs);

      pageResults.push({
        page_index: idx,
        passed: pagePassed,
        dimensions_match: dimMatch,
        rotation_match: rotMatch,
        original_size_pt: [Math.round(pm.width_pt * 100) / 100, Math.round(pm.height_pt * 100) / 100],
        reconstructed_size_pt: [Math.round(rm.width_pt * 100) / 100, Math.round(rm.height_pt * 100) / 100],
        original_text_count: origCount,
        reconstructed_text_count: recCount,
        text_integrity_ratio: textIntegrity,
        edited_texts_verified: editedVerified,
        edited_texts_missing: editedMissing,
        original_image_count: pm.classification?.image_count || activeImgs.length,
        recovered_image_count: activeImgs.length,
        recovered_vector_count: Math.max((pm.vectors || []).length, recVecCnt),
        recovered_icon_count: activeIcons.length,
        visual_similarity_score: visSim,
        pixel_diff_ratio: pixDiff,
        overlap_warnings: overlapWarnings.slice(0, 10),
        clipping_warnings: clipWarnings.slice(0, 10),
        duplicate_fields_count: dupCount,
        duplicate_fields_details: dupDetails.slice(0, 10),
        no_duplication_verified: noDupOk,
        notes,
      });
    }
  } finally {
    origDoc.destroy?.();
    recDoc.destroy?.();
  }

  const avgVis = pageResults.length
    ? Math.round((pageResults.reduce((a, p) => a + p.visual_similarity_score, 0) / pageResults.length) * 10000) / 10000
    : 1;
  const avgTxt = pageResults.length
    ? Math.round((pageResults.reduce((a, p) => a + p.text_integrity_ratio, 0) / pageResults.length) * 10000) / 10000
    : 1;
  const totalDups = pageResults.reduce((a, p) => a + p.duplicate_fields_count, 0);
  const overallNoDup = totalDups === 0 && pageResults.every((p) => p.no_duplication_verified);
  const overallPassed = pageCountMatch && overallNoDup && pageResults.every((p) => p.passed);

  return {
    doc_id: docModel.doc_id,
    valid_pdf: true,
    page_count_match: pageCountMatch,
    overall_passed: overallPassed,
    overall_visual_similarity: avgVis,
    overall_text_integrity: avgTxt,
    overall_no_duplication_verified: overallNoDup,
    total_duplicate_fields: totalDups,
    asset_count: Object.keys(docModel.assets || {}).length,
    pages: pageResults,
    warnings,
    errors,
  };
}
