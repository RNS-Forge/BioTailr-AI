/**
 * BioTailr AI — Browser Engine: Selective PDF Reconstruction & Export Engine.
 * Replaces backend/engines/reconstructor.py using:
 *   1. MuPDF WASM 3 isolated redaction passes (images, line-art, text/widgets/links)
 *   2. pdf-lib + @pdf-lib/fontkit Z-index sorted emission (vectors, cropped images, icons, mixed runs, wrapped text)
 *   3. MuPDF WASM clickable link attachment + lossless compression save
 */

import { PDFDocument, StandardFonts, LineCapStyle, rgb, degrees } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import {
  base64ToUint8,
  boxArea,
  boxIou,
  boxX2,
  boxY2,
  boxesIntersect,
  coverageRatio,
  hexToRgb01,
  makeBox,
} from './geometry-utils.js';
import { openMuPdfDocument } from './mupdf-extractor.js';
import { renderPageToRgbBuffer } from './ocr-engine.js';

function bboxChanged(a, b, tol = 0.8) {
  if (!a || !b) return true;
  return (
    Math.abs(a.x - b.x) > tol ||
    Math.abs(a.y - b.y) > tol ||
    Math.abs(a.width - b.width) > tol ||
    Math.abs(a.height - b.height) > tol
  );
}

function isObjModified(obj) {
  const prov = obj.provenance || {};
  if (prov.dirty || prov.deleted || prov.origin === 'inserted' || prov.origin === 'modified') return true;
  if (prov.original_bbox && bboxChanged(prov.original_bbox, obj.bbox)) return true;
  return false;
}

function textIsModified(t) {
  if (isObjModified(t)) return true;
  const prov = t.provenance || {};
  if (prov.original_text != null && t.text !== prov.original_text) return true;
  return false;
}

function resolveAssetBytes(obj, docModel) {
  if (obj.data_uri) return base64ToUint8(obj.data_uri);
  if (obj.asset_id && docModel.assets?.[obj.asset_id]?.data_uri) {
    return base64ToUint8(docModel.assets[obj.asset_id].data_uri);
  }
  return null;
}

function sampleLocalBgRgb01(rgbBuf, bboxPt, dpi = 150) {
  if (!rgbBuf) return [1, 1, 1];
  const { pixels, width: w, height: h, channels } = rgbBuf;
  const scale = dpi / 72;
  const x1 = Math.max(0, Math.min(w - 1, Math.trunc(bboxPt.x * scale)));
  const y1 = Math.max(0, Math.min(h - 1, Math.trunc(bboxPt.y * scale)));
  const x2 = Math.max(x1 + 1, Math.min(w, Math.trunc(boxX2(bboxPt) * scale)));
  const y2 = Math.max(y1 + 1, Math.min(h, Math.trunc(boxY2(bboxPt) * scale)));

  const rs = [];
  const gs = [];
  const bs = [];
  const addPx = (x, y) => {
    const i = (y * w + x) * channels;
    rs.push(pixels[i]);
    gs.push(pixels[i + 1]);
    bs.push(pixels[i + 2]);
  };
  for (let x = x1; x < x2; x += 2) {
    addPx(x, y1);
    addPx(x, y2 - 1);
  }
  for (let y = y1; y < y2; y += 2) {
    addPx(x1, y);
    addPx(x2 - 1, y);
  }
  if (!rs.length) return [1, 1, 1];
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = Math.floor(rs.length / 2);
  return [rs[mid] / 255, gs[mid] / 255, bs[mid] / 255];
}

function cropAndRotateImagePng(mupdf, imgBytes, cropBox, rotationDeg = 0) {
  if (!cropBox && !rotationDeg) return imgBytes;
  try {
    const im = new mupdf.Image(imgBytes);
    let pix = im.toPixmap();
    if (!pix.getColorSpace()?.isRGB()) {
      pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, pix.getAlpha() > 0);
    }
    const w = pix.getWidth();
    const h = pix.getHeight();
    const n = pix.getNumberOfComponents();
    const hasAlpha = pix.getAlpha() > 0;
    const src = pix.getPixels();

    let x0 = 0;
    let y0 = 0;
    let cw = w;
    let ch = h;
    if (cropBox) {
      const fx = Math.max(0, Math.min(0.95, cropBox.x || 0));
      const fy = Math.max(0, Math.min(0.95, cropBox.y || 0));
      const fw = Math.max(0.05, Math.min(1 - fx, cropBox.width || 1));
      const fh = Math.max(0.05, Math.min(1 - fy, cropBox.height || 1));
      x0 = Math.trunc(fx * w);
      y0 = Math.trunc(fy * h);
      cw = Math.max(2, Math.trunc(fw * w));
      ch = Math.max(2, Math.trunc(fh * h));
    }

    const out = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, cw, ch], hasAlpha);
    const dst = out.getPixels();
    for (let y = 0; y < ch; y++) {
      const sy = Math.min(h - 1, y0 + y);
      for (let x = 0; x < cw; x++) {
        const sx = Math.min(w - 1, x0 + x);
        const si = (sy * w + sx) * n;
        const di = (y * cw + x) * n;
        for (let k = 0; k < n; k++) dst[di + k] = src[si + k];
      }
    }
    return out.asPNG();
  } catch (e) {
    return imgBytes;
  }
}

