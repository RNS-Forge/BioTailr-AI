/**
 * BioTailr AI — Browser Engine: MuPDF WASM Inspector & Native PDF Extractor.
 * Replaces backend/engines/inspector.py + backend/engines/native_extractor.py
 * with 100% browser-side MuPDF WebAssembly processing (zero backend).
 */

import {
  MAX_PDF_BYTES,
  base64ToUint8,
  boxArea,
  boxIou,
  boxX2,
  boxY2,
  cloneBox,
  colorArrayToHex,
  computeGarbledRatio,
  fontHasPrintableAsciiCmap,
  isIconSpan,
  makeBox,
  mapPdfFontToWeb,
  mergeBoxes,
  pxToPt,
  sha256Hex,
  shiftSvgPathToLocal,
  uint8ToBase64,
} from './geometry-utils.js';
import { textsAreSpatialDuplicates } from './duplicate-guard.js';

/** Transform a unit point (ux, uy) by 6-element affine matrix [a, b, c, d, e, f]. */
function applyMatrixPt(m, ux, uy) {
  return [m[0] * ux + m[2] * uy + m[4], m[1] * ux + m[3] * uy + m[5]];
}

/** Transform unit square [0..1, 0..1] to axis-aligned BoundingBox via CTM. */
function unitSquareToBox(ctm) {
  const pts = [
    applyMatrixPt(ctm, 0, 0),
    applyMatrixPt(ctm, 1, 0),
    applyMatrixPt(ctm, 0, 1),
    applyMatrixPt(ctm, 1, 1),
  ];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return makeBox(minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY));
}

function quadToBox(q) {
  // q is [x0,y0, x1,y1, x2,y2, x3,y3]
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return makeBox(minX, minY, Math.max(0.5, maxX - minX), Math.max(0.8, maxY - minY));
}

export function validatePdfBytes(pdfBytes, filename = 'upload.pdf') {
  if (!pdfBytes || pdfBytes.length === 0) {
    return { ok: false, message: 'Uploaded file is empty (0 bytes).' };
  }
  if (pdfBytes.length > MAX_PDF_BYTES) {
    return { ok: false, message: `File exceeds maximum supported size of ${MAX_PDF_BYTES / (1024 * 1024)} MB.` };
  }
  const sliceLen = Math.min(1024, pdfBytes.length);
  let headerStr = '';
  for (let i = 0; i < sliceLen; i++) headerStr += String.fromCharCode(pdfBytes[i]);
  if (!headerStr.includes('%PDF-')) {
    return { ok: false, message: `'${filename}' is not a valid PDF file (missing %PDF- header).` };
  }
  return { ok: true, message: 'OK' };
}

export function openMuPdfDocument(mupdf, pdfBytes, filename = 'upload.pdf', password = null) {
  const check = validatePdfBytes(pdfBytes, filename);
  if (!check.ok) {
    const err = new Error(check.message);
    err.code = 'INVALID_PDF';
    throw err;
  }
  let doc;
  try {
    doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  } catch (e) {
    const err = new Error(`Malformed or unreadable PDF '${filename}': ${e.message || e}`);
    err.code = 'MALFORMED_PDF';
    throw err;
  }
  if (doc.needsPassword()) {
    let authed = doc.authenticatePassword('');
    if (!authed && password != null) {
      authed = doc.authenticatePassword(String(password));
    }
    if (!authed) {
      const err = new Error('PDF is password-protected and requires credentials.');
      err.code = 'PASSWORD_REQUIRED';
      throw err;
    }
  }
  return doc;
}

export function classifyPageMetrics({
  pageArea,
  charCount,
  wordCount,
  textArea,
  blockCount,
  spatialSpread,
  imageCount,
  imageArea,
  vectorCount,
  fonts,
  garbledRatio,
}) {
  const nativeCov = pageArea > 0 ? Math.min(1, textArea / pageArea) : 0;
  const imageCov = pageArea > 0 ? Math.min(1, imageArea / pageArea) : 0;
  const notes = [];

  if (garbledRatio > 0.25) {
    notes.push(`High garbled-text ratio (${Math.round(garbledRatio * 100)}%) indicates broken font encoding; OCR recovery required.`);
  }

  const hasMeaningfulNative =
    wordCount >= 12 &&
    garbledRatio <= 0.25 &&
    (nativeCov >= 0.015 || blockCount >= 2) &&
    (spatialSpread >= 0.05 || blockCount >= 2);
  const hasLargeImage = imageCov >= 0.35 || (imageCount > 0 && wordCount < 12);

  let kind;
  let strategy;
  let ocrRequired;
  if (wordCount === 0 && imageCount === 0 && vectorCount === 0) {
    kind = 'empty';
    strategy = 'native_only';
    ocrRequired = false;
    notes.push('Page appears blank (no native text, images, or vectors).');
  } else if (!hasMeaningfulNative && (imageCount > 0 || garbledRatio > 0.25)) {
    kind = 'scanned';
    strategy = 'ocr_full_page';
    ocrRequired = true;
    notes.push('Classified as scanned/image-based page; full-page OCR + layout recovery enabled.');
  } else if (hasMeaningfulNative && hasLargeImage) {
    kind = 'mixed';
    strategy = 'hybrid_native_plus_ocr';
    ocrRequired = true;
    notes.push(
      `Mixed digital + image content (native coverage ${(nativeCov * 100).toFixed(1)}%, image coverage ${(imageCov * 100).toFixed(1)}%); native objects preserved with selective non-duplicate OCR.`
    );
  } else if (hasMeaningfulNative) {
    kind = 'born_digital';
    strategy = 'native_only';
    ocrRequired = false;
    notes.push('Born-digital page with reliable native text, fonts, and geometry.');
  } else if (vectorCount > 0 && wordCount < 12) {
    kind = 'scanned';
    strategy = 'ocr_full_page';
    ocrRequired = true;
    notes.push('Vector-outlined glyphs or minimal native text detected; OCR recovery enabled.');
  } else {
    kind = 'mixed';
    strategy = 'hybrid_native_plus_ocr';
    ocrRequired = true;
    notes.push('Sparse native extraction; hybrid native + OCR strategy selected.');
  }

  return {
    kind,
    strategy,
    native_char_count: charCount,
    native_word_count: wordCount,
    native_text_coverage: Math.round(nativeCov * 10000) / 10000,
    text_block_density: blockCount,
    text_spatial_spread: Math.round(spatialSpread * 10000) / 10000,
    image_count: imageCount,
    image_coverage: Math.round(imageCov * 10000) / 10000,
    vector_count: vectorCount,
    embedded_font_count: fonts.length,
    embedded_fonts: fonts,
    garbled_text_ratio: Math.round(garbledRatio * 10000) / 10000,
    skew_angle_deg: 0,
    ocr_required: ocrRequired,
    ocr_regions_count: 0,
    fallback_visual_regions_count: 0,
    notes,
  };
}

function getPageFontNames(page) {
  const names = new Set();
  try {
    const pdfPg = page;
    const resObj = pdfPg.getObject?.()?.get?.('Resources', 'Font');
    if (resObj && !resObj.isNull()) {
      resObj.forEach((val) => {
        try {
          const resolved = val.resolve ? val.resolve() : val;
          if (resolved?.isDictionary?.()) {
            const bf = resolved.get('BaseFont');
            if (bf && !bf.isNull() && bf.asName) names.add(bf.asName());
          }
        } catch (e) {}
      });
    }
  } catch (e) {}
  return Array.from(names).sort();
}

