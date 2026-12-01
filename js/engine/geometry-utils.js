/**
 * BioTailr AI — Browser Engine: Geometry, Color, Font Mapping & Utility Helpers.
 * Works identically in Main Thread, Web Workers, and Node ESM tests.
 */

export const MAX_PDF_BYTES = 50 * 1024 * 1024;

export const ICON_FONT_NAME_RE =
  /(?:fontawesome|fa[-_ ]?(?:solid|regular|brands|light)|material[-_ ]?icons|ionicons|feather|lucide|bootstrap[-_ ]?icons|wingdings|webdings|zapfdingbats|icomoon|remixicon|tabler[-_ ]?icons|octicons|devicons|academicons|marvosym|typicons|segoe\s*mdl2|fluent\s*system\s*icons)/i;

export const SVG_TOKEN_RE = /[MmLlHhVvCcSsQqTtZz]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g;

export function makeBox(x, y, width, height) {
  return {
    x: Number(x) || 0,
    y: Number(y) || 0,
    width: Math.max(0.5, Number(width) || 0),
    height: Math.max(0.5, Number(height) || 0),
  };
}

export function cloneBox(b) {
  return b ? { x: b.x, y: b.y, width: b.width, height: b.height } : null;
}

export function boxX2(b) {
  return b.x + Math.max(0, b.width);
}

export function boxY2(b) {
  return b.y + Math.max(0, b.height);
}

export function boxArea(b) {
  return Math.max(0, b.width) * Math.max(0, b.height);
}

export function boxIou(a, b) {
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(boxX2(a), boxX2(b));
  const iy2 = Math.min(boxY2(a), boxY2(b));
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

export function boxesIntersect(a, b) {
  return a.x < boxX2(b) && boxX2(a) > b.x && a.y < boxY2(b) && boxY2(a) > b.y;
}

export function coverageRatio(inner, outer) {
  const ix1 = Math.max(inner.x, outer.x);
  const iy1 = Math.max(inner.y, outer.y);
  const ix2 = Math.min(boxX2(inner), boxX2(outer));
  const iy2 = Math.min(boxY2(inner), boxY2(outer));
  if (ix2 <= ix1 || iy2 <= iy1) return 0;
  return ((ix2 - ix1) * (iy2 - iy1)) / Math.max(1, boxArea(inner));
}

export function mergeBoxes(boxes) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const b of boxes) {
    if (!b) continue;
    if (b.x < x1) x1 = b.x;
    if (b.y < y1) y1 = b.y;
    const bx2 = boxX2(b);
    const by2 = boxY2(b);
    if (bx2 > x2) x2 = bx2;
    if (by2 > y2) y2 = by2;
  }
  if (!Number.isFinite(x1)) return makeBox(0, 0, 1, 1);
  return makeBox(x1, y1, Math.max(1, x2 - x1), Math.max(1, y2 - y1));
}

export function ptToPx(valPt, dpi = 150) {
  return valPt * (dpi / 72);
}

export function pxToPt(valPx, dpi = 150) {
  return valPx * (72 / dpi);
}

export function colorArrayToHex(colorVal, colorspaceName = '') {
  if (colorVal == null) return '#000000';
  if (typeof colorVal === 'number') {
    const r = (colorVal >> 16) & 0xff;
    const g = (colorVal >> 8) & 0xff;
    const b = colorVal & 0xff;
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }
  if (Array.isArray(colorVal) || ArrayBuffer.isView(colorVal)) {
    const arr = Array.from(colorVal);
    if (arr.length === 1) {
      const v = Math.max(0, Math.min(255, Math.round(arr[0] <= 1 ? arr[0] * 255 : arr[0])));
      const h = v.toString(16).padStart(2, '0');
      return `#${h}${h}${h}`;
    }
    if (arr.length === 3) {
      const isUnit = arr.every((c) => c >= 0 && c <= 1);
      const [r, g, b] = arr.map((c) => Math.max(0, Math.min(255, Math.round(isUnit ? c * 255 : c))));
      return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
    }
    if (arr.length === 4 || /cmyk/i.test(colorspaceName)) {
      const [c, m, y, k] = arr.map((v) => (v > 1 ? v / 255 : v));
      const r = Math.max(0, Math.min(255, Math.round(255 * (1 - c) * (1 - k))));
      const g = Math.max(0, Math.min(255, Math.round(255 * (1 - m) * (1 - k))));
      const b = Math.max(0, Math.min(255, Math.round(255 * (1 - y) * (1 - k))));
      return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
    }
  }
  return '#000000';
}