function mapStyleToStandardFontKey(style = {}) {
  const fam = (style.font_family || style.mapped_font_family || 'Helvetica').toLowerCase();
  const bold = style.font_weight === 'bold';
  const italic = style.font_style === 'italic';

  if (fam.includes('courier') || fam.includes('mono') || fam.includes('consolas') || fam.includes('jetbrains')) {
    if (bold && italic) return StandardFonts.CourierBoldOblique;
    if (bold) return StandardFonts.CourierBold;
    if (italic) return StandardFonts.CourierOblique;
    return StandardFonts.Courier;
  }
  if (fam.includes('times') || fam.includes('georgia') || fam.includes('garamond') || fam.includes('cambria') || fam.includes('lora') || fam.includes('merriweather') || fam.includes('serif')) {
    if (bold && italic) return StandardFonts.TimesRomanBoldItalic;
    if (bold) return StandardFonts.TimesRomanBold;
    if (italic) return StandardFonts.TimesRomanItalic;
    return StandardFonts.TimesRoman;
  }
  if (bold && italic) return StandardFonts.HelveticaBoldOblique;
  if (bold) return StandardFonts.HelveticaBold;
  if (italic) return StandardFonts.HelveticaOblique;
  return StandardFonts.Helvetica;
}

/** Map unencodable non-WinAnsi glyphs to WinAnsi-safe equivalents if StandardFont fails. */
function makeWinAnsiSafe(text, pdfFont) {
  try {
    pdfFont.encodeText(text);
    return text;
  } catch (e) {
    const map = {
      '▪': '•',
      '▫': '•',
      '●': '•',
      '○': 'o',
      '■': '•',
      '□': '•',
      '‣': '•',
      '⁃': '-',
      '✓': '*',
      '✔': '*',
      '★': '*',
      '→': '->',
      '←': '<-',
      '≥': '>=',
      '≤': '<=',
      '−': '-',
    };
    let out = '';
    for (const ch of text) {
      const rep = map[ch] || ch;
      try {
        pdfFont.encodeText(rep);
        out += rep;
      } catch (_err) {
        out += ' ';
      }
    }
    return out;
  }
}

/** Convert visual top-left coordinate (xVis, yVis) on rotated pdf-lib page to unrotated bottom-left pdf-lib coords. */
function visPointToPdfLib(pg, xVis, yVis) {
  const { width: mw, height: mh } = pg.getSize();
  const rot = ((pg.getRotation().angle % 360) + 360) % 360;
  if (rot === 90) return { x: yVis, y: xVis };
  if (rot === 180) return { x: mw - xVis, y: yVis };
  if (rot === 270) return { x: mw - yVis, y: mh - xVis };
  return { x: xVis, y: mh - yVis };
}

function wrapTextLines(text, font, fontSize, maxWidth) {
  const rawParagraphs = (text || '').split('\n');
  const wrapped = [];
  for (const para of rawParagraphs) {
    if (!para) {
      wrapped.push('');
      continue;
    }
    const words = para.split(/(\s+)/);
    let current = '';
    for (const tok of words) {
      const candidate = current + tok;
      let w = 0;
      try {
        w = font.widthOfTextAtSize(makeWinAnsiSafe(candidate, font), fontSize);
      } catch (e) {
        w = candidate.length * fontSize * 0.52;
      }
      if (w > maxWidth && current.trim().length > 0) {
        wrapped.push(current.trimEnd());
        current = tok.trimStart();
      } else {
        current = candidate;
      }
    }
    wrapped.push(current);
  }
  return wrapped;
}