export async function inspectPdfDocument(mupdf, pdfBytes, filename = 'upload.pdf', password = null) {
  const sha256 = await sha256Hex(pdfBytes, 64);
  const doc = openMuPdfDocument(mupdf, pdfBytes, filename, password);
  const pageCount = doc.countPages();
  const warnings = [];
  const pagesMeta = [];

  try {
    for (let idx = 0; idx < pageCount; idx++) {
      const page = doc.loadPage(idx);
      const bounds = page.getBounds();
      const w = Math.max(1, bounds[2] - bounds[0]);
      const h = Math.max(1, bounds[3] - bounds[1]);
      const area = Math.max(1, w * h);

      const st = page.toStructuredText('preserve-whitespace');
      const allParts = [];
      let textArea = 0;
      let blockCount = 0;
      let minX = w;
      let minY = h;
      let maxX = 0;
      let maxY = 0;

      st.walk({
        beginTextBlock(bbox) {
          blockCount += 1;
          const bx0 = bbox[0];
          const by0 = bbox[1];
          const bx1 = bbox[2];
          const by1 = bbox[3];
          textArea += Math.max(0, bx1 - bx0) * Math.max(0, by1 - by0);
          minX = Math.min(minX, bx0);
          minY = Math.min(minY, by0);
          maxX = Math.max(maxX, bx1);
          maxY = Math.max(maxY, by1);
        },
        onChar(c) {
          allParts.push(c);
        },
        endLine() {
          allParts.push(' ');
        },
      });

      const joined = allParts.join('');
      const charCount = joined.replace(/\s+/g, '').length;
      const wordCount = joined.trim() ? joined.trim().split(/\s+/).length : 0;
      const garbledRatio = computeGarbledRatio(joined);
      const spatialSpread =
        blockCount > 0 && maxX > minX && maxY > minY ? Math.min(1, ((maxX - minX) * (maxY - minY)) / area) : 0;

      let imgCount = 0;
      let imgArea = 0;
      let vecCount = 0;
      const dev = new mupdf.Device({
        fillImage(_im, ctm) {
          imgCount += 1;
          imgArea += boxArea(unitSquareToBox(ctm));
        },
        fillPath() {
          vecCount += 1;
        },
        strokePath() {
          vecCount += 1;
        },
      });
      page.run(dev, mupdf.Matrix.identity);
      dev.close();

      const fonts = getPageFontNames(page);
      let rotation = 0;
      try {
        const rotObj = page.getObject?.()?.getInheritable?.('Rotate');
        if (rotObj && !rotObj.isNull()) rotation = rotObj.asNumber();
      } catch (e) {}

      const classification = classifyPageMetrics({
        pageArea: area,
        charCount,
        wordCount,
        textArea,
        blockCount,
        spatialSpread,
        imageCount: imgCount,
        imageArea: imgArea,
        vectorCount: vecCount,
        fonts,
        garbledRatio,
      });

      pagesMeta.push({
        page_index: idx,
        width_pt: w,
        height_pt: h,
        rotation,
        classification,
      });
    }

    return {
      filename,
      file_size_bytes: pdfBytes.length,
      sha256,
      page_count: pageCount,
      engine: 'mupdf_wasm',
      pages: pagesMeta,
      warnings,
      metadata: {
        title: doc.getMetaData(mupdf.Document.META_INFO_TITLE) || '',
        author: doc.getMetaData(mupdf.Document.META_INFO_AUTHOR) || '',
        subject: doc.getMetaData(mupdf.Document.META_INFO_SUBJECT) || '',
        keywords: doc.getMetaData(mupdf.Document.META_INFO_KEYWORDS) || '',
        creator: doc.getMetaData(mupdf.Document.META_INFO_CREATOR) || '',
        producer: doc.getMetaData(mupdf.Document.META_INFO_PRODUCER) || '',
      },
    };
  } finally {
    doc.destroy?.();
  }
}

/** Render clipped page box to an RGB `mupdf.Pixmap`. */
export function renderPageClipToPixmap(mupdf, page, clipBox, dpi = 240, alpha = false) {
  const scale = dpi / 72;
  const x0 = Math.floor(clipBox.x * scale);
  const y0 = Math.floor(clipBox.y * scale);
  const x1 = Math.max(x0 + 1, Math.ceil(boxX2(clipBox) * scale));
  const y1 = Math.max(y0 + 1, Math.ceil(boxY2(clipBox) * scale));
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [x0, y0, x1, y1], alpha);
  pix.clear(alpha ? 0 : 255);
  const dev = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pix);
  page.run(dev, mupdf.Matrix.identity);
  dev.close();
  return pix;
}

/** Convert an RGB pixmap to transparent RGBA PNG bytes by keying border background color. */
export function keyBackgroundToTransparentPng(mupdf, rgbPix, padSamplePixels = null) {
  const w = rgbPix.getWidth();
  const h = rgbPix.getHeight();
  const n = rgbPix.getNumberOfComponents();
  const src = rgbPix.getPixels();
  if (w < 2 || h < 2) return null;

  const sampleSrc = padSamplePixels || src;
  const sw = padSamplePixels ? padSamplePixels._w : w;
  const sh = padSamplePixels ? padSamplePixels._h : h;
  const sn = padSamplePixels ? padSamplePixels._n : n;

  const rSamples = [];
  const gSamples = [];
  const bSamples = [];
  const pushPx = (arr, strideN, idx) => {
    rSamples.push(arr[idx]);
    gSamples.push(arr[idx + 1]);
    bSamples.push(arr[idx + 2]);
  };
  for (let x = 0; x < sw; x++) {
    pushPx(sampleSrc, sn, x * sn);
    pushPx(sampleSrc, sn, ((sh - 1) * sw + x) * sn);
  }
  for (let y = 0; y < sh; y++) {
    pushPx(sampleSrc, sn, y * sw * sn);
    pushPx(sampleSrc, sn, (y * sw + (sw - 1)) * sn);
  }
  const med = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] || 255;
  };
  const bgR = med(rSamples);
  const bgG = med(gSamples);
  const bgB = med(bSamples);

  const rgbaPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
  const dst = rgbaPix.getPixels();
  let maxDist = 0;

  for (let i = 0, j = 0; i < w * h * n; i += n, j += 4) {
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    const dist = Math.hypot(r - bgR, g - bgG, b - bgB);
    if (dist > maxDist) maxDist = dist;
    dst[j] = r;
    dst[j + 1] = g;
    dst[j + 2] = b;
    dst[j + 3] = Math.max(0, Math.min(255, Math.round(((dist - 16) * 255) / 26)));
  }

  if (maxDist <= 20) return null;
  return rgbaPix.asPNG();
}

function resolveImageToPngBytes(mupdf, image) {
  let pix = image.toPixmap();
  const cs = pix.getColorSpace();
  if (!cs || !cs.isRGB() || pix.getNumberOfComponents() - pix.getAlpha() !== 3) {
    pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, pix.getAlpha() > 0);
  }
  const w = pix.getWidth();
  const h = pix.getHeight();
  let hasAlpha = pix.getAlpha() > 0;

  const maskImg = image.getMask();
  if (maskImg) {
    let mpix = maskImg.toPixmap();
    const mw = mpix.getWidth();
    const mh = mpix.getHeight();
    if (mpix.getNumberOfComponents() > 1) {
      mpix = mpix.convertToColorSpace(mupdf.ColorSpace.DeviceGray, false);
    }
    const rgbaPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
    const dst = rgbaPix.getPixels();
    const src = pix.getPixels();
    const mSrc = mpix.getPixels();
    const srcN = pix.getNumberOfComponents();
    const mN = mpix.getNumberOfComponents();

    for (let y = 0; y < h; y++) {
      const my = Math.min(mh - 1, Math.floor((y * mh) / h));
      for (let x = 0; x < w; x++) {
        const mx = Math.min(mw - 1, Math.floor((x * mw) / w));
        const si = (y * w + x) * srcN;
        const di = (y * w + x) * 4;
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        dst[di + 3] = mSrc[(my * mw + mx) * mN];
      }
    }
    hasAlpha = true;
    return { bytes: rgbaPix.asPNG(), width: w, height: h, hasAlpha, hasMask: true };
  }

  return { bytes: pix.asPNG(), width: w, height: h, hasAlpha, hasMask: false };
}