export function hexToRgb01(hex) {
  if (!hex || typeof hex !== 'string') return null;
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) {
    h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  }
  if (h.length !== 6) return null;
  const n = Number.parseInt(h, 16);
  if (Number.isNaN(n)) return null;
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

export function computeGarbledRatio(text) {
  if (!text) return 0;
  let total = 0;
  let bad = 0;
  let alnum = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    total += 1;
    const code = ch.codePointAt(0);
    if (ch === '\ufffd' || (code < 32 && ch !== '\n' && ch !== '\r' && ch !== '\t') || (code >= 0xe000 && code <= 0xf8ff)) {
      bad += 1;
    }
    if (/[\p{L}\p{N}]/u.test(ch)) {
      alnum += 1;
    }
  }
  if (total === 0) return 0;
  if (total > 25 && alnum / total < 0.25) {
    return Math.max(bad / total, 0.75);
  }
  return bad / total;
}

export function isPuaOrIconChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  if (ch === '\ufffd') return true;
  if (code >= 0xe000 && code <= 0xf8ff) return true;
  if (code >= 0xf0000 && code <= 0x10ffff) return true;
  if (code >= 0x2600 && code <= 0x27bf) return true;
  return false;
}

export function isIconSpan(text, fontName) {
  const stripped = (text || '').trim();
  if (!stripped) return false;
  if (ICON_FONT_NAME_RE.test(fontName || '')) return true;
  const nonWs = Array.from(stripped).filter((c) => !/\s/.test(c));
  if (nonWs.length > 0 && nonWs.length <= 3 && nonWs.every(isPuaOrIconChar)) {
    return true;
  }
  return false;
}

const KNOWN_FONT_MAP = [
  [['lora'], 'Lora'],
  [['times', 'nimbusrom', 'liberationserif', 'texgyretermes', 'lmroman', 'cmr', 'cmbx'], 'Times New Roman'],
  [['georgia', 'charter', 'xcharter', 'libertine', 'palatino', 'palladio'], 'Georgia'],
  [['garamond', 'ebgaramond'], 'Garamond'],
  [['cambria'], 'Cambria'],
  [['inter'], 'Inter'],
  [['open sans', 'opensans', 'sourcesans'], 'Open Sans'],
  [['plus jakarta'], 'Plus Jakarta Sans'],
  [['roboto'], 'Roboto'],
  [['lato'], 'Lato'],
  [['montserrat'], 'Montserrat'],
  [['poppins'], 'Poppins'],
  [['calibri', 'carlito'], 'Calibri'],
  [['arial', 'helvetica', 'nimbussans', 'liberationsans', 'cmss'], 'Helvetica'],
  [['segoe'], 'Segoe UI'],
  [['verdana'], 'Verdana'],
  [['courier', 'consolas', 'jetbrains', 'fira'], 'Courier New'],
  [['merriweather', 'sourceserif'], 'Merriweather'],
];

export function mapPdfFontToWeb(pdfFontName, flags = 0, fontMeta = null) {
  const raw = (pdfFontName || '').trim();
  const clean = raw.includes('+') ? raw.split('+', 2)[1] : raw;
  const lower = clean.toLowerCase();

  const isSemiBold = /semibold|demibold|demi|-sb|_sb|600|w6/.test(lower);
  const isMedium = !isSemiBold && /medium|-md|_md|500|w5/.test(lower);
  const isBold =
    Boolean(fontMeta?.bold) ||
    Boolean(flags & (1 << 4)) ||
    /bold|black|heavy|semibold|demi|medi|-bd|_bd|bdmt|cmbx|sfbx|ecbx|tcbx|extrab|ultrab|xbold|600|700|800|900|w6|w7|w8/.test(lower);
  const isItalic =
    Boolean(fontMeta?.italic) ||
    Boolean(flags & (1 << 1)) ||
    /italic|oblique|slant|cmti|cmsl/.test(lower);
  const isMono =
    Boolean(fontMeta?.mono) ||
    Boolean(flags & (1 << 3)) ||
    /mono|courier|consolas|menlo|code|jetbrains|cmtt/.test(lower);
  const isSerif =
    Boolean(fontMeta?.serif) ||
    Boolean(flags & (1 << 2)) ||
    /times|georgia|garamond|cambria|serif|lora|palatino|palladio|baskerville|charter|libertine|cmr|cmbx|cmti|lmroman|sourceserif/.test(lower);

  const weight = isBold ? 'bold' : 'normal';
  const cssWeight = isBold ? (isSemiBold ? '600' : isMedium ? '500' : 'bold') : 'normal';
  const style = isItalic ? 'italic' : 'normal';

  for (const [keys, family] of KNOWN_FONT_MAP) {
    if (keys.some((k) => lower.includes(k))) {
      const substituted = lower !== family.toLowerCase() && lower !== `${family.toLowerCase()}mt`;
      return { family, weight, cssWeight, style, substituted };
    }
  }
  if (isMono) return { family: 'Courier New', weight, cssWeight, style, substituted: true };
  if (isSerif) return { family: 'Times New Roman', weight, cssWeight, style, substituted: true };
  return { family: 'Helvetica', weight, cssWeight, style, substituted: Boolean(clean) };
}

