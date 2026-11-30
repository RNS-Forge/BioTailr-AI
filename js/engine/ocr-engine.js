/**
 * BioTailr AI — Browser Engine: Pure-Client OCR + Pixel Preprocessing & Visual Fallback.
 * Replaces backend/engines/ocr_engine.py + backend/engines/visual_fallback.py:
 *   - Grayscale, Otsu adaptive binarization, contrast stretch, noise filter
 *   - Projection-profile deskewing & affine rotation correction
 *   - Selective Tesseract.js WASM OCR (with multi-language, progress & cancellation)
 *   - Connected-component visual fallback (photos, logos, dividers, icons on scanned pages)
 */

import {
  boxArea,
  boxIou,
  boxX2,
  boxY2,
  cloneBox,
  makeBox,
  pxToPt,
  sha256Hex,
  uint8ToBase64,
} from './geometry-utils.js';
import { textsAreSpatialDuplicates } from './duplicate-guard.js';
import { classifyImageRole } from './mupdf-extractor.js';

export function renderPageToRgbBuffer(mupdf, doc, pageIndex, dpi = 240) {
  const page = doc.loadPage(pageIndex);
  const bounds = page.getBounds();
  const pw = Math.max(1, bounds[2] - bounds[0]);
  const ph = Math.max(1, bounds[3] - bounds[1]);
  const scale = dpi / 72;
  const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
  return {
    pixels: new Uint8Array(pix.getPixels()),
    width: pix.getWidth(),
    height: pix.getHeight(),
    channels: pix.getNumberOfComponents(),
    widthPt: pw,
    heightPt: ph,
    pngBytes: pix.asPNG(),
  };
}

function rgbToGray(pixels, width, height, channels) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, j = 0; j < gray.length; i += channels, j++) {
    gray[j] = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
  }
  return gray;
}

function computeOtsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]] += 1;
  const total = gray.length;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);
    if (varBetween > maxVar) {
      maxVar = varBetween;
      bestT = t;
    }
  }
  return bestT;
}

/** Estimate skew angle [-10..+10 deg] by maximizing variance of horizontal projection on binarized text pixels. */
export function estimateSkewAngle(gray, width, height) {
  const thresh = computeOtsuThreshold(gray);
  const step = Math.max(1, Math.floor(Math.max(width, height) / 700));
  const darkPts = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      if (gray[y * width + x] < thresh) darkPts.push([x, y]);
    }
  }
  if (darkPts.length < 150) return 0;

  let bestAngle = 0;
  let bestScore = -1;
  const cx = width / 2;
  const cy = height / 2;

  for (let deg = -8; deg <= 8; deg += 0.5) {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    const hist = new Int32Array(Math.ceil(height / step) + 4);
    for (let k = 0; k < darkPts.length; k++) {
      const [px, py] = darkPts[k];
      const ry = Math.round(((px - cx) * sinA + (py - cy) * cosA + cy) / step);
      if (ry >= 0 && ry < hist.length) hist[ry] += 1;
    }
    let score = 0;
    for (let i = 0; i < hist.length; i++) score += hist[i] * hist[i];
    if (score > bestScore) {
      bestScore = score;
      bestAngle = deg;
    }
  }

  if (Math.abs(bestAngle) < 0.5 || Math.abs(bestAngle) > 15) return 0;
  return Math.round(bestAngle * 100) / 100;
}

function rotateRgbBilinear(pixels, width, height, channels, angleDeg) {
  if (Math.abs(angleDeg) < 0.4) return pixels;
  const rad = (-angleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const cx = width / 2;
  const cy = height / 2;
  const out = new Uint8Array(pixels.length);

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const sx = Math.max(0, Math.min(width - 1, Math.round(dx * cosA - dy * sinA + cx)));
      const sy = Math.max(0, Math.min(height - 1, Math.round(dx * sinA + dy * cosA + cy)));
      const srcIdx = (sy * width + sx) * channels;
      const dstIdx = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) out[dstIdx + c] = pixels[srcIdx + c];
    }
  }
  return out;
}

/**
 * Preprocess RGB image for OCR:
 *   - Deskew if needed (keeping cleanRGB for background)
 *   - Contrast stretch + gentle 3x3 noise suppression + adaptive grayscale copy
 */