function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function sampleClipPolygon(cmds) {
  const poly = [];
  let cx = 0;
  let cy = 0;
  for (const cmd of cmds) {
    if (cmd.op === 'M' || cmd.op === 'L') {
      cx = cmd.x;
      cy = cmd.y;
      poly.push([cx, cy]);
    } else if (cmd.op === 'C') {
      const p0 = [cx, cy];
      const p1 = [cmd.x1, cmd.y1];
      const p2 = [cmd.x2, cmd.y2];
      const p3 = [cmd.x3, cmd.y3];
      for (let s = 1; s <= 12; s++) {
        const t = s / 12;
        const mt = 1 - t;
        poly.push([
          mt ** 3 * p0[0] + 3 * mt ** 2 * t * p1[0] + 3 * mt * t ** 2 * p2[0] + t ** 3 * p3[0],
          mt ** 3 * p0[1] + 3 * mt ** 2 * t * p1[1] + 3 * mt * t ** 2 * p2[1] + t ** 3 * p3[1],
        ]);
      }
      cx = p3[0];
      cy = p3[1];
    }
  }
  return poly;
}

function applyCurvedClipMask(mupdf, pngBytes, clipCmds, imgBox) {
  try {
    const poly = sampleClipPolygon(clipCmds);
    if (poly.length < 6) return null;
    const im = new mupdf.Image(pngBytes);
    let pix = im.toPixmap();
    if (!pix.getColorSpace()?.isRGB()) {
      pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, pix.getAlpha() > 0);
    }
    const w = pix.getWidth();
    const h = pix.getHeight();
    const srcN = pix.getNumberOfComponents();
    const src = pix.getPixels();
    const out = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
    const dst = out.getPixels();

    for (let y = 0; y < h; y++) {
      const py = imgBox.y + ((y + 0.5) / h) * imgBox.height;
      for (let x = 0; x < w; x++) {
        const px = imgBox.x + ((x + 0.5) / w) * imgBox.width;
        const si = (y * w + x) * srcN;
        const di = (y * w + x) * 4;
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        const origA = srcN === 4 ? src[si + 3] : 255;
        dst[di + 3] = pointInPolygon(px, py, poly) ? origA : 0;
      }
    }
    return { bytes: out.asPNG(), width: w, height: h };
  } catch (e) {
    return null;
  }
}

export function classifyImageRole(bbox, pageWidth, pageHeight, pngBytes = null) {
  const pageArea = Math.max(1, pageWidth * pageHeight);
  const cov = boxArea(bbox) / pageArea;
  if (cov >= 0.7) return 'background_image';

  const iw = bbox.width;
  const ih = bbox.height;
  const aspect = iw / Math.max(1, ih);
  if (Math.max(iw, ih) <= 34 && Math.min(iw, ih) >= 4) return 'image_icon';
  if (aspect >= 0.55 && aspect <= 1.55 && iw >= 35 && iw <= 200 && ih >= 35 && ih <= 220 && bbox.y < pageHeight * 0.5) {
    return 'profile_photo';
  }
  if ((ih >= 16 && ih <= 95 && iw >= 18 && iw <= 220) || (aspect >= 1.6 && ih <= 85)) {
    return 'company_logo';
  }
  if (boxArea(bbox) > pageArea * 0.02) return 'embedded_photo';
  return 'decorative_image';
}

function walkPathTransformed(path, ctm, originX, originY) {
  const cmds = [];
  const parts = [];
  path.walk({
    moveTo(x, y) {
      const [gx, gy] = applyMatrixPt(ctm, x, y);
      cmds.push({ op: 'M', x: gx, y: gy });
      parts.push(`M ${(gx - originX).toFixed(2)} ${(gy - originY).toFixed(2)}`);
    },
    lineTo(x, y) {
      const [gx, gy] = applyMatrixPt(ctm, x, y);
      cmds.push({ op: 'L', x: gx, y: gy });
      parts.push(`L ${(gx - originX).toFixed(2)} ${(gy - originY).toFixed(2)}`);
    },
    curveTo(x1, y1, x2, y2, x3, y3) {
      const [gx1, gy1] = applyMatrixPt(ctm, x1, y1);
      const [gx2, gy2] = applyMatrixPt(ctm, x2, y2);
      const [gx3, gy3] = applyMatrixPt(ctm, x3, y3);
      cmds.push({ op: 'C', x1: gx1, y1: gy1, x2: gx2, y2: gy2, x3: gx3, y3: gy3 });
      parts.push(
        `C ${(gx1 - originX).toFixed(2)} ${(gy1 - originY).toFixed(2)} ${(gx2 - originX).toFixed(2)} ${(gy2 - originY).toFixed(2)} ${(gx3 - originX).toFixed(2)} ${(gy3 - originY).toFixed(2)}`
      );
    },
    closePath() {
      cmds.push({ op: 'Z' });
      parts.push('Z');
    },
  });
  return { svgPath: parts.join(' '), cmds };
}

/** Exact tight bounding box [minX, minY, maxX, maxY] of transformed path commands (zero stroke bloat). */
function computeTightCmdsBounds(cmds) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;

  const expandPt = (px, py) => {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  };

  const expandCubic1D = (p0, p1, p2, p3, isX) => {
    expandPt(isX ? p0 : cx, isX ? cy : p0);
    expandPt(isX ? p3 : cx, isX ? cy : p3);
    const a = -p0 + 3 * p1 - 3 * p2 + p3;
    const b = 2 * (p0 - 2 * p1 + p2);
    const c = p1 - p0;
    const roots = [];
    if (Math.abs(a) < 1e-9) {
      if (Math.abs(b) > 1e-9) roots.push(-c / b);
    } else {
      const disc = b * b - 4 * a * c;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        roots.push((-b + sq) / (2 * a), (-b - sq) / (2 * a));
      }
    }
    for (const t of roots) {
      if (t > 0 && t < 1) {
        const mt = 1 - t;
        const val = mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
        if (isX) {
          if (val < minX) minX = val;
          if (val > maxX) maxX = val;
        } else {
          if (val < minY) minY = val;
          if (val > maxY) maxY = val;
        }
      }
    }
  };

  for (const cmd of cmds) {
    if (cmd.op === 'M' || cmd.op === 'L') {
      cx = cmd.x;
      cy = cmd.y;
      expandPt(cx, cy);
    } else if (cmd.op === 'C') {
      expandCubic1D(cx, cmd.x1, cmd.x2, cmd.x3, true);
      expandCubic1D(cy, cmd.y1, cmd.y2, cmd.y3, false);
      cx = cmd.x3;
      cy = cmd.y3;
      expandPt(cx, cy);
    }
  }
  if (!Number.isFinite(minX)) return [0, 0, 1, 1];
  return [minX, minY, maxX, maxY];
}