export function transformSvgPath(d, matrix, offsetX = 0, offsetY = 0) {
  const [a, b, c, dm, e, f] = matrix;
  const tokens = (d || '').match(SVG_TOKEN_RE) || [];
  if (!tokens.length) return { svgPath: '', bbox: null };

  const txPt = (px, py) => [a * px + c * py + e - offsetX, b * px + dm * py + f - offsetY];
  const isNum = (tok) => !(tok.length === 1 && /[a-zA-Z]/.test(tok));

  const out = [];
  const xs = [];
  const ys = [];
  let i = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;

  while (i < tokens.length) {
    if (!isNum(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        out.push('Z');
        curX = startX;
        curY = startY;
        continue;
      }
    }
    if (cmd === 'M' || cmd === 'm') {
      let first = true;
      while (i + 1 < tokens.length && isNum(tokens[i]) && isNum(tokens[i + 1])) {
        const vx = Number.parseFloat(tokens[i++]);
        const vy = Number.parseFloat(tokens[i++]);
        curX = cmd === 'm' ? curX + vx : vx;
        curY = cmd === 'm' ? curY + vy : vy;
        const [gx, gy] = txPt(curX, curY);
        xs.push(gx);
        ys.push(gy);
        if (first) {
          startX = curX;
          startY = curY;
          out.push(`M ${gx.toFixed(3)} ${gy.toFixed(3)}`);
          first = false;
        } else {
          out.push(`L ${gx.toFixed(3)} ${gy.toFixed(3)}`);
        }
      }
    } else if (cmd === 'L' || cmd === 'l') {
      while (i + 1 < tokens.length && isNum(tokens[i]) && isNum(tokens[i + 1])) {
        const vx = Number.parseFloat(tokens[i++]);
        const vy = Number.parseFloat(tokens[i++]);
        curX = cmd === 'l' ? curX + vx : vx;
        curY = cmd === 'l' ? curY + vy : vy;
        const [gx, gy] = txPt(curX, curY);
        xs.push(gx);
        ys.push(gy);
        out.push(`L ${gx.toFixed(3)} ${gy.toFixed(3)}`);
      }
    } else if (cmd === 'H' || cmd === 'h') {
      while (i < tokens.length && isNum(tokens[i])) {
        const vx = Number.parseFloat(tokens[i++]);
        curX = cmd === 'h' ? curX + vx : vx;
        const [gx, gy] = txPt(curX, curY);
        xs.push(gx);
        ys.push(gy);
        out.push(`L ${gx.toFixed(3)} ${gy.toFixed(3)}`);
      }
    } else if (cmd === 'V' || cmd === 'v') {
      while (i < tokens.length && isNum(tokens[i])) {
        const vy = Number.parseFloat(tokens[i++]);
        curY = cmd === 'v' ? curY + vy : vy;
        const [gx, gy] = txPt(curX, curY);
        xs.push(gx);
        ys.push(gy);
        out.push(`L ${gx.toFixed(3)} ${gy.toFixed(3)}`);
      }
    } else if (cmd === 'C' || cmd === 'c') {
      while (i + 5 < tokens.length && [0, 1, 2, 3, 4, 5].every((k) => isNum(tokens[i + k]))) {
        const vals = [];
        for (let k = 0; k < 6; k++) vals.push(Number.parseFloat(tokens[i++]));
        const p1 = cmd === 'c' ? [curX + vals[0], curY + vals[1]] : [vals[0], vals[1]];
        const p2 = cmd === 'c' ? [curX + vals[2], curY + vals[3]] : [vals[2], vals[3]];
        const p3 = cmd === 'c' ? [curX + vals[4], curY + vals[5]] : [vals[4], vals[5]];
        curX = p3[0];
        curY = p3[1];
        const gp1 = txPt(p1[0], p1[1]);
        const gp2 = txPt(p2[0], p2[1]);
        const gp3 = txPt(p3[0], p3[1]);
        for (const [gx, gy] of [gp1, gp2, gp3]) {
          xs.push(gx);
          ys.push(gy);
        }
        out.push(`C ${gp1[0].toFixed(3)} ${gp1[1].toFixed(3)} ${gp2[0].toFixed(3)} ${gp2[1].toFixed(3)} ${gp3[0].toFixed(3)} ${gp3[1].toFixed(3)}`);
      }
    } else if (cmd === 'Q' || cmd === 'q') {
      while (i + 3 < tokens.length && [0, 1, 2, 3].every((k) => isNum(tokens[i + k]))) {
        const vals = [];
        for (let k = 0; k < 4; k++) vals.push(Number.parseFloat(tokens[i++]));
        const p1 = cmd === 'q' ? [curX + vals[0], curY + vals[1]] : [vals[0], vals[1]];
        const p2 = cmd === 'q' ? [curX + vals[2], curY + vals[3]] : [vals[2], vals[3]];
        curX = p2[0];
        curY = p2[1];
        const gp1 = txPt(p1[0], p1[1]);
        const gp2 = txPt(p2[0], p2[1]);
        xs.push(gp1[0], gp2[0]);
        ys.push(gp1[1], gp2[1]);
        out.push(`Q ${gp1[0].toFixed(3)} ${gp1[1].toFixed(3)} ${gp2[0].toFixed(3)} ${gp2[1].toFixed(3)}`);
      }
    } else {
      i += 1;
    }
  }

  if (!xs.length) return { svgPath: out.join(' '), bbox: null };
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    svgPath: out.join(' '),
    bbox: makeBox(minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY)),
  };
}