function scaleLocalSvgPath(svgPath, sx, sy) {
  if (!svgPath) return '';
  const tokens = svgPath.match(/[MmLlHhVvCcSsQqTtZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) || [];
  let i = 0;
  let cmd = '';
  const out = [];
  const isNum = (t) => !(t.length === 1 && /[a-zA-Z]/.test(t));
  while (i < tokens.length) {
    if (!isNum(tokens[i])) {
      cmd = tokens[i++];
      out.push(cmd);
      continue;
    }
    if (cmd === 'H' || cmd === 'h') {
      out.push((Number.parseFloat(tokens[i++]) * sx).toFixed(3));
    } else if (cmd === 'V' || cmd === 'v') {
      out.push((Number.parseFloat(tokens[i++]) * sy).toFixed(3));
    } else if (i + 1 < tokens.length && isNum(tokens[i + 1])) {
      out.push((Number.parseFloat(tokens[i++]) * sx).toFixed(3));
      out.push((Number.parseFloat(tokens[i++]) * sy).toFixed(3));
    } else {
      out.push(tokens[i++]);
    }
  }
  return out.join(' ');
}

/**
 * Reconstruct edited PDF bytes cleanly in the browser using:
 *   - MuPDF WASM isolated redaction passes
 *   - pdf-lib Z-index sorted emission pass
 *   - MuPDF WASM link & compression finalization pass
 */
export async function reconstructPdfBytes(mupdf, originalPdfBytes, docModel) {
  const warnings = [];
  const doc = openMuPdfDocument(mupdf, originalPdfBytes, docModel.filename || 'resume.pdf').asPDF();
  const pageOverlays = new Map();
  const pageLinksQueue = new Map();

  // STAGE 1: MuPDF WASM Redactions (Pass 1 Images -> Pass 2 Vectors -> Pass 3 Text & Widgets)
  try {
    for (const pageModel of docModel.pages || []) {
      const pIdx = pageModel.page_index;
      if (pIdx >= doc.countPages()) continue;
      const page = doc.loadPage(pIdx);
      const isScanned = pageModel.classification?.kind === 'scanned';

      const modifiedTexts = (pageModel.texts || []).filter(textIsModified);
      const modifiedImages = (pageModel.images || []).filter(
        (im) => !im.is_page_background && (isObjModified(im) || im.crop_box != null)
      );
      const modifiedIcons = (pageModel.icons || []).filter(isObjModified);
      const modifiedVectors = (pageModel.vectors || []).filter(isObjModified);
      const suppressedDups = pageModel.suppressed_duplicate_bboxes || [];

      if (
        !modifiedTexts.length &&
        !modifiedImages.length &&
        !modifiedIcons.length &&
        !modifiedVectors.length &&
        !suppressedDups.length
      ) {
        continue;
      }

      const modTextIds = new Set(modifiedTexts.map((t) => t.id));
      const modImgIds = new Set(modifiedImages.map((i) => i.id));
      const modIcoIds = new Set(modifiedIcons.map((i) => i.id));
      const modVecIds = new Set(modifiedVectors.map((v) => v.id));

      const emitTexts = new Map(modifiedTexts.map((t) => [t.id, t]));
      if (suppressedDups.length) {
        for (const db of suppressedDups) {
          for (const t of pageModel.texts || []) {
            if (!t.provenance?.deleted && boxIou(db, t.bbox) > 0.15) {
              emitTexts.set(t.id, t);
            }
          }
        }
      }
      const emitImages = new Map(modifiedImages.map((im) => [im.id, im]));
      const emitIcons = new Map(modifiedIcons.map((ic) => [ic.id, ic]));
      const emitVectors = new Map(modifiedVectors.map((v) => [v.id, v]));

      const vecPad = (obj, origB) => {
        let sw = Number(obj.style?.stroke_width || 0);
        for (const sp of obj.subpaths || []) sw = Math.max(sw, Number(sp.stroke_width || 0));
        if (Math.max(origB.width, origB.height) <= 72) return Math.max(4.5, sw + 2.5);
        return Math.max(0.8, sw * 0.75 + 0.5);
      };

      const vecRedactBoxes = [];
      for (const v of modifiedVectors) {
        const ob = v.provenance?.original_bbox;
        if (ob && v.provenance?.origin !== 'inserted' && !v.provenance?.is_fallback_reconstructed) {
          const pv = vecPad(v, ob);
          vecRedactBoxes.push(makeBox(ob.x - pv, ob.y - pv, ob.width + 2 * pv, ob.height + 2 * pv));
        }
      }
      for (const ic of modifiedIcons) {
        const ob = ic.provenance?.original_bbox;
        if (ic.source_type === 'vector_cluster' && ob && ic.provenance?.origin !== 'inserted') {
          const pv = vecPad(ic, ob);
          vecRedactBoxes.push(makeBox(ob.x - pv, ob.y - pv, ob.width + 2 * pv, ob.height + 2 * pv));
        }
      }

      const imgRedactBoxes = [
        ...modifiedImages
          .filter((im) => im.provenance?.original_bbox && im.provenance?.origin !== 'inserted' && !im.provenance?.is_fallback_reconstructed)
          .map((im) => im.provenance.original_bbox),
        ...modifiedIcons
          .filter((ic) => ic.source_type === 'image_icon' && ic.provenance?.original_bbox && ic.provenance?.origin !== 'inserted')
          .map((ic) => ic.provenance.original_bbox),
      ];

      const activeOverlayEdited = [...modifiedVectors, ...modifiedImages, ...modifiedIcons].filter(
        (o) => !o.provenance?.deleted && !o.is_page_background
      );

      for (const v of pageModel.vectors || []) {
        if (modVecIds.has(v.id) || v.provenance?.deleted) continue;
        if (
          vecRedactBoxes.some((vb) => coverageRatio(v.bbox, vb) >= 0.75) ||
          activeOverlayEdited.some((m) => (v.z_index ?? 20) >= (m.z_index ?? 20) && boxesIntersect(v.bbox, m.bbox))
        ) {
          emitVectors.set(v.id, v);
        }
      }
      for (const ic of pageModel.icons || []) {
        if (modIcoIds.has(ic.id) || ic.provenance?.deleted) continue;
        const covVec = ic.source_type === 'vector_cluster' && vecRedactBoxes.some((vb) => coverageRatio(ic.bbox, vb) >= 0.75);
        const covImg = ic.source_type === 'image_icon' && imgRedactBoxes.some((ib) => coverageRatio(ic.bbox, ib) >= 0.75);
        const occ = activeOverlayEdited.some((m) => (ic.z_index ?? 60) >= (m.z_index ?? 20) && boxesIntersect(ic.bbox, m.bbox));
        if (covVec || covImg || occ) emitIcons.set(ic.id, ic);
      }
      for (const im of pageModel.images || []) {
        if (modImgIds.has(im.id) || im.provenance?.deleted || im.is_page_background) continue;
        if (
          imgRedactBoxes.some((ib) => coverageRatio(im.bbox, ib) >= 0.75) ||
          activeOverlayEdited.some((m) => (im.z_index ?? 30) >= (m.z_index ?? 20) && boxesIntersect(im.bbox, m.bbox))
        ) {
          emitImages.set(im.id, im);
        }
      }
      for (const t of pageModel.texts || []) {
        if (modTextIds.has(t.id) || t.provenance?.deleted) continue;
        if (activeOverlayEdited.some((m) => (t.z_index ?? 100) >= (m.z_index ?? 20) && boxesIntersect(t.bbox, m.bbox))) {
          emitTexts.set(t.id, t);
        }
      }

      const needsBgSample =
        isScanned ||
        modifiedTexts.some((t) => t.provenance?.origin === 'ocr') ||
        modifiedIcons.some((ic) => ic.provenance?.is_fallback_reconstructed) ||
        modifiedImages.some((im) => im.provenance?.is_fallback_reconstructed) ||
        modifiedVectors.some((v) => v.provenance?.is_fallback_reconstructed);

      let pageRgbBuf = null;
      if (needsBgSample) {
        try {
          pageRgbBuf = renderPageToRgbBuffer(mupdf, doc, pIdx, 150);
        } catch (e) {}
      }

      const bgCoverPatches = [];
      const addBgCover = (bbox, pad = 1) => {
        const bgCol = sampleLocalBgRgb01(pageRgbBuf, bbox, 150);
        bgCoverPatches.push({
          bbox: makeBox(bbox.x - pad, bbox.y - pad, bbox.width + 2 * pad, bbox.height + 2 * pad),
          color: bgCol,
        });
      };

      const redactRect = (b, pad = 0) => {
        const annot = page.createAnnotation('Redact');
        annot.setRect([b.x - pad, b.y - pad, boxX2(b) + pad, boxY2(b) + pad]);
      };

      // PASS 1: Images + image_icons redactions
      let hasImgRedacts = false;
      for (const im of emitImages.values()) {
        const ob = im.provenance?.original_bbox;
        if (!ob || im.provenance?.origin === 'inserted') continue;
        if (im.provenance?.is_fallback_reconstructed) {
          if (modImgIds.has(im.id)) addBgCover(ob, 1);
        } else {
          redactRect(ob);
          hasImgRedacts = true;
        }
      }
      for (const ico of emitIcons.values()) {
        if (ico.source_type !== 'image_icon' && ico.source_type !== 'fallback_region') continue;
        const ob = ico.provenance?.original_bbox;
        if (!ob || ico.provenance?.origin === 'inserted') continue;
        if (ico.provenance?.is_fallback_reconstructed || ico.source_type === 'fallback_region') {
          if (modIcoIds.has(ico.id)) addBgCover(ob, 1);
        } else {
          redactRect(ob);
          hasImgRedacts = true;
        }
      }
      if (hasImgRedacts) {
        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_NONE);
      }

      // PASS 2: Vectors + vector_icons + absorbed underline strips redactions
      let hasVecRedacts = false;
      for (const ico of modifiedIcons) {
        if (ico.source_type !== 'vector_cluster') continue;
        const ob = ico.provenance?.original_bbox;
        if (!ob || ico.provenance?.origin === 'inserted') continue;
        if (ico.provenance?.is_fallback_reconstructed) addBgCover(ob, 1);
        else {
          redactRect(ob, vecPad(ico, ob));
          hasVecRedacts = true;
        }
      }
      for (const v of modifiedVectors) {
        const ob = v.provenance?.original_bbox;
        if (!ob || v.provenance?.origin === 'inserted') continue;
        if (v.provenance?.is_fallback_reconstructed) addBgCover(ob, 1);
        else {
          redactRect(ob, vecPad(v, ob));
          hasVecRedacts = true;
        }
      }
      for (const t of modifiedTexts) {
        const ob = t.provenance?.original_bbox;
        if (!ob || t.provenance?.origin === 'inserted') continue;
        const uRuns = (t.runs || []).filter((r) => r.style?.underline);
        if (uRuns.length) {
          const byLine = new Map();
          for (const ur of uRuns) {
            const by = Math.round((ur.baseline_y != null ? ur.baseline_y : ur.bbox.y + (ur.style?.font_size || 10) * 0.85) * 10) / 10;
            if (!byLine.has(by)) byLine.set(by, []);
            byLine.get(by).push(ur);
          }
          for (const [by, grp] of byLine.entries()) {
            const ux0 = Math.min(...grp.map((r) => r.bbox.x)) - 3;
            const ux1 = Math.max(...grp.map((r) => boxX2(r.bbox))) + 3;
            const uy1 = Math.max(...grp.map((r) => boxY2(r.bbox))) + 2.8;
            redactRect(makeBox(ux0, by - 0.5, Math.max(2, ux1 - ux0), Math.max(3.4, uy1 - (by - 0.5))));
            hasVecRedacts = true;
          }
        } else if (t.style?.underline) {
          redactRect(makeBox(ob.x - 3, Math.max(ob.y, boxY2(ob) - 3), ob.width + 6, 5.8));
          hasVecRedacts = true;
        }
      }
      if (hasVecRedacts) {
        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_NONE);
      }

      // PASS 3: Text + font_icons + duplicate bboxes + overlapping widgets/links
      let hasTxtRedacts = false;
      const txtRedactBoxes = [];
      for (const t of emitTexts.values()) {
        const ob = t.provenance?.original_bbox;
        if (!ob || t.provenance?.origin === 'inserted') continue;
        const isOcr = Boolean(t.provenance?.ocr_engine) || t.provenance?.origin === 'ocr';
        if (isOcr) {
          if (modTextIds.has(t.id)) addBgCover(ob, 1);
        } else {
          txtRedactBoxes.push(ob);
          if (t.runs && t.runs.length) {
            for (const r of t.runs) redactRect(r.bbox, 0.25);
          } else {
            redactRect(ob, 0.25);
          }
          hasTxtRedacts = true;
        }
      }
      for (const ico of emitIcons.values()) {
        if (ico.source_type !== 'font_icon') continue;
        const ob = ico.provenance?.original_bbox;
        if (!ob || ico.provenance?.origin === 'inserted') continue;
        txtRedactBoxes.push(ob);
        redactRect(ob, 0.6);
        hasTxtRedacts = true;
      }
      for (const db of suppressedDups) {
        txtRedactBoxes.push(db);
        redactRect(db, 0.25);
        hasTxtRedacts = true;
      }

      if (txtRedactBoxes.length) {
        const padBoxes = txtRedactBoxes.map((b) => makeBox(b.x - 1, b.y - 1, b.width + 2, b.height + 2));
        for (const w of page.getWidgets?.() || []) {
          try {
            const b = w.getBounds();
            const wb = makeBox(b[0], b[1], Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1]));
            if (padBoxes.some((pb) => boxesIntersect(wb, pb))) page.deleteAnnotation(w);
          } catch (e) {}
        }
        for (const lnk of page.getLinks?.() || []) {
          try {
            const b = lnk.getBounds();
            const lb = makeBox(b[0], b[1], Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1]));
            if (padBoxes.some((pb) => boxesIntersect(lb, pb))) page.deleteLink(lnk);
          } catch (e) {}
        }
      }
      if (hasTxtRedacts) {
        page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
      }

      const emitQueue = [];
      for (const v of emitVectors.values()) if (!v.provenance?.deleted) emitQueue.push({ z: v.z_index ?? 22, ord: 0, kind: 'vector', obj: v });
      for (const im of emitImages.values()) if (!im.provenance?.deleted) emitQueue.push({ z: im.z_index ?? 30, ord: 1, kind: 'image', obj: im });
      for (const ic of emitIcons.values()) if (!ic.provenance?.deleted) emitQueue.push({ z: ic.z_index ?? 60, ord: 2, kind: 'icon', obj: ic });
      for (const t of emitTexts.values()) if (!t.provenance?.deleted && (t.text || '').trim()) emitQueue.push({ z: t.z_index ?? 100, ord: 3, kind: 'text', obj: t });
      emitQueue.sort((a, b) => (a.z !== b.z ? a.z - b.z : a.ord - b.ord));

      pageOverlays.set(pIdx, { pageModel, bgCoverPatches, emitQueue });
    }
  } finally {
    // Save MuPDF redacted buffer before closing
  }

  const redBuf = doc.saveToBuffer('compress,garbage=3');
  const redactedBytes = new Uint8Array(redBuf.asUint8Array());
  redBuf.destroy?.();
  doc.destroy?.();

  if (pageOverlays.size === 0) {
    return { pdfBytes: redactedBytes, warnings };
  }

  // STAGE 2: pdf-lib Pass 4 Unified Z-Index Emission
  const pdfDoc = await PDFDocument.load(redactedBytes, { ignoreEncryption: true });
  pdfDoc.registerFontkit(fontkit);
  const fontCache = new Map();
  const getStdFont = async (key) => {
    if (!fontCache.has(key)) fontCache.set(key, await pdfDoc.embedFont(key));
    return fontCache.get(key);
  };

  for (const [pIdx, overlay] of pageOverlays.entries()) {
    const pg = pdfDoc.getPage(pIdx);
    const { pageModel, bgCoverPatches, emitQueue } = overlay;
    const rotAngle = ((pg.getRotation().angle % 360) + 360) % 360;
    const drawRot = rotAngle ? degrees(rotAngle) : undefined;
    const linksToAttach = [];

    for (const patch of bgCoverPatches) {
      const p0 = visPointToPdfLib(pg, patch.bbox.x, boxY2(patch.bbox));
      pg.drawRectangle({
        x: p0.x,
        y: p0.y,
        width: patch.bbox.width,
        height: patch.bbox.height,
        color: rgb(patch.color[0], patch.color[1], patch.color[2]),
        rotate: drawRot,
      });
    }

    for (const { kind, obj } of emitQueue) {
      if (kind === 'vector') {
        const v = obj;
        const origW = v.provenance?.original_bbox?.width || v.bbox.width;
        const origH = v.provenance?.original_bbox?.height || v.bbox.height;
        const sx = v.bbox.width / Math.max(0.5, origW);
        const sy = v.bbox.height / Math.max(0.5, origH);

        const subpaths = v.subpaths && v.subpaths.length ? v.subpaths : null;
        if (subpaths && v.shape_type === 'path') {
          for (const sp of subpaths) {
            if (!sp.svg_path) continue;
            const scaledSvg = Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01 ? scaleLocalSvgPath(sp.svg_path, sx, sy) : sp.svg_path;
            const anchor = visPointToPdfLib(pg, v.bbox.x, v.bbox.y);
            const fRgb = hexToRgb01(sp.fill_color || v.style?.fill_color);
            const sRgb = hexToRgb01(sp.stroke_color || v.style?.stroke_color);
            pg.drawSvgPath(scaledSvg, {
              x: anchor.x,
              y: anchor.y,
              color: fRgb ? rgb(fRgb[0], fRgb[1], fRgb[2]) : undefined,
              borderColor: sRgb ? rgb(sRgb[0], sRgb[1], sRgb[2]) : undefined,
              borderWidth: Math.max(0, sp.stroke_width ?? v.style?.stroke_width ?? 0),
              opacity: sp.opacity ?? v.style?.opacity ?? 1,
              borderOpacity: sp.opacity ?? v.style?.opacity ?? 1,
            });
          }
          continue;
        }

        const fRgb = hexToRgb01(v.style?.fill_color);
        const sRgb = hexToRgb01(v.style?.stroke_color);
        const opacity = v.style?.opacity ?? 1;

        if (v.shape_type === 'line' && Array.isArray(v.points) && v.points.length >= 2) {
          const pA = visPointToPdfLib(pg, v.points[0][0], v.points[0][1]);
          const pB = visPointToPdfLib(pg, v.points[1][0], v.points[1][1]);
          const col = sRgb || fRgb || [0, 0, 0];
          pg.drawLine({
            start: pA,
            end: pB,
            thickness: Math.max(0.5, v.style?.stroke_width || 1),
            color: rgb(col[0], col[1], col[2]),
            opacity,
            lineCap: LineCapStyle.Butt,
          });
        } else if (v.shape_type === 'circle') {
          const center = visPointToPdfLib(pg, v.bbox.x + v.bbox.width / 2, v.bbox.y + v.bbox.height / 2);
          pg.drawEllipse({
            x: center.x,
            y: center.y,
            xScale: v.bbox.width / 2,
            yScale: v.bbox.height / 2,
            color: fRgb ? rgb(fRgb[0], fRgb[1], fRgb[2]) : undefined,
            borderColor: sRgb ? rgb(sRgb[0], sRgb[1], sRgb[2]) : undefined,
            borderWidth: sRgb ? Math.max(0.5, v.style?.stroke_width || 1) : 0,
            opacity,
            borderOpacity: opacity,
          });
        } else {
          const p0 = visPointToPdfLib(pg, v.bbox.x, boxY2(v.bbox));
          pg.drawRectangle({
            x: p0.x,
            y: p0.y,
            width: v.bbox.width,
            height: v.bbox.height,
            color: fRgb ? rgb(fRgb[0], fRgb[1], fRgb[2]) : undefined,
            borderColor: sRgb ? rgb(sRgb[0], sRgb[1], sRgb[2]) : undefined,
            borderWidth: sRgb ? Math.max(0.5, v.style?.stroke_width || 1) : 0,
            opacity,
            borderOpacity: opacity,
            rotate: drawRot,
          });
        }
      } else if (kind === 'image' || kind === 'icon') {
        const isImg = kind === 'image';
        if (!isImg && (obj.subpaths?.length || obj.svg_path) && !obj.asset_id) {
          const sps = obj.subpaths?.length ? obj.subpaths : [{ svg_path: obj.svg_path, fill_color: obj.style?.fill_color, stroke_color: obj.style?.stroke_color, stroke_width: obj.style?.stroke_width, opacity: obj.style?.opacity }];
          const origW = obj.provenance?.original_bbox?.width || obj.bbox.width;
          const origH = obj.provenance?.original_bbox?.height || obj.bbox.height;
          const sx = obj.bbox.width / Math.max(0.5, origW);
          const sy = obj.bbox.height / Math.max(0.5, origH);
          const anchor = visPointToPdfLib(pg, obj.bbox.x, obj.bbox.y);
          for (const sp of sps) {
            if (!sp.svg_path) continue;
            const scaledSvg = Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01 ? scaleLocalSvgPath(sp.svg_path, sx, sy) : sp.svg_path;
            const fRgb = hexToRgb01(obj.style?.fill_color || sp.fill_color || (!sp.stroke_color ? obj.style?.color : null));
            const sRgb = hexToRgb01(sp.stroke_color || obj.style?.stroke_color);
            pg.drawSvgPath(scaledSvg, {
              x: anchor.x,
              y: anchor.y,
              color: fRgb ? rgb(fRgb[0], fRgb[1], fRgb[2]) : undefined,
              borderColor: sRgb ? rgb(sRgb[0], sRgb[1], sRgb[2]) : undefined,
              borderWidth: Math.max(0, sp.stroke_width || obj.style?.stroke_width || 0),
              opacity: sp.opacity ?? obj.style?.opacity ?? 1,
            });
          }
          continue;
        }

        let imgBytes = resolveAssetBytes(obj, docModel);
        if (!imgBytes) {
          warnings.push(`${kind} ${obj.id} missing binary payload during export.`);
          continue;
        }
        imgBytes = cropAndRotateImagePng(mupdf, imgBytes, obj.crop_box, obj.rotation || 0);
        const isJpg = imgBytes[0] === 0xff && imgBytes[1] === 0xd8;
        const embedded = isJpg ? await pdfDoc.embedJpg(imgBytes) : await pdfDoc.embedPng(imgBytes);
        const p0 = visPointToPdfLib(pg, obj.bbox.x, boxY2(obj.bbox));
        pg.drawImage(embedded, {
          x: p0.x,
          y: p0.y,
          width: obj.bbox.width,
          height: obj.bbox.height,
          opacity: obj.opacity ?? obj.style?.opacity ?? 1,
          rotate: drawRot,
        });
      } else if (kind === 'text') {
        const t = obj;
        const fKey = mapStyleToStandardFontKey(t.style);
        const pdfFont = await getStdFont(fKey);
        const cRgb = hexToRgb01(t.style?.color) || [0, 0, 0];
        const fSize = Math.max(5, Math.min(96, Number(t.style?.font_size || 10)));
        const lhMult = Math.max(1, Math.min(2.2, Number(t.style?.line_height || 1.25)));
        const opacity = t.style?.opacity ?? 1;

        const hasMixedRuns =
          rotAngle === 0 &&
          Array.isArray(t.runs) &&
          t.runs.length > 1 &&
          t.provenance?.original_bbox &&
          t.text === (t.provenance?.original_text || '') &&
          (t.runs.some((r) => r.style?.underline || r.style?.link_uri) ||
            new Set(
              t.runs.map(
                (r) =>
                  `${r.style?.font_weight}|${r.style?.font_style}|${(r.style?.color || '').toLowerCase()}|${Math.round((r.style?.font_size || 10) * 10)}|${Boolean(r.style?.underline)}|${r.style?.link_uri || ''}`
              )
            ).size > 1);

        if (hasMixedRuns) {
          const dx = t.bbox.x - t.provenance.original_bbox.x;
          const dy = t.bbox.y - t.provenance.original_bbox.y;
          const groupedLinks = new Map();

          for (const run of t.runs) {
            if (!run.text) continue;
            const rf = await getStdFont(mapStyleToStandardFontKey(run.style));
            const rRgb = hexToRgb01(run.style?.color) || cRgb;
            const rSize = Math.max(5, Math.min(96, Number(run.style?.font_size || fSize)));
            const baseY = (run.baseline_y != null ? run.baseline_y : run.bbox.y + rSize * 0.88) + dy;
            const rx0 = run.bbox.x + dx;
            const pt = visPointToPdfLib(pg, rx0, baseY);
            const safeRunText = makeWinAnsiSafe(run.text, rf);

            pg.drawText(safeRunText, {
              x: pt.x,
              y: pt.y,
              font: rf,
              size: rSize,
              color: rgb(rRgb[0], rRgb[1], rRgb[2]),
              opacity,
            });

            const runW = Math.max(2, rf.widthOfTextAtSize(safeRunText, rSize));
            if (run.style?.underline && run.text.trim()) {
              const leadWsLen = run.text.length - run.text.replace(/^ +/, '').length;
              const leadW = leadWsLen ? rf.widthOfTextAtSize(' '.repeat(leadWsLen), rSize) : 0;
              const trimW = Math.max(1, rf.widthOfTextAtSize(makeWinAnsiSafe(run.text.trim(), rf), rSize));
              const uy = baseY + Math.max(0.9, rSize * 0.13);
              const uA = visPointToPdfLib(pg, rx0 + leadW, uy);
              const uB = visPointToPdfLib(pg, rx0 + leadW + trimW, uy);
              pg.drawLine({ start: uA, end: uB, thickness: Math.max(0.45, rSize * 0.06), color: rgb(rRgb[0], rRgb[1], rRgb[2]), opacity });
            }
            if (run.style?.link_uri && run.text.trim()) {
              const lKey = `${Math.round(baseY * 10) / 10}|${run.style.link_uri}`;
              const lr = makeBox(rx0, run.bbox.y + dy, runW, run.bbox.height + 1);
              if (!groupedLinks.has(lKey)) groupedLinks.set(lKey, { uri: run.style.link_uri, box: lr });
              else {
                const prev = groupedLinks.get(lKey).box;
                const nx0 = Math.min(prev.x, lr.x);
                const ny0 = Math.min(prev.y, lr.y);
                const nx1 = Math.max(boxX2(prev), boxX2(lr));
                const ny1 = Math.max(boxY2(prev), boxY2(lr));
                groupedLinks.get(lKey).box = makeBox(nx0, ny0, nx1 - nx0, ny1 - ny0);
              }
            }
          }
          for (const item of groupedLinks.values()) linksToAttach.push(item);
          continue;
        }

        // Single-style text (wrapping within column / neighbor bounds cleanly)
        const objRot = Number(t.rotation || 0);
        const textDrawRot = degrees(((rotAngle + objRot) % 360 + 360) % 360);
        const isVertText = Math.abs(Math.abs(objRot) - 90) < 15;
        let targetW = (isVertText ? t.bbox.height : t.bbox.width) + 6;
        const safeText = makeWinAnsiSafe(t.text, pdfFont);
        const isSingleLine = !t.text.includes('\n') && !(t.provenance?.original_text || '').includes('\n');
        if (isSingleLine && !isVertText) {
          const measuredW = pdfFont.widthOfTextAtSize(safeText, fSize) + 8;
          if (measuredW > targetW) {
            let maxX2 = pageModel.width_pt - 8;
            if (pageModel.columns && t.column_index >= 0 && t.column_index < pageModel.columns.length) {
              const cb = pageModel.columns[t.column_index];
              if (boxX2(cb) > t.bbox.x + 20) maxX2 = Math.min(maxX2, boxX2(cb) - 4);
            }
            for (const other of pageModel.texts || []) {
              if (other.id === t.id || other.provenance?.deleted) continue;
              const yOv = Math.min(boxY2(t.bbox), boxY2(other.bbox)) - Math.max(t.bbox.y, other.bbox.y);
              if (yOv >= Math.min(t.bbox.height, other.bbox.height) * 0.45 && other.bbox.x > t.bbox.x + 8) {
                maxX2 = Math.min(maxX2, other.bbox.x - 4);
              }
            }
            targetW = Math.max(targetW, Math.min(maxX2 - t.bbox.x, measuredW));
          }
        }

        const linesOut = wrapTextLines(safeText, pdfFont, fSize, Math.max(12, targetW));
        const align = t.style?.align || 'left';
        let maxDrawnW = 0;

        for (let li = 0; li < linesOut.length; li++) {
          const lineStr = linesOut[li];
          if (!lineStr) continue;
          const lw = pdfFont.widthOfTextAtSize(lineStr, fSize);
          maxDrawnW = Math.max(maxDrawnW, lw);
          let pt;
          if (isVertText) {
            const vx = t.bbox.x + fSize * 0.15 + li * fSize * lhMult;
            const vy = t.bbox.y;
            pt = visPointToPdfLib(pg, vx, vy);
          } else {
            let lx = t.bbox.x;
            if (align === 'center') lx = t.bbox.x + Math.max(0, (t.bbox.width - lw) / 2);
            else if (align === 'right') lx = Math.max(t.bbox.x, boxX2(t.bbox) - lw);
            const baseY = t.bbox.y + fSize * 0.88 + li * fSize * lhMult;
            pt = visPointToPdfLib(pg, lx, baseY);
          }
          pg.drawText(lineStr, {
            x: pt.x,
            y: pt.y,
            font: pdfFont,
            size: fSize,
            color: rgb(cRgb[0], cRgb[1], cRgb[2]),
            opacity,
            rotate: textDrawRot,
          });

          if (!isVertText && t.style?.underline && lineStr.trim()) {
            let lx = t.bbox.x;
            if (align === 'center') lx = t.bbox.x + Math.max(0, (t.bbox.width - lw) / 2);
            else if (align === 'right') lx = Math.max(t.bbox.x, boxX2(t.bbox) - lw);
            const baseY = t.bbox.y + fSize * 0.88 + li * fSize * lhMult;
            const uy = baseY + Math.max(0.9, fSize * 0.13);
            pg.drawLine({
              start: visPointToPdfLib(pg, lx, uy),
              end: visPointToPdfLib(pg, lx + lw, uy),
              thickness: Math.max(0.45, fSize * 0.06),
              color: rgb(cRgb[0], cRgb[1], cRgb[2]),
              opacity,
            });
          }
          if (!isVertText && t.style?.linethrough && lineStr.trim()) {
            let lx = t.bbox.x;
            if (align === 'center') lx = t.bbox.x + Math.max(0, (t.bbox.width - lw) / 2);
            else if (align === 'right') lx = Math.max(t.bbox.x, boxX2(t.bbox) - lw);
            const baseY = t.bbox.y + fSize * 0.88 + li * fSize * lhMult;
            const syLine = baseY - fSize * 0.32;
            pg.drawLine({
              start: visPointToPdfLib(pg, lx, syLine),
              end: visPointToPdfLib(pg, lx + lw, syLine),
              thickness: Math.max(0.45, fSize * 0.06),
              color: rgb(cRgb[0], cRgb[1], cRgb[2]),
              opacity,
            });
          }
        }

        const targetUri = t.style?.link_uri || (t.runs || []).find((r) => r.style?.link_uri)?.style?.link_uri;
        if (targetUri && rotAngle === 0 && t.text.trim()) {
          linksToAttach.push({
            uri: targetUri,
            box: makeBox(t.bbox.x, t.bbox.y - 1, Math.max(t.bbox.width, maxDrawnW + 2), Math.max(t.bbox.height, linesOut.length * fSize * lhMult)),
          });
        }
      }
    }

    if (linksToAttach.length) pageLinksQueue.set(pIdx, linksToAttach);
  }

  let outBytes = await pdfDoc.save({ useObjectStreams: false });

  // STAGE 3: Attach clickable URI Links & final MuPDF lossless garbage-collect save
  const finalDoc = mupdf.Document.openDocument(outBytes, 'application/pdf').asPDF();
  try {
    for (const [pIdx, links] of pageLinksQueue.entries()) {
      const mpg = finalDoc.loadPage(pIdx);
      for (const { uri, box } of links) {
        try {
          mpg.createLink([box.x, box.y, boxX2(box), boxY2(box)], uri);
        } catch (e) {}
      }
    }
    const finalBuf = finalDoc.saveToBuffer('compress,garbage=3');
    const finalBytes = new Uint8Array(finalBuf.asUint8Array());
    finalBuf.destroy?.();
    return { pdfBytes: finalBytes, warnings };
  } finally {
    finalDoc.destroy?.();
  }
}