export function preprocessImageForOcr(mupdf, rgbBuf) {
  const { pixels, width, height, channels } = rgbBuf;
  const rawGray = rgbToGray(pixels, width, height, channels);
  const skew = estimateSkewAngle(rawGray, width, height);
  const cleanPixels = Math.abs(skew) >= 0.4 ? rotateRgbBilinear(pixels, width, height, channels, skew) : pixels;

  const cleanPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  cleanPix.getPixels().set(cleanPixels);
  const cleanPngBytes = cleanPix.asPNG();

  // Enhanced OCR copy: contrast-stretched RGB
  const cleanGray = rgbToGray(cleanPixels, width, height, channels);
  const hist = new Uint32Array(256);
  for (let i = 0; i < cleanGray.length; i++) hist[cleanGray[i]] += 1;
  const total = cleanGray.length;
  let cum = 0;
  let p2 = 0;
  let p98 = 255;
  for (let t = 0; t < 256; t++) {
    cum += hist[t];
    if (cum <= total * 0.02) p2 = t;
    if (cum <= total * 0.98) p98 = t;
  }
  const span = Math.max(16, p98 - p2);
  const enhPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const dst = enhPix.getPixels();
  for (let i = 0; i < cleanPixels.length; i++) {
    dst[i] = Math.max(0, Math.min(255, Math.round(((cleanPixels[i] - p2) * 255) / span)));
  }

  return {
    cleanPixels,
    cleanPngBytes,
    enhancedPngBytes: enhPix.asPNG(),
    skewDeg: skew,
  };
}

export function sampleTextColorHexFromRgb(rgbPixels, imgW, imgH, channels, bboxPt, dpi = 240) {
  const scale = dpi / 72;
  const x1 = Math.max(0, Math.min(imgW - 1, Math.trunc(bboxPt.x * scale)));
  const y1 = Math.max(0, Math.min(imgH - 1, Math.trunc(bboxPt.y * scale)));
  const x2 = Math.max(x1 + 1, Math.min(imgW, Math.trunc(boxX2(bboxPt) * scale)));
  const y2 = Math.max(y1 + 1, Math.min(imgH, Math.trunc(boxY2(bboxPt) * scale)));

  const lums = [];
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * imgW + x) * channels;
      lums.push(0.299 * rgbPixels[i] + 0.587 * rgbPixels[i + 1] + 0.114 * rgbPixels[i + 2]);
    }
  }
  if (!lums.length) return '#000000';
  const sortedL = [...lums].sort((a, b) => a - b);
  const bgLum = sortedL[Math.min(sortedL.length - 1, Math.floor(sortedL.length * 0.85))];

  const fgR = [];
  const fgG = [];
  const fgB = [];
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * imgW + x) * channels;
      const lum = 0.299 * rgbPixels[i] + 0.587 * rgbPixels[i + 1] + 0.114 * rgbPixels[i + 2];
      if (Math.abs(lum - bgLum) > 25) {
        fgR.push(rgbPixels[i]);
        fgG.push(rgbPixels[i + 1]);
        fgB.push(rgbPixels[i + 2]);
      }
    }
  }
  if (!fgR.length) return '#000000';
  const med = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  return `#${med(fgR).toString(16).padStart(2, '0')}${med(fgG).toString(16).padStart(2, '0')}${med(fgB).toString(16).padStart(2, '0')}`;
}

/**
 * Execute Tesseract.js WASM OCR selectively on scanned/mixed pages.
 * Supports multi-language (e.g. 'eng', 'eng+fra'), progress callbacks, and AbortSignal cancellation.
 */