function cmdsToSvgPath(cmds, originX, originY) {
  const parts = [];
  for (const cmd of cmds) {
    if (cmd.op === 'M') parts.push(`M ${(cmd.x - originX).toFixed(2)} ${(cmd.y - originY).toFixed(2)}`);
    else if (cmd.op === 'L') parts.push(`L ${(cmd.x - originX).toFixed(2)} ${(cmd.y - originY).toFixed(2)}`);
    else if (cmd.op === 'C') {
      parts.push(
        `C ${(cmd.x1 - originX).toFixed(2)} ${(cmd.y1 - originY).toFixed(2)} ${(cmd.x2 - originX).toFixed(2)} ${(cmd.y2 - originY).toFixed(2)} ${(cmd.x3 - originX).toFixed(2)} ${(cmd.y3 - originY).toFixed(2)}`
      );
    } else if (cmd.op === 'Z') {
      parts.push('Z');
    }
  }
  return parts.join(' ');
}

function isSimpleAxisRectCmds(cmds) {
  if (cmds.length < 4 || cmds.length > 5) return false;
  if (cmds[0].op !== 'M') return false;
  for (let i = 1; i < cmds.length; i++) {
    if (cmds[i].op !== 'L' && cmds[i].op !== 'Z') return false;
  }
  return cmds.filter((c) => c.op === 'L').length === 3 || cmds.filter((c) => c.op === 'L').length === 4;
}

function isCircularCmds(cmds, w, h) {
  if (w < 1.5 || h < 1.5) return false;
  if (Math.abs(w - h) > Math.max(1.5, 0.25 * Math.max(w, h))) return false;
  const curveCnt = cmds.filter((c) => c.op === 'C').length;
  return curveCnt >= 2 && (curveCnt === 4 || curveCnt === 8 || curveCnt === 12 || (w <= 5.5 && h <= 5.5));
}

function clusterVectorIcons(vectors, pageIndex) {
  const smallIndices = [];
  vectors.forEach((v, idx) => {
    if (v.semantic_role === 'divider' || v.semantic_role === 'background_panel') return;
    // Never cluster standalone small bullet dots into icons
    if (v.shape_type === 'circle' && Math.max(v.bbox.width, v.bbox.height) <= 7.5 && v.style?.fill_color) return;
    if (v.bbox.width <= 38 && v.bbox.height <= 38 && Math.max(v.bbox.width, v.bbox.height) >= 4) {
      smallIndices.push(idx);
    }
  });
  if (!smallIndices.length) return { vectors, icons: [] };

  const pad = 3.5;
  const adj = new Map(smallIndices.map((i) => [i, []]));
  for (let aI = 0; aI < smallIndices.length; aI++) {
    const i = smallIndices[aI];
    const bi = vectors[i].bbox;
    for (let bI = aI + 1; bI < smallIndices.length; bI++) {
      const j = smallIndices[bI];
      const bj = vectors[j].bbox;
      if (!(boxX2(bi) + pad < bj.x || boxX2(bj) + pad < bi.x || boxY2(bi) + pad < bj.y || boxY2(bj) + pad < bi.y)) {
        adj.get(i).push(j);
        adj.get(j).push(i);
      }
    }
  }

  const visited = new Set();
  const consumed = new Set();
  const icons = [];
  let iconSeq = 0;

  for (const seed of smallIndices) {
    if (visited.has(seed)) continue;
    const stack = [seed];
    const comp = [];
    visited.add(seed);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          stack.push(nxt);
        }
      }
    }

    const v0 = vectors[comp[0]];
    const maxDim = Math.max(v0.bbox.width, v0.bbox.height);
    const cmdCount = (v0.subpaths || []).reduce((acc, sp) => acc + (sp.commands?.length || 0), 0);

    // Absorb any tiny interior sub-paths/cutouts (e.g. white "in" letters inside LinkedIn rounded icon)
    const compBox0 = comp.length === 1 ? v0.bbox : mergeBoxes(comp.map((i) => vectors[i].bbox));
    vectors.forEach((vi, vIdx) => {
      if (consumed.has(vIdx) || comp.includes(vIdx)) return;
      if (vi.semantic_role === 'background_panel') return;
      if (vi.bbox.width <= 8 && vi.bbox.height <= 8 &&
          vi.bbox.x >= compBox0.x - 1.2 && boxX2(vi.bbox) <= boxX2(compBox0) + 1.2 &&
          vi.bbox.y >= compBox0.y - 1.2 && boxY2(vi.bbox) <= boxY2(compBox0) + 1.2) {
        comp.push(vIdx);
      }
    });

    const isComplexSingle =
      comp.length === 1 &&
      v0.shape_type === 'path' &&
      maxDim >= 4.5 &&
      maxDim <= 36 &&
      ((maxDim >= 6 && cmdCount >= 2) || (maxDim >= 4.5 && cmdCount >= 4));
    if (comp.length < 2 && !isComplexSingle) continue;

    const boxes = comp.map((i) => vectors[i].bbox);
    const x1 = Math.min(...boxes.map((b) => b.x));
    const y1 = Math.min(...boxes.map((b) => b.y));
    const x2 = Math.max(...boxes.map((b) => boxX2(b)));
    const y2 = Math.max(...boxes.map((b) => boxY2(b)));
    const merged = makeBox(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));
    if (merged.width > 56 || merged.height > 56) continue;

    const subpaths = [];
    let dominantColor = '#000000';
    for (const i of [...comp].sort((a, b) => a - b)) {
      consumed.add(i);
      const vi = vectors[i];
      const dx = vi.bbox.x - merged.x;
      const dy = vi.bbox.y - merged.y;
      for (const sp of vi.subpaths || []) {
        const shiftedSvg = dx || dy ? shiftSvgPathToLocal(sp.svg_path, -dx, -dy) : sp.svg_path;
        subpaths.push({ ...sp, svg_path: shiftedSvg });
        if (sp.fill_color || sp.stroke_color) dominantColor = sp.fill_color || sp.stroke_color || dominantColor;
      }
    }

    iconSeq += 1;
    icons.push({
      id: `p${pageIndex}_ico_vec_${iconSeq}`,
      kind: 'icon',
      source_type: 'vector_cluster',
      bbox: merged,
      rotation: 0,
      z_index: 60 + iconSeq,
      editable: true,
      svg_path: subpaths.map((sp) => sp.svg_path).filter(Boolean).join(' '),
      subpaths,
      asset_id: null,
      data_uri: '',
      style: {
        color: dominantColor,
        fill_color: subpaths[0]?.fill_color || null,
        stroke_color: subpaths[0]?.stroke_color || dominantColor,
        stroke_width: subpaths[0]?.stroke_width || 0,
        opacity: 1,
      },
      provenance: {
        origin: 'native',
        confidence: 0.98,
        source_engine: 'mupdf_wasm',
        recovery_method: 'vector_cluster',
        original_bbox: cloneBox(merged),
      },
    });
  }

  return {
    vectors: vectors.filter((_, idx) => !consumed.has(idx)),
    icons,
  };
}

