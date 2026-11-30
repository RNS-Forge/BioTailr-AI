/**
 * BioTailr AI — Browser Engine: Fuzzy String Similarity & Duplicate Content Guard.
 * Prevents doubled native/OCR/widget text while preserving legitimate repeated fields.
 */

import { boxX2, boxY2, cloneBox } from './geometry-utils.js';

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

export function fuzzRatio(a, b) {
  if (!a && !b) return 100;
  if (!a || !b) return 0;
  if (a === b) return 100;
  const total = a.length + b.length;
  const dist = levenshteinDistance(a, b);
  return Math.max(0, Math.round(((total - dist) / total) * 100));
}

export function fuzzPartialRatio(a, b) {
  if (!a || !b) return 0;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (longer.includes(shorter)) return 100;
  if (shorter.length <= 2) return fuzzRatio(a, b);
  let best = 0;
  const win = shorter.length;
  for (let i = 0; i <= longer.length - win; i++) {
    const r = fuzzRatio(shorter, longer.slice(i, i + win));
    if (r > best) best = r;
    if (best === 100) break;
  }
  return best;
}

export function textsAreSpatialDuplicates(bA, txtA, bB, txtB) {
  const ta = (txtA || '').toLowerCase().trim().replace(/\s+/g, ' ');
  const tb = (txtB || '').toLowerCase().trim().replace(/\s+/g, ' ');
  if (!ta || !tb) return false;

  const ix1 = Math.max(bA.x, bB.x);
  const iy1 = Math.max(bA.y, bB.y);
  const ix2 = Math.min(boxX2(bA), boxX2(bB));
  const iy2 = Math.min(boxY2(bA), boxY2(bB));
  if (ix2 <= ix1 || iy2 <= iy1) return false;

  const yOv = (iy2 - iy1) / Math.max(1, Math.min(bA.height, bB.height));
  const xOv = (ix2 - ix1) / Math.max(1, Math.min(bA.width, bB.width));
  const cyDiff = Math.abs((bA.y + boxY2(bA)) / 2 - (bB.y + boxY2(bB)) / 2);

  if (yOv < 0.28 || xOv < 0.45 || cyDiff > Math.max(6.5, Math.max(bA.height, bB.height) * 0.68)) {
    return false;
  }
  if (ta === tb) return true;
  if (fuzzRatio(ta, tb) >= 88) return true;
  if (Math.min(ta.length, tb.length) >= 3 && (ta.includes(tb) || tb.includes(ta)) && xOv >= 0.65 && yOv >= 0.35) {
    return true;
  }
  if (fuzzPartialRatio(ta, tb) >= 92 && xOv >= 0.60 && yOv >= 0.40) {
    return true;
  }
  return false;
}

/**
 * Second-pass reconciliation on a DocumentModel guaranteeing zero spatially overlapping
 * duplicate text fields while preserving legitimate repeated strings in distinct locations.
 */
export function verifyAndReconcileModelNoDuplicates(docModel) {
  let reconciled = 0;
  for (const pm of docModel.pages || []) {
    const active = (pm.texts || []).filter((t) => !t.provenance?.deleted && (t.text || '').trim());
    if (active.length <= 1) continue;

    const prioritized = pm.texts
      .map((obj, idx) => ({ obj, idx }))
      .sort((a, b) => {
        const delDiff = (a.obj.provenance?.deleted ? 1 : 0) - (b.obj.provenance?.deleted ? 1 : 0);
        if (delDiff !== 0) return delDiff;
        const ocrDiff = (a.obj.provenance?.origin === 'ocr' ? 1 : 0) - (b.obj.provenance?.origin === 'ocr' ? 1 : 0);
        if (ocrDiff !== 0) return ocrDiff;
        return a.idx - b.idx;
      });

    const kept = [];
    const removedIds = new Set();
    for (const pair of prioritized) {
      const cand = pair.obj;
      if (cand.provenance?.deleted || !(cand.text || '').trim()) {
        kept.push(pair);
        continue;
      }
      const isDup = kept.some(
        (kp) =>
          !kp.obj.provenance?.deleted &&
          (kp.obj.text || '').trim() &&
          textsAreSpatialDuplicates(cand.bbox, cand.text, kp.obj.bbox, kp.obj.text)
      );
      if (isDup) {
        removedIds.add(cand.id);
        reconciled += 1;
        if (cand.provenance?.origin === 'native') {
          pm.suppressed_duplicate_bboxes = pm.suppressed_duplicate_bboxes || [];
          pm.suppressed_duplicate_bboxes.push(cloneBox(cand.bbox));
        }
      } else {
        kept.push(pair);
      }
    }

    if (removedIds.size > 0) {
      pm.texts = kept.sort((a, b) => a.idx - b.idx).map((p) => p.obj);
      for (const grp of pm.groups || []) {
        grp.child_ids = (grp.child_ids || []).filter((cid) => !removedIds.has(cid));
      }
    }
  }
  return reconciled;
}