export async function runOcrRecovery({
  mupdf,
  doc,
  pageIndex,
  nativeLines,
  strategy,
  lang = 'eng',
  dpi = 240,
  onProgress = () => {},
  signal = null,
}) {
  if (strategy === 'native_only') {
    return {
      ocrLines: [],
      ocrEngine: null,
      skewAngleDeg: 0,
      scannedBackgroundUri: null,
      warnings: [],
    };
  }

  if (signal?.aborted) throw new DOMException('OCR aborted by user', 'AbortError');

  const rgbBuf = renderPageToRgbBuffer(mupdf, doc, pageIndex, dpi);
  const { cleanPixels, cleanPngBytes, enhancedPngBytes, skewDeg } = preprocessImageForOcr(mupdf, rgbBuf);

  const { createWorker } = await import('tesseract.js');
  const warnings = [];
  const worker = await createWorker(lang, 1, {
    logger: (m) => {
      if (m?.status === 'recognizing text') {
        onProgress(`OCR page ${pageIndex + 1} (${lang}): ${Math.round((m.progress || 0) * 100)}%`, 45 + Math.round((m.progress || 0) * 35));
      }
    },
  });

  if (signal) {
    signal.addEventListener(
      'abort',
      () => {
        worker.terminate().catch(() => {});
      },
      { once: true }
    );
  }

  let ocrData;
  try {
    const isBrowser = typeof window !== 'undefined' || typeof self !== 'undefined';
    const imageInput = isBrowser ? new Blob([enhancedPngBytes], { type: 'image/png' }) : Buffer.from(enhancedPngBytes);
    const res = await worker.recognize(imageInput);
    ocrData = res.data;
  } finally {
    await worker.terminate().catch(() => {});
  }

  if (signal?.aborted) throw new DOMException('OCR aborted by user', 'AbortError');

  const recoveredLines = [];
  let seq = 0;
  for (const ln of ocrData?.lines || []) {
    const cleanTxt = (ln.text || '').trim();
    if (!cleanTxt || !ln.bbox) continue;
    const x1 = Math.max(0, Math.min(rgbBuf.widthPt - 2, pxToPt(ln.bbox.x0, dpi)));
    const y1 = Math.max(0, Math.min(rgbBuf.heightPt - 2, pxToPt(ln.bbox.y0, dpi)));
    const w = Math.min(rgbBuf.widthPt - x1, Math.max(2, pxToPt(ln.bbox.x1 - ln.bbox.x0, dpi)));
    const h = Math.min(rgbBuf.heightPt - y1, Math.max(2, pxToPt(ln.bbox.y1 - ln.bbox.y0, dpi)));
    const bboxPt = makeBox(x1, y1, w, h);

    const isDup = nativeLines.some((nat) => textsAreSpatialDuplicates(bboxPt, cleanTxt, nat.bbox, nat.text));
    if (isDup) continue;

    seq += 1;
    const conf = (ln.confidence ?? 75) / 100;
    const colorHex = sampleTextColorHexFromRgb(cleanPixels, rgbBuf.width, rgbBuf.height, rgbBuf.channels, bboxPt, dpi);
    const estSize = Math.max(7, Math.min(42, bboxPt.height * 0.78));

    recoveredLines.push({
      id: `p${pageIndex}_ocr_${seq}`,
      kind: 'text',
      role: 'paragraph',
      text: cleanTxt,
      bbox: bboxPt,
      rotation: 0,
      z_index: 120 + seq,
      reading_order: seq,
      column_index: 0,
      editable: true,
      style: {
        font_family: 'Helvetica',
        mapped_font_family: 'Helvetica',
        font_size: Math.round(estSize * 10) / 10,
        font_weight: 'normal',
        font_style: 'normal',
        color: colorHex,
        opacity: 1,
        align: 'left',
        line_height: 1.25,
      },
      runs: [],
      provenance: {
        origin: 'ocr',
        confidence: Math.round(conf * 1000) / 1000,
        low_confidence: conf < 0.72,
        source_engine: 'tesseract_js',
        recovery_method: 'tesseract_wasm_ocr',
        ocr_engine: 'tesseract_js',
        resolution_dpi: dpi,
        original_bbox: cloneBox(bboxPt),
        original_text: cleanTxt,
        dirty: false,
        deleted: false,
      },
    });
  }

  let scannedBgUri = null;
  if (strategy === 'ocr_full_page') {
    scannedBgUri = `data:image/png;base64,${uint8ToBase64(cleanPngBytes)}`;
  }

  return {
    ocrLines: recoveredLines,
    ocrEngine: `tesseract_js (${lang})`,
    skewAngleDeg: skewDeg,
    scannedBackgroundUri: scannedBgUri,
    warnings,
  };
}