function attachLinksAndUnderlines(page, rawLines, vectors) {
  const uriBoxes = [];
  try {
    for (const lnk of page.getLinks() || []) {
      const uri = (lnk.getURI?.() || '').trim();
      const b = lnk.getBounds?.();
      if (!uri || !b) continue;
      uriBoxes.push({ bbox: makeBox(b[0], b[1], Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1])), uri });
    }
  } catch (e) {}

  if (uriBoxes.length) {
    for (const t of rawLines) {
      for (const r of t.runs || []) {
        if (!r.text.trim()) continue;
        for (const { bbox: lb, uri } of uriBoxes) {
          const ix1 = Math.max(r.bbox.x, lb.x);
          const iy1 = Math.max(r.bbox.y, lb.y);
          const ix2 = Math.min(boxX2(r.bbox), boxX2(lb));
          const iy2 = Math.min(boxY2(r.bbox), boxY2(lb));
          if (ix2 > ix1 && iy2 > iy1) {
            const inter = (ix2 - ix1) * (iy2 - iy1);
            if (inter >= 0.4 * Math.max(1, boxArea(r.bbox))) {
              r.style.link_uri = uri;
              break;
            }
          }
        }
      }
      const nonWsLinks = (t.runs || []).filter((r) => r.text.trim()).map((r) => r.style.link_uri);
      if (nonWsLinks.length && nonWsLinks.every((lu) => lu && lu === nonWsLinks[0])) {
        t.style.link_uri = nonWsLinks[0];
      }
    }
  }

  const consumedVecIds = new Set();
  for (const v of vectors) {
    if (v.semantic_role === 'background_panel') continue;
    if (!['line', 'rect', 'path'].includes(v.shape_type)) continue;
    if (v.bbox.height > 2.6 || v.bbox.width < 1 || v.bbox.width < v.bbox.height * 1.1) continue;

    const matchedRuns = [];
    let matchedLine = null;
    for (const t of rawLines) {
      if (Math.abs(t.rotation || 0) > 2) continue;
      if (v.bbox.width > t.bbox.width + 12) continue;
      if (v.bbox.x < t.bbox.x - 4.5 || boxX2(v.bbox) > boxX2(t.bbox) + 6.5) continue;

      for (const r of t.runs || []) {
        if (!r.text.trim()) continue;
        const baseY = r.baseline_y != null ? r.baseline_y : r.bbox.y + r.style.font_size * 0.85;
        const yLow = baseY - 0.6;
        const yHigh = Math.max(boxY2(r.bbox) + 2.2, baseY + Math.max(2.2, r.style.font_size * 0.36));
        if (v.bbox.y < yLow || v.bbox.y > yHigh) continue;
        const ovX = Math.min(boxX2(v.bbox), boxX2(r.bbox)) - Math.max(v.bbox.x, r.bbox.x);
        if (ovX > 0 && (ovX >= r.bbox.width * 0.45 || ovX >= v.bbox.width * 0.45)) {
          matchedRuns.push(r);
          matchedLine = t;
        }
      }
    }
    if (matchedRuns.length && matchedLine) {
      for (const mr of matchedRuns) mr.style.underline = true;
      consumedVecIds.add(v.id);
    }
  }

  if (consumedVecIds.size) {
    for (const t of rawLines) {
      const nonWsU = (t.runs || []).filter((r) => r.text.trim()).map((r) => Boolean(r.style.underline));
      if (nonWsU.length && nonWsU.every(Boolean)) t.style.underline = true;
    }
    return vectors.filter((v) => !consumedVecIds.has(v.id));
  }
  return vectors;
}

function extractEmbeddedFonts(page, pw, ph) {
  const embeddedFontsData = {};
  try {
    const fontsDict = page.getObject?.()?.get?.('Resources', 'Font');
    if (!fontsDict || fontsDict.isNull()) return embeddedFontsData;

    fontsDict.forEach((fontRef) => {
      if (Object.keys(embeddedFontsData).length >= 24) return;
      try {
        const fontObj = fontRef.resolve ? fontRef.resolve() : fontRef;
        if (!fontObj?.isDictionary?.()) return;
        const rawName = fontObj.get('BaseFont')?.asName?.() || '';
        const cleanKey = rawName.includes('+') ? rawName.split('+', 2)[1].trim() : rawName.trim();
        if (!cleanKey) return;

        let fd = fontObj.get('FontDescriptor');
        if (!fd || fd.isNull()) {
          const desc = fontObj.get('DescendantFonts');
          if (desc && !desc.isNull() && desc.length > 0) {
            const firstDesc = desc.get(0);
            fd = firstDesc?.get?.('FontDescriptor');
          }
        }
        if (!fd || fd.isNull()) return;
        const resolvedFd = fd.resolve ? fd.resolve() : fd;
        const ff2 = resolvedFd.get('FontFile2');
        const ff3 = resolvedFd.get('FontFile3');
        const streamObj = ff2 && !ff2.isNull() ? ff2 : ff3 && !ff3.isNull() ? ff3 : null;
        if (!streamObj) return;

        const fontBuf = streamObj.readStream();
        const fontBytes = new Uint8Array(fontBuf.asUint8Array());
        fontBuf.destroy?.();
        if (!fontBytes || fontBytes.length === 0 || fontBytes.length > 600000) return;
        if (!fontHasPrintableAsciiCmap(fontBytes)) return;

        const isOtf = fontBytes[0] === 0x4f && fontBytes[1] === 0x54 && fontBytes[2] === 0x54 && fontBytes[3] === 0x4f;
        const mimeFont = isOtf ? 'font/otf' : 'font/ttf';
        let storeKey = cleanKey;
        let subIdx = 2;
        while (storeKey in embeddedFontsData) {
          storeKey = `${cleanKey}__sub${subIdx++}`;
        }
        embeddedFontsData[storeKey] = `data:${mimeFont};base64,${uint8ToBase64(fontBytes)}`;
      } catch (e) {}
    });
  } catch (e) {}
  return embeddedFontsData;
}