export function shiftSvgPathToLocal(pageSvgPath, originX, originY) {
  return transformSvgPath(pageSvgPath, [1, 0, 0, 1, 0, 0], originX, originY).svgPath;
}

export function uint8ToBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8(b64) {
  const clean = b64.includes(',') ? b64.split(',', 2)[1] : b64;
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function sha256Hex(bytes, len = 16) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const hashBuf = await globalThis.crypto.subtle.digest('SHA-256', view);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return len ? hex.slice(0, len) : hex;
}

/**
 * Lightweight SFNT (TTF/OTF) `cmap` inspecter replacing fontTools.TTFont.
 * Verifies a font contains printable ASCII glyphs (U+0020..U+007E) before @font-face use.
 */
export function fontHasPrintableAsciiCmap(fontBytes) {
  try {
    if (!fontBytes || fontBytes.length < 24) return false;
    const view = new DataView(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
    const numTables = view.getUint16(4, false);
    if (numTables === 0 || numTables > 128 || 12 + numTables * 16 > fontBytes.length) return false;

    let cmapOffset = 0;
    for (let i = 0; i < numTables; i++) {
      const off = 12 + i * 16;
      const tag = String.fromCharCode(
        fontBytes[off],
        fontBytes[off + 1],
        fontBytes[off + 2],
        fontBytes[off + 3]
      );
      if (tag === 'cmap') {
        cmapOffset = view.getUint32(off + 8, false);
        break;
      }
    }
    if (!cmapOffset || cmapOffset + 4 > fontBytes.length) return false;

    const numSubtables = view.getUint16(cmapOffset + 2, false);
    for (let s = 0; s < numSubtables; s++) {
      const recOff = cmapOffset + 4 + s * 8;
      if (recOff + 8 > fontBytes.length) break;
      const subOff = cmapOffset + view.getUint32(recOff + 4, false);
      if (subOff + 6 > fontBytes.length) continue;
      const fmt = view.getUint16(subOff, false);
      if (fmt === 4 && subOff + 16 < fontBytes.length) {
        const segCount = view.getUint16(subOff + 6, false) >> 1;
        const endCodesOff = subOff + 14;
        const startCodesOff = endCodesOff + segCount * 2 + 2;
        if (startCodesOff + segCount * 2 <= fontBytes.length) {
          for (let seg = 0; seg < segCount; seg++) {
            const endC = view.getUint16(endCodesOff + seg * 2, false);
            const startC = view.getUint16(startCodesOff + seg * 2, false);
            if (startC <= 0x7e && endC >= 0x20) return true;
          }
        }
      } else if (fmt === 12 && subOff + 16 < fontBytes.length) {
        const numGroups = view.getUint32(subOff + 12, false);
        for (let g = 0; g < Math.min(numGroups, 512); g++) {
          const gOff = subOff + 16 + g * 12;
          if (gOff + 12 > fontBytes.length) break;
          const startC = view.getUint32(gOff, false);
          const endC = view.getUint32(gOff + 4, false);
          if (startC <= 0x7e && endC >= 0x20) return true;
        }
      } else if (fmt === 0 || fmt === 6) {
        return true;
      }
    }
  } catch (e) {
    return false;
  }
  return false;
}