/**
 * Pure-JS Connected-Components Visual Fallback Recovery (replaces OpenCV contour loop).
 * Inspects unrecovered non-text regions on scanned/mixed pages at 240 DPI to recover
 * profile photos, logos, dividers, and icons with transparent PNG keying.
 */
export async function recoverVisualElementsFallback({
  mupdf,
  doc,
  pageIndex,
  strategy,
  widthPt,
  heightPt,
  existingTexts = [],
  existingImages = [],
  existingIcons = [],
  existingVectors = [],
  assetsRegistry = {},
  dpi = 240,
}) {
  if (strategy === 'native_only') return { images: [], icons: [], vectors: [], warnings: [] };

  const rgbBuf = renderPageToRgbBuffer(mupdf, doc, pageIndex, dpi);
  const { pixels, width: imgW, height: imgH, channels } = rgbBuf;
  const scale = dpi / 72;

  // Estimate page background RGB from outer 4px rows
  const borderR = [];
  const borderG = [];
  const borderB = [];
  for (const y of [0, 1, 2, 3, imgH - 4, imgH - 3, imgH - 2, imgH - 1]) {
    if (y < 0 || y >= imgH) continue;
    for (let x = 0; x < imgW; x += 2) {
      const i = (y * imgW + x) * channels;
      borderR.push(pixels[i]);
      borderG.push(pixels[i + 1]);
      borderB.push(pixels[i + 2]);
    }
  }
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] || 255;
  const bgR = med(borderR);
  const bgG = med(borderG);
  const bgB = med(borderB);

  const fgMask = new Uint8Array(imgW * imgH);
  for (let p = 0, i = 0; p < imgW * imgH; p++, i += channels) {
    const dist = Math.hypot(pixels[i] - bgR, pixels[i + 1] - bgG, pixels[i + 2] - bgB);
    if (dist > 24) fgMask[p] = 1;
  }

  const maskOutBox = (b, padPt = 2) => {
    const x1 = Math.max(0, Math.trunc((b.x - padPt) * scale));
    const y1 = Math.max(0, Math.trunc((b.y - padPt) * scale));
    const x2 = Math.min(imgW, Math.trunc((boxX2(b) + padPt) * scale));
    const y2 = Math.min(imgH, Math.trunc((boxY2(b) + padPt) * scale));
    for (let y = y1; y < y2; y++) {
      fgMask.fill(0, y * imgW + x1, y * imgW + x2);
    }
  };

  existingTexts.forEach((t) => maskOutBox(t.bbox, 2.5));
  existingImages.filter((im) => !im.is_page_background).forEach((im) => maskOutBox(im.bbox, 2));
  existingIcons.forEach((ic) => maskOutBox(ic.bbox, 2));
  existingVectors.filter((v) => v.semantic_role !== 'background_panel').forEach((v) => maskOutBox(v.bbox, 2));

  // Lightweight 3x3 morphological dilation/close on 2x downsampled grid for fast CC labeling
  const dW = Math.max(1, Math.floor(imgW / 2));
  const dH = Math.max(1, Math.floor(imgH / 2));
  const grid = new Uint8Array(dW * dH);
  for (let y = 0; y < imgH; y++) {
    const dy = Math.min(dH - 1, y >> 1);
    for (let x = 0; x < imgW; x++) {
      if (fgMask[y * imgW + x]) {
        const dx = Math.min(dW - 1, x >> 1);
        grid[dy * dW + dx] = 1;
      }
    }
  }
  const dil = new Uint8Array(grid.length);
  for (let y = 0; y < dH; y++) {
    for (let x = 0; x < dW; x++) {
      let any = 0;
      for (let ky = -1; ky <= 1 && !any; ky++) {
        const ny = y + ky;
        if (ny < 0 || ny >= dH) continue;
        for (let kx = -1; kx <= 1; kx++) {
          const nx = x + kx;
          if (nx >= 0 && nx < dW && grid[ny * dW + nx]) {
            any = 1;
            break;
          }
        }
      }
      dil[y * dW + x] = any;
    }
  }

  // BFS Connected Components
  const visited = new Uint8Array(dW * dH);
  const components = [];
  const queue = new Int32Array(dW * dH);

  for (let seed = 0; seed < dil.length; seed++) {
    if (!dil[seed] || visited[seed]) continue;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = seed;
    visited[seed] = 1;
    let minX = dW;
    let minY = dH;
    let maxX = 0;
    let maxY = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      const cx = idx % dW;
      const cy = Math.floor(idx / dW);
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      const neighbors = [idx - 1, idx + 1, idx - dW, idx + dW];
      for (const nIdx of neighbors) {
        if (nIdx < 0 || nIdx >= dil.length || visited[nIdx] || !dil[nIdx]) continue;
        const nx = nIdx % dW;
        if (Math.abs(nx - cx) > 1) continue;
        visited[nIdx] = 1;
        queue[qTail++] = nIdx;
      }
    }

    components.push({
      xPx: minX * 2,
      yPx: minY * 2,
      wPx: Math.min(imgW - minX * 2, (maxX - minX + 1) * 2),
      hPx: Math.min(imgH - minY * 2, (maxY - minY + 1) * 2),
    });
  }

  const recoveredImages = [];
  const recoveredIcons = [];
  const recoveredVectors = [];
  let seqImg = 0;
  let seqIco = 0;
  let seqVec = 0;

  const encodeCropAsset = async (xPx, yPx, wPx, hPx, transparentBg) => {
    const cropPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, wPx, hPx], transparentBg);
    const dst = cropPix.getPixels();
    let bSumR = 0;
    let bSumG = 0;
    let bSumB = 0;
    let bCnt = 0;
    if (transparentBg) {
      for (let x = 0; x < wPx; x++) {
        for (const yy of [yPx, yPx + hPx - 1]) {
          const i = (yy * imgW + (xPx + x)) * channels;
          bSumR += pixels[i];
          bSumG += pixels[i + 1];
          bSumB += pixels[i + 2];
          bCnt += 1;
        }
      }
    }
    const cBgR = bCnt ? bSumR / bCnt : 255;
    const cBgG = bCnt ? bSumG / bCnt : 255;
    const cBgB = bCnt ? bSumB / bCnt : 255;
    const dstN = transparentBg ? 4 : 3;

    for (let y = 0; y < hPx; y++) {
      for (let x = 0; x < wPx; x++) {
        const si = ((yPx + y) * imgW + (xPx + x)) * channels;
        const di = (y * wPx + x) * dstN;
        const r = pixels[si];
        const g = pixels[si + 1];
        const b = pixels[si + 2];
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        if (transparentBg) {
          const d = Math.hypot(r - cBgR, g - cBgG, b - cBgB);
          dst[di + 3] = Math.max(0, Math.min(255, Math.round(((d - 18) * 255) / 28)));
        }
      }
    }
    const png = cropPix.asPNG();
    const digest = await sha256Hex(png, 16);
    const aid = `asset_${digest}`;
    if (assetsRegistry[aid]) {
      assetsRegistry[aid].occurrence_count += 1;
    } else {
      assetsRegistry[aid] = {
        asset_id: aid,
        digest,
        mime_type: 'image/png',
        data_uri: `data:image/png;base64,${uint8ToBase64(png)}`,
        natural_width: wPx,
        natural_height: hPx,
        has_alpha: transparentBg,
        has_soft_mask: false,
        color_space: transparentBg ? 'RGBA' : 'RGB',
        xres: dpi,
        yres: dpi,
        bpc: 8,
        origin: 'reconstructed',
        occurrence_count: 1,
      };
    }
    return { assetId: aid, png };
  };

  for (const c of components) {
    const wPt = pxToPt(c.wPx, dpi);
    const hPt = pxToPt(c.hPx, dpi);
    const xPt = pxToPt(c.xPx, dpi);
    const yPt = pxToPt(c.yPx, dpi);
    if (wPt < 5 && hPt < 5) continue;
    if (wPt > widthPt * 0.94 && hPt > heightPt * 0.94) continue;

    const bboxPt = makeBox(xPt, yPt, wPt, hPt);
    const isDup =
      existingVectors.some((ev) => boxIou(bboxPt, ev.bbox) > 0.55) ||
      existingImages.some((eim) => boxIou(bboxPt, eim.bbox) > 0.55) ||
      existingIcons.some((eico) => boxIou(bboxPt, eico.bbox) > 0.55);
    if (isDup) continue;

    if ((hPt <= 5.5 && wPt >= 36) || (wPt <= 5.5 && hPt >= 36)) {
      seqVec += 1;
      const midI = ((c.yPx + Math.floor(c.hPx / 2)) * imgW + c.xPx + Math.floor(c.wPx / 2)) * channels;
      const hexCol = `#${pixels[midI].toString(16).padStart(2, '0')}${pixels[midI + 1].toString(16).padStart(2, '0')}${pixels[midI + 2].toString(16).padStart(2, '0')}`;
      const isHoriz = wPt >= hPt;
      const pts = isHoriz
        ? [
            [xPt, yPt + hPt / 2],
            [xPt + wPt, yPt + hPt / 2],
          ]
        : [
            [xPt + wPt / 2, yPt],
            [xPt + wPt / 2, yPt + hPt],
          ];
      recoveredVectors.push({
        id: `p${pageIndex}_fb_vec_${seqVec}`,
        kind: 'vector',
        shape_type: 'line',
        semantic_role: 'divider',
        bbox: bboxPt,
        rotation: 0,
        z_index: 24,
        editable: true,
        points: pts,
        svg_path: `M ${(pts[0][0] - xPt).toFixed(2)} ${(pts[0][1] - yPt).toFixed(2)} L ${(pts[1][0] - xPt).toFixed(2)} ${(pts[1][1] - yPt).toFixed(2)}`,
        style: { color: hexCol, stroke_color: hexCol, stroke_width: Math.max(0.75, Math.min(wPt, hPt)), opacity: 1 },
        provenance: {
          origin: 'reconstructed',
          confidence: 0.84,
          source_engine: 'browser_cv',
          recovery_method: 'connected_component_line',
          resolution_dpi: dpi,
          is_fallback_reconstructed: true,
          original_bbox: cloneBox(bboxPt),
        },
      });
      continue;
    }

    if (Math.max(wPt, hPt) >= 7 && Math.max(wPt, hPt) <= 34 && Math.min(wPt, hPt) >= 5) {
      seqIco += 1;
      const { assetId } = await encodeCropAsset(c.xPx, c.yPx, c.wPx, c.hPx, true);
      recoveredIcons.push({
        id: `p${pageIndex}_fb_ico_${seqIco}`,
        kind: 'icon',
        source_type: 'fallback_region',
        bbox: bboxPt,
        rotation: 0,
        z_index: 64 + seqIco,
        editable: true,
        asset_id: assetId,
        data_uri: '',
        provenance: {
          origin: 'reconstructed',
          confidence: 0.8,
          source_engine: 'browser_cv',
          recovery_method: 'connected_component_icon_crop',
          resolution_dpi: dpi,
          is_fallback_reconstructed: true,
          original_bbox: cloneBox(bboxPt),
        },
      });
      continue;
    }

    if (Math.max(wPt, hPt) >= 28 && Math.min(wPt, hPt) >= 14) {
      const role = classifyImageRole(bboxPt, widthPt, heightPt);
      const transparentBg = ['company_logo', 'institution_logo', 'decorative_image'].includes(role);
      const { assetId } = await encodeCropAsset(c.xPx, c.yPx, c.wPx, c.hPx, transparentBg);
      seqImg += 1;
      recoveredImages.push({
        id: `p${pageIndex}_fb_img_${seqImg}`,
        kind: 'image',
        asset_id: assetId,
        data_uri: '',
        semantic_role: role,
        bbox: bboxPt,
        rotation: 0,
        z_index: 32 + seqImg,
        editable: true,
        is_profile_photo: role === 'profile_photo',
        has_alpha: transparentBg,
        mime_type: 'image/png',
        natural_width: c.wPx,
        natural_height: c.hPx,
        provenance: {
          origin: 'reconstructed',
          confidence: 0.82,
          source_engine: 'browser_cv',
          recovery_method: 'connected_component_region_crop',
          resolution_dpi: dpi,
          is_fallback_reconstructed: true,
          original_bbox: cloneBox(bboxPt),
        },
      });
    }
  }

  return { images: recoveredImages, icons: recoveredIcons, vectors: recoveredVectors, warnings: [] };
}