export async function extractNativePage(mupdf, doc, pageIndex, assetsRegistry = {}) {
  const page = doc.loadPage(pageIndex);
  const bounds = page.getBounds();
  const pw = Math.max(1, bounds[2] - bounds[0]);
  const ph = Math.max(1, bounds[3] - bounds[1]);
  const pageArea = Math.max(1, pw * ph);

  const cropBox = makeBox(bounds[0], bounds[1], pw, ph);
  const mediaBox = cloneBox(cropBox);

  const rawLines = [];
  const icons = [];
  const fontSubstitutions = {};
  const warnings = [];
  let lineSeq = 0;
  let fontIconSeq = 0;
  let blockIdx = -1;
  let lineIdx = -1;

  // 1. Native Text Extraction via StructuredText.walk()
  const st = page.toStructuredText('preserve-whitespace');
  let curLine = null;
  let curSpan = null;

  const flushSpan = () => {
    if (!curSpan || !curLine) return;
    if (curSpan.chars.length) curLine.spans.push(curSpan);
    curSpan = null;
  };

  const flushLine = () => {
    flushSpan();
    if (!curLine || !curLine.spans.length) {
      curLine = null;
      return;
    }
    const spans = [...curLine.spans];
    const dir = curLine.dir || [1, 0];
    if (dir[0] >= 0.7 && Math.abs(dir[1]) < 0.3 && spans.length > 1) {
      spans.sort((a, b) => a.bbox.x - b.bbox.x);
    }

    const lineTextParts = [];
    const runs = [];
    const styleCharCounts = new Map();
    let totalNonWsChars = 0;
    let normalWeightChars = 0;

    // Drop trailing whitespace-only spans so line bbox width is not padded invisibly
    while (spans.length && !spans[spans.length - 1].chars.join('').trim()) {
      spans.pop();
    }

    for (let sIdx = 0; sIdx < spans.length; sIdx++) {
      const sp = spans[sIdx];
      let stext = sp.chars.join('');
      if (!stext) continue;
      if (runs.length === 0) {
        stext = stext.replace(/^[\s\u00a0]+/, '');
        if (!stext) continue;
      }

      if (isIconSpan(stext, sp.fontName)) {
        fontIconSeq += 1;
        icons.push({
          id: `p${pageIndex}_ico_font_${fontIconSeq}`,
          kind: 'icon',
          source_type: 'font_icon',
          bbox: cloneBox(sp.bbox),
          rotation: 0,
          z_index: 65 + fontIconSeq,
          editable: true,
          svg_path: null,
          subpaths: [],
          asset_id: null,
          data_uri: '',
          original_font: sp.fontName,
          original_char: stext.trim(),
          style: { color: sp.colorHex, fill_color: sp.colorHex, font_size: Math.round(sp.fontSize * 100) / 100 },
          provenance: {
            origin: 'native',
            confidence: 0.99,
            source_engine: 'mupdf_wasm',
            recovery_method: 'font_glyph_raster',
            original_bbox: cloneBox(sp.bbox),
            original_text: stext,
          },
        });
        continue;
      }

      const mapped = mapPdfFontToWeb(sp.fontName, 0, sp.fontMeta);
      if (sp.fontName && mapped.substituted) {
        fontSubstitutions[sp.fontName] = mapped.family;
      }

      const styleObj = {
        font_family: mapped.family,
        original_font_name: sp.fontName,
        mapped_font_family: mapped.family,
        font_substituted: mapped.substituted,
        font_size: Math.round(sp.fontSize * 100) / 100,
        font_weight: mapped.weight,
        font_weight_css: mapped.cssWeight || mapped.weight,
        font_style: mapped.style,
        color: sp.colorHex,
        opacity: 1,
        align: 'left',
        line_height: 1.25,
        underline: false,
        linethrough: false,
        char_spacing: null,
        link_uri: null,
      };
      const nonWsLen = stext.replace(/[\s\u00a0]+/g, '').length;
      if (nonWsLen > 0) {
        totalNonWsChars += nonWsLen;
        if (styleObj.font_weight === 'normal') normalWeightChars += nonWsLen;
        const sKey = `${styleObj.font_family}|${styleObj.font_size}|${styleObj.font_weight}|${styleObj.font_weight_css}|${styleObj.font_style}|${styleObj.color}`;
        const prevEntry = styleCharCounts.get(sKey) || { count: 0, style: styleObj };
        prevEntry.count += nonWsLen;
        styleCharCounts.set(sKey, prevEntry);
      }

      runs.push({
        id: `p${pageIndex}_run_${blockIdx}_${lineIdx}_${sIdx}`,
        text: stext,
        bbox: cloneBox(sp.bbox),
        style: styleObj,
        baseline_y: sp.baselineY,
        direction: [dir[0], dir[1]],
      });
      lineTextParts.push(stext);
    }

    let dominantStyle = null;
    let dominantCount = -1;
    for (const entry of styleCharCounts.values()) {
      if (entry.count > dominantCount) {
        dominantCount = entry.count;
        dominantStyle = structuredClone(entry.style);
      }
    }
    if (dominantStyle && totalNonWsChars > 0 && normalWeightChars / totalNonWsChars >= 0.42) {
      dominantStyle.font_weight = 'normal';
      dominantStyle.font_weight_css = 'normal';
    }

    const fullText = lineTextParts.join('');
    if (fullText.trim() && runs.length) {
      lineSeq += 1;
      const rx1 = Math.min(...runs.map((r) => r.bbox.x));
      const ry1 = Math.min(...runs.map((r) => r.bbox.y));
      const rx2 = Math.max(...runs.map((r) => boxX2(r.bbox)));
      const ry2 = Math.max(...runs.map((r) => boxY2(r.bbox)));
      const lineBox = makeBox(rx1, ry1, Math.max(1, rx2 - rx1), Math.max(1, ry2 - ry1));
      const angleDeg = dir ? (Math.atan2(-dir[1], dir[0]) * 180) / Math.PI : 0;

      rawLines.push({
        id: `p${pageIndex}_txt_${lineSeq}`,
        kind: 'text',
        role: 'line',
        text: fullText,
        bbox: lineBox,
        rotation: Math.round(angleDeg * 100) / 100,
        z_index: 100 + lineSeq,
        reading_order: lineSeq,
        column_index: 0,
        editable: true,
        style: structuredClone(dominantStyle || { font_family: 'Helvetica', font_size: 10, color: '#000000' }),
        runs,
        provenance: {
          origin: 'native',
          confidence: 1,
          low_confidence: false,
          source_engine: 'mupdf_wasm',
          recovery_method: 'native_pdf',
          original_bbox: cloneBox(lineBox),
          original_text: fullText,
          dirty: false,
          deleted: false,
        },
      });
    }
    curLine = null;
  };

  st.walk({
    beginTextBlock() {
      blockIdx += 1;
      lineIdx = -1;
    },
    beginLine(bbox, _wmode, dir) {
      lineIdx += 1;
      curLine = { dir: dir || [1, 0], spans: [] };
      curSpan = null;
    },
    onChar(c, origin, font, size, quad, color) {
      if (!curLine) return;
      // Do not open the first visible span on a leading space glyph; preserve exact visual left X
      if (!curSpan && curLine.spans.length === 0 && (c === ' ' || c === '\u00a0')) return;
      const qBox = quadToBox(quad);
      const fname = font?.getName?.() || '';
      const fMeta = {
        bold: Boolean(font?.isBold?.()),
        italic: Boolean(font?.isItalic?.()),
        mono: Boolean(font?.isMono?.()),
        serif: Boolean(font?.isSerif?.()),
      };
      const colorHex = colorArrayToHex(color);
      const sizeKey = Math.round((size || 10) * 10);
      const spanKey = `${fname}|${fMeta.bold}|${fMeta.italic}|${sizeKey}|${colorHex}`;

      if (!curSpan || curSpan.key !== spanKey || isIconSpan(c, fname) !== curSpan.isIcon) {
        flushSpan();
        curSpan = {
          key: spanKey,
          fontName: fname,
          fontMeta: fMeta,
          fontSize: size || 10,
          colorHex,
          baselineY: origin ? origin[1] : qBox.y + (size || 10) * 0.85,
          bbox: cloneBox(qBox),
          chars: [],
          lastX2: boxX2(qBox),
          isIcon: isIconSpan(c, fname),
        };
      } else {
        // Insert space if MuPDF reported horizontal word jump without whitespace char
        const prevCh = curSpan.chars.length ? curSpan.chars[curSpan.chars.length - 1] : '';
        if (c !== ' ' && c !== '\u00a0' && prevCh && prevCh !== ' ' && prevCh !== '\u00a0') {
          const gap = qBox.x - curSpan.lastX2;
          if (gap > (size || 10) * 0.25) {
            curSpan.chars.push(' ');
          }
        }
        curSpan.bbox = makeBox(
          Math.min(curSpan.bbox.x, qBox.x),
          Math.min(curSpan.bbox.y, qBox.y),
          Math.max(boxX2(curSpan.bbox), boxX2(qBox)) - Math.min(curSpan.bbox.x, qBox.x),
          Math.max(boxY2(curSpan.bbox), boxY2(qBox)) - Math.min(curSpan.bbox.y, qBox.y)
        );
      }
      curSpan.chars.push(c);
      curSpan.lastX2 = boxX2(qBox);
    },
    endLine() {
      flushLine();
    },
  });

  // Deduplicate double-drawn native text lines
  let dedupedLines = rawLines;
  const suppressedDupBboxes = [];
  if (rawLines.length > 1) {
    dedupedLines = [];
    for (const cand of rawLines) {
      let dupFound = false;
      for (let i = 0; i < dedupedLines.length; i++) {
        const kept = dedupedLines[i];
        if (textsAreSpatialDuplicates(cand.bbox, cand.text, kept.bbox, kept.text)) {
          dupFound = true;
          if (cand.style.font_weight === 'bold' && kept.style.font_weight !== 'bold') {
            suppressedDupBboxes.push(cloneBox(kept.bbox));
            dedupedLines[i] = cand;
          } else {
            suppressedDupBboxes.push(cloneBox(cand.bbox));
          }
          break;
        }
      }
      if (!dupFound) dedupedLines.push(cand);
    }
  }

  // 2. Capture Images & Vectors & Clips in single Device pass
  const clipStack = [];
  const curvedClips = [];
  const rawImages = [];
  const rawVectors = [];
  const zeroStroke = new mupdf.StrokeState({ lineCap: 'Butt', lineJoin: 'Miter', lineWidth: 0, miterLimit: 10 });

  const dev = new mupdf.Device({
    clipPath(path, _eo, ctm) {
      const { cmds } = walkPathTransformed(path, ctm, 0, 0);
      const b = cmds.length ? computeTightCmdsBounds(cmds) : path.getBounds(zeroStroke, ctm);
      const box = makeBox(b[0], b[1], Math.max(0.5, b[2] - b[0]), Math.max(0.5, b[3] - b[1]));
      clipStack.push({ box, hasCurve: cmds.some((c) => c.op === 'C'), cmds });
      if (cmds.some((c) => c.op === 'C')) {
        curvedClips.push({ box, cmds });
      }
    },
    clipStrokePath(path, stroke, ctm) {
      const b = path.getBounds(stroke, ctm);
      clipStack.push({ box: makeBox(b[0], b[1], Math.max(0.5, b[2] - b[0]), Math.max(0.5, b[3] - b[1])), hasCurve: false, cmds: [] });
    },
    clipImageMask(_im, ctm) {
      clipStack.push({ box: unitSquareToBox(ctm), hasCurve: false, cmds: [] });
    },
    popClip() {
      clipStack.pop();
    },
    fillImage(image, ctm, alpha) {
      rawImages.push({ image, ctm: [...ctm], alpha, bbox: unitSquareToBox(ctm) });
    },
    fillPath(path, evenOdd, ctm, colorspace, color, alpha) {
      const { cmds } = walkPathTransformed(path, ctm, 0, 0);
      const b = cmds.length ? computeTightCmdsBounds(cmds) : path.getBounds(zeroStroke, ctm);
      const rw = Math.max(0.5, b[2] - b[0]);
      const rh = Math.max(0.5, b[3] - b[1]);
      const fillHex = colorArrayToHex(color, colorspace?.getName?.() || '');
      if (rw * rh >= pageArea * 0.92 && fillHex.toLowerCase() === '#ffffff') return;

      const svgPath = cmdsToSvgPath(cmds, b[0], b[1]);
      rawVectors.push({
        bbox: makeBox(b[0], b[1], rw, rh),
        svgPath,
        cmds,
        fillHex,
        strokeHex: null,
        strokeWidth: 0,
        opacity: Math.round((alpha ?? 1) * 100) / 100,
        evenOdd: Boolean(evenOdd),
        dashes: null,
        clipBox: clipStack.length ? cloneBox(clipStack[clipStack.length - 1].box) : null,
      });
    },
    strokePath(path, stroke, ctm, colorspace, color, alpha) {
      const b = path.getBounds(stroke, ctm);
      const rw = Math.max(0.5, b[2] - b[0]);
      const rh = Math.max(0.5, b[3] - b[1]);
      const strokeHex = colorArrayToHex(color, colorspace?.getName?.() || '');
      const lw = stroke?.getLineWidth?.() || 0.75;
      const dashesArr = stroke?.getDashes?.();
      const dashes = dashesArr && dashesArr.length ? `[ ${dashesArr.join(' ')} ] 0` : null;

      const { svgPath, cmds } = walkPathTransformed(path, ctm, b[0], b[1]);
      rawVectors.push({
        bbox: makeBox(b[0], b[1], rw, rh),
        svgPath,
        cmds,
        fillHex: null,
        strokeHex,
        strokeWidth: Math.round(lw * 100) / 100,
        opacity: Math.round((alpha ?? 1) * 100) / 100,
        evenOdd: false,
        dashes,
        clipBox: clipStack.length ? cloneBox(clipStack[clipStack.length - 1].box) : null,
      });
    },
  });
  page.run(dev, mupdf.Matrix.identity);
  dev.close();

  // Process extracted images (dedup, masks, curved clip, role classification)
  const images = [];
  const seenSameSpot = [];
  let imgIconSeq = 0;

  for (let idxImg = 0; idxImg < rawImages.length; idxImg++) {
    const entry = rawImages[idxImg];
    const bbox = entry.bbox;
    if (seenSameSpot.some((sb) => boxIou(bbox, sb) > 0.97)) continue;
    seenSameSpot.push(bbox);

    try {
      const im = entry.image;
      let { bytes: finalBytes, width: natW, height: natH, hasAlpha, hasMask } = resolveImageToPngBytes(mupdf, im);
      let clipApplied = false;
      if (curvedClips.length) {
        for (const cc of curvedClips) {
          if (boxIou(bbox, cc.box) >= 0.65) {
            const clipped = applyCurvedClipMask(mupdf, finalBytes, cc.cmds, bbox);
            if (clipped) {
              finalBytes = clipped.bytes;
              natW = clipped.width;
              natH = clipped.height;
              hasAlpha = true;
              clipApplied = true;
              break;
            }
          }
        }
      }
      if (!finalBytes || !finalBytes.length) continue;

      const digest = await sha256Hex(finalBytes, 16);
      const assetId = `asset_${digest}`;
      if (assetsRegistry[assetId]) {
        assetsRegistry[assetId].occurrence_count += 1;
      } else {
        assetsRegistry[assetId] = {
          asset_id: assetId,
          digest,
          mime_type: 'image/png',
          data_uri: `data:image/png;base64,${uint8ToBase64(finalBytes)}`,
          natural_width: natW,
          natural_height: natH,
          has_alpha: hasAlpha,
          has_soft_mask: hasMask || clipApplied,
          color_space: hasAlpha ? 'RGBA' : 'RGB',
          xres: im.getXResolution?.() || 72,
          yres: im.getYResolution?.() || 72,
          bpc: im.getBitsPerComponent?.() || 8,
          origin: 'native',
          occurrence_count: 1,
        };
      }

      const role = classifyImageRole(bbox, pw, ph, finalBytes);
      if (role === 'image_icon') {
        imgIconSeq += 1;
        icons.push({
          id: `p${pageIndex}_ico_img_${imgIconSeq}`,
          kind: 'icon',
          source_type: 'image_icon',
          bbox,
          rotation: 0,
          z_index: 62 + imgIconSeq,
          editable: true,
          asset_id: assetId,
          data_uri: '',
          provenance: {
            origin: 'native',
            confidence: 1,
            source_engine: 'mupdf_wasm',
            recovery_method: 'embedded_image_icon',
            original_bbox: cloneBox(bbox),
          },
        });
        continue;
      }

      const isBg = role === 'background_image';
      images.push({
        id: `p${pageIndex}_img_${idxImg + 1}`,
        kind: 'image',
        asset_id: assetId,
        data_uri: '',
        semantic_role: role,
        bbox,
        rotation: 0,
        transform: entry.ctm,
        z_index: isBg ? 5 : 30 + idxImg,
        editable: !isBg,
        is_page_background: isBg,
        is_profile_photo: role === 'profile_photo',
        has_alpha: hasAlpha,
        has_soft_mask: hasMask || clipApplied,
        color_space: hasAlpha ? 'RGBA' : 'RGB',
        mime_type: 'image/png',
        natural_width: natW,
        natural_height: natH,
        crop_box: null,
        provenance: {
          origin: 'native',
          confidence: 1,
          source_engine: 'mupdf_wasm',
          recovery_method: clipApplied ? 'native_image_clipped' : 'native_image_device',
          original_bbox: cloneBox(bbox),
        },
      });
    } catch (e) {
      warnings.push(`Image ${idxImg + 1} extraction skipped: ${e.message || e}`);
    }
  }

  // Classify extracted VectorObjects
  let vectors = [];
  rawVectors.forEach((rv, dIdx) => {
    const rw = rv.bbox.width;
    const rh = rv.bbox.height;
    let shapeType = 'rect';
    let semanticRole = 'shape';
    let pts = [];
    let strokeHex = rv.strokeHex;
    let strokeWidth = rv.strokeWidth;

    const lineCmds = rv.cmds.filter((c) => c.op === 'L');
    if (rv.cmds.length === 2 && rv.cmds[0].op === 'M' && lineCmds.length === 1) {
      shapeType = 'line';
      semanticRole = 'divider';
      if (strokeWidth <= 0) strokeWidth = 0.75;
      if (!strokeHex) strokeHex = rv.fillHex || '#000000';
      pts = [
        [rv.cmds[0].x, rv.cmds[0].y],
        [lineCmds[0].x, lineCmds[0].y],
      ];
    } else if (rh <= 2.6 && rw >= 1.2 && rw >= rh * 1.15 && !strokeHex && rv.fillHex) {
      shapeType = 'line';
      semanticRole = 'divider';
      pts = [
        [rv.bbox.x, rv.bbox.y + rh / 2],
        [boxX2(rv.bbox), rv.bbox.y + rh / 2],
      ];
      strokeHex = rv.fillHex;
      strokeWidth = Math.max(0.45, rh);
    } else if (rw <= 2.6 && rh >= 1.2 && rh >= rw * 1.15 && !strokeHex && rv.fillHex) {
      shapeType = 'line';
      semanticRole = 'divider';
      pts = [
        [rv.bbox.x + rw / 2, rv.bbox.y],
        [rv.bbox.x + rw / 2, boxY2(rv.bbox)],
      ];
      strokeHex = rv.fillHex;
      strokeWidth = Math.max(0.45, rw);
    } else if (isCircularCmds(rv.cmds, rw, rh)) {
      shapeType = 'circle';
    } else if (!isSimpleAxisRectCmds(rv.cmds)) {
      shapeType = 'path';
      semanticRole = 'vector_graphic';
    }

    const isBgPanel = rw * rh > pageArea * 0.06 && rv.fillHex != null;
    if (isBgPanel) semanticRole = 'background_panel';

    const sp = {
      svg_path: rv.svgPath,
      fill_color: rv.fillHex,
      stroke_color: strokeHex,
      stroke_width: strokeWidth,
      opacity: rv.opacity,
      even_odd: rv.evenOdd,
      dashes: rv.dashes,
      commands: rv.cmds.slice(0, 64),
    };

    vectors.push({
      id: `p${pageIndex}_vec_${dIdx + 1}`,
      kind: 'vector',
      shape_type: shapeType,
      semantic_role: semanticRole,
      bbox: rv.bbox,
      rotation: 0,
      z_index: isBgPanel ? 8 : 22,
      editable: !isBgPanel,
      points: pts,
      svg_path: rv.svgPath,
      subpaths: rv.svgPath ? [sp] : [],
      dashes: rv.dashes,
      even_odd: rv.evenOdd,
      clip_bbox: rv.clipBox,
      style: {
        color: strokeHex || rv.fillHex || '#000000',
        fill_color: rv.fillHex,
        stroke_color: strokeHex,
        stroke_width: strokeWidth,
        opacity: rv.opacity,
      },
      provenance: {
        origin: 'native',
        confidence: 1,
        source_engine: 'mupdf_wasm',
        recovery_method: 'native_vector_drawing',
        original_bbox: cloneBox(rv.bbox),
      },
    });
  });

  // Cluster small multi-path vector icons (phone, github, linkedin, envelope)
  const clustered = clusterVectorIcons(vectors, pageIndex);
  vectors = clustered.vectors;
  icons.push(...clustered.icons);

  // Attach links + fragmented underlines
  vectors = attachLinksAndUnderlines(page, dedupedLines, vectors);

  // Extract embedded TTF/OTF fonts for Fabric exact font rendering
  const embeddedFontsData = extractEmbeddedFonts(page, pw, ph);

  // Render every icon cleanly as a transparent PNG VisualAsset so Fabric displays icons crisply
  for (const ico of icons) {
    if (ico.asset_id && assetsRegistry[ico.asset_id]?.has_alpha) continue;
    try {
      const clipR = makeBox(
        Math.max(0, ico.bbox.x),
        Math.max(0, ico.bbox.y),
        Math.min(pw, boxX2(ico.bbox)) - Math.max(0, ico.bbox.x),
        Math.min(ph, boxY2(ico.bbox)) - Math.max(0, ico.bbox.y)
      );
      if (clipR.width < 1 || clipR.height < 1) continue;
      const targetDpi = Math.max(240, Math.min(360, Math.round((48 / Math.max(1, Math.min(ico.bbox.width, ico.bbox.height))) * 72)));
      const pixIco = renderPageClipToPixmap(mupdf, page, clipR, targetDpi, false);
      let padSample = null;
      if (Math.max(ico.bbox.width, ico.bbox.height) <= 12) {
        const padR = makeBox(
          Math.max(0, clipR.x - 1.5),
          Math.max(0, clipR.y - 1.5),
          Math.min(pw, boxX2(clipR) + 1.5) - Math.max(0, clipR.x - 1.5),
          Math.min(ph, boxY2(clipR) + 1.5) - Math.max(0, clipR.y - 1.5)
        );
        const padPix = renderPageClipToPixmap(mupdf, page, padR, targetDpi, false);
        padSample = new Uint8Array(padPix.getPixels());
        padSample._w = padPix.getWidth();
        padSample._h = padPix.getHeight();
        padSample._n = padPix.getNumberOfComponents();
      }
      const pngBytes = keyBackgroundToTransparentPng(mupdf, pixIco, padSample);
      if (!pngBytes) continue;

      const dig = await sha256Hex(pngBytes, 16);
      const aid = `asset_${dig}`;
      if (assetsRegistry[aid]) {
        assetsRegistry[aid].occurrence_count += 1;
      } else {
        assetsRegistry[aid] = {
          asset_id: aid,
          digest: dig,
          mime_type: 'image/png',
          data_uri: `data:image/png;base64,${uint8ToBase64(pngBytes)}`,
          natural_width: pixIco.getWidth(),
          natural_height: pixIco.getHeight(),
          has_alpha: true,
          has_soft_mask: false,
          color_space: 'RGBA',
          xres: targetDpi,
          yres: targetDpi,
          bpc: 8,
          origin: 'native',
          occurrence_count: 1,
        };
      }
      ico.asset_id = aid;
    } catch (e) {}
  }

  let rotation = 0;
  try {
    const rotObj = page.getObject?.()?.getInheritable?.('Rotate');
    if (rotObj && !rotObj.isNull()) rotation = rotObj.asNumber();
  } catch (e) {}

  return {
    width_pt: pw,
    height_pt: ph,
    rotation,
    crop_box: cropBox,
    media_box: mediaBox,
    lines: dedupedLines,
    images,
    icons,
    vectors,
    suppressed_duplicate_bboxes: suppressedDupBboxes,
    embedded_fonts_data: embeddedFontsData,
    font_substitutions: fontSubstitutions,
    warnings,
  };
}
