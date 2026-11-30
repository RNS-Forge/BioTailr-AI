/**
 * BioTailr AI — Browser Engine: PDF Page Management & Document Manipulation Tools.
 * Provides client-side page thumbnails, search, rotate, delete, duplicate, reorder,
 * split/extract, merge, resize/crop, image-to-PDF, PDF-to-image, metadata & compression.
 */

import { PDFDocument, degrees } from 'pdf-lib';
import { uint8ToBase64 } from './geometry-utils.js';
import { openMuPdfDocument } from './mupdf-extractor.js';

export function renderThumbnailPng(mupdf, pdfBytes, pageIndex, targetWidthPx = 180) {
  const doc = openMuPdfDocument(mupdf, pdfBytes, 'thumb.pdf');
  try {
    const pg = doc.loadPage(pageIndex);
    const bounds = pg.getBounds();
    const pw = Math.max(1, bounds[2] - bounds[0]);
    const scale = targetWidthPx / pw;
    const pix = pg.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const png = pix.asPNG();
    return {
      width: pix.getWidth(),
      height: pix.getHeight(),
      dataUri: `data:image/png;base64,${uint8ToBase64(png)}`,
    };
  } finally {
    doc.destroy?.();
  }
}

export function pdfPageToPngBytes(mupdf, pdfBytes, pageIndex, dpi = 200) {
  const doc = openMuPdfDocument(mupdf, pdfBytes, 'export.pdf');
  try {
    const pg = doc.loadPage(pageIndex);
    const scale = dpi / 72;
    const pix = pg.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    return pix.asPNG();
  } finally {
    doc.destroy?.();
  }
}

export function searchPdfText(mupdf, pdfBytes, query) {
  const q = (query || '').trim();
  if (!q) return [];
  const doc = openMuPdfDocument(mupdf, pdfBytes, 'search.pdf');
  const hits = [];
  try {
    const cnt = doc.countPages();
    for (let i = 0; i < cnt; i++) {
      const pg = doc.loadPage(i);
      const st = pg.toStructuredText('preserve-whitespace');
      const matches = st.search(q, {});
      for (const quads of matches || []) {
        if (!quads || !quads.length) continue;
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const qd of quads) {
          x0 = Math.min(x0, qd[0], qd[2], qd[4], qd[6]);
          y0 = Math.min(y0, qd[1], qd[3], qd[5], qd[7]);
          x1 = Math.max(x1, qd[0], qd[2], qd[4], qd[6]);
          y1 = Math.max(y1, qd[1], qd[3], qd[5], qd[7]);
        }
        hits.push({
          pageIndex: i,
          bbox: { x: x0, y: y0, width: Math.max(2, x1 - x0), height: Math.max(2, y1 - y0) },
          snippet: st.copy([x0, y0], [x1, y1]) || q,
        });
      }
    }
  } finally {
    doc.destroy?.();
  }
  return hits;
}

export async function rotatePageBytes(pdfBytes, pageIndex, deltaDeg = 90) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pg = doc.getPage(pageIndex);
  const cur = pg.getRotation().angle || 0;
  pg.setRotation(degrees((((cur + deltaDeg) % 360) + 360) % 360));
  return await doc.save({ useObjectStreams: false });
}

export async function deletePageBytes(pdfBytes, pageIndex) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (doc.getPageCount() <= 1) throw new Error('Cannot delete the only remaining page.');
  doc.removePage(pageIndex);
  return await doc.save({ useObjectStreams: false });
}

export async function duplicatePageBytes(pdfBytes, pageIndex) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const [copied] = await doc.copyPages(doc, [pageIndex]);
  doc.insertPage(pageIndex + 1, copied);
  return await doc.save({ useObjectStreams: false });
}

export async function reorderPagesBytes(pdfBytes, newOrderIndices) {
  const src = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, newOrderIndices);
  copied.forEach((p) => out.addPage(p));
  return await out.save({ useObjectStreams: false });
}

export async function extractPagesBytes(pdfBytes, pageIndices) {
  return reorderPagesBytes(pdfBytes, pageIndices);
}

export async function mergePdfBytes(pdfBytesList) {
  const out = await PDFDocument.create();
  for (const bytes of pdfBytesList) {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const indices = Array.from({ length: src.getPageCount() }, (_, i) => i);
    const copied = await out.copyPages(src, indices);
    copied.forEach((p) => out.addPage(p));
  }
  return await out.save({ useObjectStreams: false });
}

export async function cropOrResizePageBytes(pdfBytes, pageIndex, { widthPt, heightPt, cropBox } = {}) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pg = doc.getPage(pageIndex);
  if (widthPt && heightPt) {
    pg.setSize(widthPt, heightPt);
  }
  if (cropBox) {
    const { height: mh } = pg.getSize();
    pg.setCropBox(cropBox.x, mh - (cropBox.y + cropBox.height), cropBox.width, cropBox.height);
  }
  return await doc.save({ useObjectStreams: false });
}

export async function imagesToPdfBytes(imageBuffers) {
  const out = await PDFDocument.create();
  for (const raw of imageBuffers) {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const emb = isJpg ? await out.embedJpg(bytes) : await out.embedPng(bytes);
    const pg = out.addPage([emb.width, emb.height]);
    pg.drawImage(emb, { x: 0, y: 0, width: emb.width, height: emb.height });
  }
  return await out.save({ useObjectStreams: false });
}

export function compressPdfBytes(mupdf, pdfBytes) {
  const doc = openMuPdfDocument(mupdf, pdfBytes, 'compress.pdf').asPDF();
  try {
    doc.subsetFonts?.();
    const buf = doc.saveToBuffer('compress,garbage=4,clean');
    const out = new Uint8Array(buf.asUint8Array());
    buf.destroy?.();
    return out;
  } finally {
    doc.destroy?.();
  }
}

export async function updatePdfMetadata(pdfBytes, meta = {}) {
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (meta.title != null) doc.setTitle(String(meta.title));
  if (meta.author != null) doc.setAuthor(String(meta.author));
  if (meta.subject != null) doc.setSubject(String(meta.subject));
  if (meta.keywords != null) {
    const kw = Array.isArray(meta.keywords) ? meta.keywords : String(meta.keywords).split(',').map((s) => s.trim()).filter(Boolean);
    doc.setKeywords(kw);
  }
  return await doc.save({ useObjectStreams: false });
}
