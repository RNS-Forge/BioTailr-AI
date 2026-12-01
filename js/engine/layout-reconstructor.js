/**
 * BioTailr AI — Browser Engine: Spatial Layout Reconstruction.
 * Reconstructs columns, vector-grid tables, paragraphs, lists, headings,
 * baseline-calibrated line height, and visual relationships without templates.
 */

import { boxArea, boxX2, boxY2, cloneBox, makeBox, mergeBoxes } from './geometry-utils.js';
import { textsAreSpatialDuplicates } from './duplicate-guard.js';

export const BULLET_PREFIX_RE = /^\s*(?:[•·▪▫◦●○■□‣⁃\-–—*]|\d{1,2}[.)])\s+/;

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function detectColumns(lines, vectors, pageWidth, pageHeight) {
  if (!lines.length) return [makeBox(0, 0, pageWidth, pageHeight)];

  const sidebarPanels = vectors.filter(
    (v) =>
      v.shape_type === 'rect' &&
      v.style?.fill_color &&
      !['#ffffff', '#fefefe', '#fafafa'].includes(v.style.fill_color.toLowerCase()) &&
      v.bbox.height >= pageHeight * 0.35 &&
      v.bbox.width >= 0.14 * pageWidth &&
      v.bbox.width <= 0.52 * pageWidth
  );
  if (sidebarPanels.length) {
    const panel = sidebarPanels.reduce((a, b) => (boxArea(b.bbox) > boxArea(a.bbox) ? b : a));
    if (panel.bbox.x < pageWidth * 0.25) {
      const splitX = boxX2(panel.bbox);
      return [makeBox(0, 0, splitX, pageHeight), makeBox(splitX, 0, Math.max(1, pageWidth - splitX), pageHeight)];
    }
    if (panel.bbox.x > pageWidth * 0.45) {
      const splitX = panel.bbox.x;
      return [makeBox(0, 0, splitX, pageHeight), makeBox(splitX, 0, Math.max(1, pageWidth - splitX), pageHeight)];
    }
  }

  const vDividers = vectors.filter(
    (v) =>
      v.bbox.width <= 4 &&
      v.bbox.height >= pageHeight * 0.28 &&
      v.bbox.x >= 0.18 * pageWidth &&
      v.bbox.x <= 0.82 * pageWidth
  );
  if (vDividers.length) {
    const xs = vDividers.map((v) => v.bbox.x + v.bbox.width / 2).sort((a, b) => a - b);
    const splits = [];
    for (const x of xs) {
      if (!splits.length || Math.abs(x - splits[splits.length - 1]) > 35) splits.push(x);
    }
    if (splits.length) {
      const zones = [];
      let prev = 0;
      for (const sx of splits) {
        zones.push(makeBox(prev, 0, Math.max(1, sx - prev), pageHeight));
        prev = sx;
      }
      zones.push(makeBox(prev, 0, Math.max(1, pageWidth - prev), pageHeight));
      return zones;
    }
  }

  const narrowLines = lines.filter((ln) => ln.bbox.width <= pageWidth * 0.56 && (ln.text || '').trim().length >= 2);
  if (narrowLines.length < 6) return [makeBox(0, 0, pageWidth, pageHeight)];

  const bins = Math.max(100, Math.round(pageWidth));
  const proj = new Uint32Array(bins);
  for (const ln of narrowLines) {
    const xStart = Math.max(0, Math.trunc(ln.bbox.x));
    const xEnd = Math.min(bins - 1, Math.trunc(boxX2(ln.bbox)));
    for (let xi = xStart; xi <= xEnd; xi++) proj[xi] += 1;
  }

  const minSearch = Math.trunc(pageWidth * 0.2);
  const maxSearch = Math.trunc(pageWidth * 0.8);
  let bestGutter = null;
  let curStart = null;
  for (let xi = minSearch; xi < maxSearch; xi++) {
    if (proj[xi] === 0) {
      if (curStart === null) curStart = xi;
    } else if (curStart !== null) {
      if (!bestGutter || xi - curStart > bestGutter[1] - bestGutter[0]) bestGutter = [curStart, xi];
      curStart = null;
    }
  }
  if (curStart !== null && (!bestGutter || maxSearch - curStart > bestGutter[1] - bestGutter[0])) {
    bestGutter = [curStart, maxSearch];
  }

  if (bestGutter && bestGutter[1] - bestGutter[0] >= 14) {
    const gutterMid = (bestGutter[0] + bestGutter[1]) / 2;
    const leftCnt = narrowLines.filter((ln) => ln.bbox.x + ln.bbox.width / 2 < gutterMid).length;
    const rightCnt = narrowLines.filter((ln) => ln.bbox.x + ln.bbox.width / 2 >= gutterMid).length;
    const crossingBodyLines = lines.filter(
      (ln) =>
        ln.bbox.y > pageHeight * 0.14 &&
        ln.bbox.x < gutterMid - 20 &&
        boxX2(ln.bbox) > gutterMid + 20
    ).length;
    const crossingDividers = vectors.filter(
      (v) =>
        v.semantic_role === 'divider' &&
        v.bbox.height <= 3 &&
        v.bbox.x < gutterMid - 20 &&
        boxX2(v.bbox) > gutterMid + 20
    ).length;
    const isSingleColWithRightDates =
      crossingBodyLines >= 3 && (crossingBodyLines >= Math.min(leftCnt, rightCnt) || crossingDividers >= 2);
    if (leftCnt >= 3 && rightCnt >= 3 && !isSingleColWithRightDates) {
      return [makeBox(0, 0, gutterMid, pageHeight), makeBox(gutterMid, 0, Math.max(1, pageWidth - gutterMid), pageHeight)];
    }
  }
  return [makeBox(0, 0, pageWidth, pageHeight)];
}

export function detectTables(lines, vectors, pageIndex) {
  const hCoords = vectors.filter((v) => v.bbox.height <= 3 && v.bbox.width >= 40).map((v) => v.bbox.y);
  const vCoords = vectors.filter((v) => v.bbox.width <= 3 && v.bbox.height >= 25).map((v) => v.bbox.x);

  // Also include edges from stroked rectangular table cells
  const cellRects = vectors.filter(
    (v) =>
      v.shape_type === 'rect' &&
      v.semantic_role !== 'background_panel' &&
      v.style?.stroke_color &&
      v.bbox.width >= 24 &&
      v.bbox.height >= 10 &&
      v.bbox.height <= 120
  );
  if (cellRects.length >= 4) {
    for (const rc of cellRects) {
      hCoords.push(rc.bbox.y, boxY2(rc.bbox));
      vCoords.push(rc.bbox.x, boxX2(rc.bbox));
    }
  }
  if (hCoords.length < 3 || vCoords.length < 3) return { tables: [], consumed: new Set() };

  const clusterCoords = (vals, tol = 4) => {
    const out = [];
    for (const val of [...vals].sort((a, b) => a - b)) {
      if (!out.length || Math.abs(val - out[out.length - 1]) > tol) out.push(val);
    }
    return out;
  };

  const xs = clusterCoords(vCoords);
  const ys = clusterCoords(hCoords);
  if (xs.length < 3 || ys.length < 3) return { tables: [], consumed: new Set() };

  const tableBox = makeBox(xs[0], ys[0], Math.max(1, xs[xs.length - 1] - xs[0]), Math.max(1, ys[ys.length - 1] - ys[0]));
  const insideLines = lines.filter(
    (ln) =>
      ln.bbox.x >= tableBox.x - 4 &&
      boxX2(ln.bbox) <= boxX2(tableBox) + 4 &&
      ln.bbox.y >= tableBox.y - 4 &&
      boxY2(ln.bbox) <= boxY2(tableBox) + 4
  );
  if (insideLines.length < 4) return { tables: [], consumed: new Set() };

  const cells = [];
  const consumed = new Set();
  for (let r = 0; r < ys.length - 1; r++) {
    for (let c = 0; c < xs.length - 1; c++) {
      const cellBox = makeBox(xs[c], ys[r], Math.max(1, xs[c + 1] - xs[c]), Math.max(1, ys[r + 1] - ys[r]));
      const cellLines = insideLines
        .filter((ln) => {
          const cx = ln.bbox.x + ln.bbox.width / 2;
          const cy = ln.bbox.y + ln.bbox.height / 2;
          return cx >= cellBox.x - 2 && cx <= boxX2(cellBox) + 2 && cy >= cellBox.y - 2 && cy <= boxY2(cellBox) + 2;
        })
        .sort((a, b) => (a.bbox.y !== b.bbox.y ? a.bbox.y - b.bbox.y : a.bbox.x - b.bbox.x));
      for (const ln of cellLines) {
        consumed.add(ln.id);
        ln.role = 'table_text';
      }
      cells.push({
        id: `p${pageIndex}_tbl1_r${r}_c${c}`,
        row: r,
        col: c,
        row_span: 1,
        col_span: 1,
        bbox: cellBox,
        text: cellLines.map((l) => l.text.trim()).join('\n'),
        text_object_ids: cellLines.map((l) => l.id),
        fill_color: null,
        border_color: '#333333',
      });
    }
  }

  return {
    tables: [
      {
        id: `p${pageIndex}_tbl_1`,
        kind: 'table',
        bbox: tableBox,
        rows: ys.length - 1,
        cols: xs.length - 1,
        z_index: 50,
        editable: true,
        cells,
        provenance: { origin: 'reconstructed', confidence: 0.95, source_engine: 'spatial_grid' },
      },
    ],
    consumed,
  };
}

function assignColumnIndex(line, columns, pageWidth) {
  if (columns.length <= 1) return 0;
  if (line.bbox.width > pageWidth * 0.58) return -1;
  const cx = line.bbox.x + line.bbox.width / 2;
  for (let idx = 0; idx < columns.length; idx++) {
    if (cx >= columns[idx].x && cx <= boxX2(columns[idx])) return idx;
  }
  return 0;
}

function isBulletMarkerAdjacent(line, bulletMarkers) {
  if (BULLET_PREFIX_RE.test(line.text || '')) return true;
  const lcy = (line.bbox.y + boxY2(line.bbox)) / 2;
  const tolY = Math.max(4.5, line.bbox.height * 0.55);
  for (const mb of bulletMarkers) {
    const mcy = (mb.y + boxY2(mb)) / 2;
    const gapX = line.bbox.x - boxX2(mb);
    if (gapX >= -2 && gapX <= 26 && Math.abs(mcy - lcy) <= tolY) return true;
  }
  return false;
}

function canMergeLines(prev, cur, curIsBulletStart = false) {
  if (Math.abs((prev.rotation || 0) - (cur.rotation || 0)) > 1) return false;
  if (Math.abs(prev.bbox.y - cur.bbox.y) < Math.max(3, (prev.style?.font_size || 10) * 0.45)) return false;
  if (curIsBulletStart || BULLET_PREFIX_RE.test(cur.text || '')) return false;
  if (Math.abs((prev.style?.font_size || 10) - (cur.style?.font_size || 10)) > 1) return false;
  if (prev.style?.font_weight !== cur.style?.font_weight) {
    // Allow wrapped paragraph continuations where inline bold keywords outnumber normal connectors on one line
    const sameFam = (prev.style?.font_family || '') === (cur.style?.font_family || '');
    const prevMixedOrOpen =
      (prev.runs || []).some((r) => r.style?.font_weight === 'normal') &&
      !/[.!?]$/.test((prev.text || '').trim());
    const xDiffWeight = Math.abs(cur.bbox.x - prev.bbox.x);
    if (!(sameFam && prevMixedOrOpen && xDiffWeight <= 12)) return false;
  }
  if ((prev.style?.color || '#000000').toLowerCase() !== (cur.style?.color || '#000000').toLowerCase()) return false;

  const prevLinks = (prev.runs || []).map((r) => r.style?.link_uri).filter(Boolean);
  const curLinks = (cur.runs || []).map((r) => r.style?.link_uri).filter(Boolean);
  if (prevLinks.length || curLinks.length) {
    const prevLastLink = prevLinks[prevLinks.length - 1] || null;
    const curFirstLink = curLinks[0] || null;
    if (prevLinks.join('|') !== curLinks.join('|') && !(prevLastLink && curFirstLink && prevLastLink === curFirstLink)) {
      return false;
    }
  }

  const vGap = cur.bbox.y - boxY2(prev.bbox);
  const maxGap = Math.max(3, (prev.style?.font_size || 10) * 0.72);
  if (vGap < -2 || vGap > maxGap) return false;

  const xDiff = Math.abs(cur.bbox.x - prev.bbox.x);
  const prevIsBullet = BULLET_PREFIX_RE.test(prev.text || '') || prev.role === 'bullet';
  if (prevIsBullet && cur.bbox.x - prev.bbox.x >= 0 && cur.bbox.x - prev.bbox.x <= 24) return true;
  if (xDiff > 18) return false;
  if (prev.bbox.width < 95 && (prev.text || '').trim().length < 26 && !prevIsBullet) return false;
  return true;
}

function inferTextRole(obj, bodyFontSize) {
  const txt = (obj.text || '').trim();
  if (BULLET_PREFIX_RE.test(txt)) return 'bullet';
  if ((obj.style?.font_size || 10) >= bodyFontSize + 1.4 || (obj.style?.font_weight === 'bold' && txt.length <= 64 && !txt.includes('\n'))) {
    return 'heading';
  }
  if (txt.length <= 30 && txt.includes(':') && !txt.includes('\n')) return 'label';
  return 'paragraph';
}

function inferVisualRelationships(pageIndex, texts, images, icons, vectors) {
  const rels = [];
  let relSeq = 0;

  for (const ico of icons) {
    const icoCy = ico.bbox.y + ico.bbox.height / 2;
    let bestTxt = null;
    let bestDist = Infinity;
    for (const t of texts) {
      const firstLineCy = t.bbox.y + Math.min(t.bbox.height, Math.max(8, (t.style?.font_size || 10) * 1.2)) / 2;
      const dy = Math.abs(icoCy - firstLineCy);
      const dx = t.bbox.x - boxX2(ico.bbox);
      if (dy <= Math.max(10, (t.style?.font_size || 10) * 0.9) && dx >= -6 && dx <= 28) {
        if (dx + dy < bestDist) {
          bestDist = dx + dy;
          bestTxt = t;
        }
      }
    }
    if (bestTxt) {
      relSeq += 1;
      ico.paired_text_id = bestTxt.id;
      rels.push({ id: `p${pageIndex}_rel_${relSeq}`, rel_type: 'icon_to_text', source_id: ico.id, target_id: bestTxt.id, confidence: 0.92 });
    }
  }

  for (const im of images) {
    if (im.is_page_background) continue;
    if (im.semantic_role === 'company_logo' || im.semantic_role === 'institution_logo') {
      const imCy = im.bbox.y + im.bbox.height / 2;
      let bestT = null;
      let bestD = Infinity;
      for (const t of texts) {
        const tCy = t.bbox.y + t.bbox.height / 2;
        const d = Math.hypot(Math.max(0, t.bbox.x - boxX2(im.bbox)), tCy - imCy);
        if (d <= 65 && d < bestD) {
          bestD = d;
          bestT = t;
        }
      }
      if (bestT) {
        relSeq += 1;
        rels.push({ id: `p${pageIndex}_rel_${relSeq}`, rel_type: 'logo_to_company', source_id: im.id, target_id: bestT.id, confidence: 0.85 });
      }
    } else if (im.is_profile_photo) {
      const headings = texts.filter((t) => t.role === 'heading');
      if (headings.length) {
        relSeq += 1;
        rels.push({ id: `p${pageIndex}_rel_${relSeq}`, rel_type: 'photo_to_header', source_id: im.id, target_id: headings[0].id, confidence: 0.9 });
      }
    }
  }

  for (const v of vectors) {
    if (v.semantic_role !== 'divider' || v.bbox.width < 40 || v.bbox.height > 4) continue;
    for (const t of texts) {
      if (t.role !== 'heading') continue;
      const dy = v.bbox.y - boxY2(t.bbox);
      if (dy >= -2 && dy <= 14 && Math.abs(v.bbox.x - t.bbox.x) <= 45) {
        relSeq += 1;
        rels.push({ id: `p${pageIndex}_rel_${relSeq}`, rel_type: 'divider_to_section', source_id: v.id, target_id: t.id, confidence: 0.9 });
        break;
      }
    }
  }
  return rels;
}

export function reconstructPageLayout({
  pageIndex,
  widthPt,
  heightPt,
  rotation = 0,
  classification,
  nativeLines = [],
  ocrLines = [],
  images = [],
  vectors = [],
  icons = [],
  cropBox = null,
  mediaBox = null,
  scannedBackgroundUri = null,
  suppressedDuplicateBboxes = [],
  warnings = [],
}) {
  const allLines = [...nativeLines, ...ocrLines];
  const columns = detectColumns(allLines, vectors, widthPt, heightPt);
  const { tables, consumed: tableConsumedIds } = detectTables(allLines, vectors, pageIndex);

  const sizes = allLines.map((ln) => ln.style?.font_size || 0).filter((s) => s > 0);
  const bodyFontSize = sizes.length ? median(sizes) : 10;

  const zoneBuckets = { '-1': [] };
  for (let ci = 0; ci < columns.length; ci++) zoneBuckets[String(ci)] = [];

  const tableLines = [];
  for (const ln of allLines) {
    if (tableConsumedIds.has(ln.id)) {
      tableLines.push(ln);
      continue;
    }
    const colIdx = assignColumnIndex(ln, columns, widthPt);
    ln.column_index = Math.max(0, colIdx);
    const key = String(colIdx);
    zoneBuckets[key] = zoneBuckets[key] || [];
    zoneBuckets[key].push(ln);
  }

  let mergedTexts = [];
  const groups = [];
  let readingCounter = 0;

  const bulletMarkers = [
    ...vectors
      .filter((v) => v.semantic_role !== 'divider' && Math.max(v.bbox.width, v.bbox.height) <= 7.5 && Math.min(v.bbox.width, v.bbox.height) >= 1.5)
      .map((v) => v.bbox),
    ...icons
      .filter((ic) => ic.source_type === 'font_icon' && Math.max(ic.bbox.width, ic.bbox.height) <= 7.2)
      .map((ic) => ic.bbox),
  ];

  const lineBaseline = (lnObj) => {
    for (const r of lnObj.runs || []) {
      if (r.baseline_y != null) return Number(r.baseline_y);
    }
    return Number(lnObj.bbox.y + (lnObj.style?.font_size || 10) * 0.9);
  };

  const zoneKeys = Object.keys(zoneBuckets).sort((a, b) => Number(a) - Number(b));
  for (const zk of zoneKeys) {
    const zIdx = Number(zk);
    const zLines = zoneBuckets[zk];
    if (!zLines || !zLines.length) continue;

    zLines.sort((a, b) => {
      const ay = Math.round(a.bbox.y * 10);
      const by = Math.round(b.bbox.y * 10);
      return ay !== by ? ay - by : a.bbox.x - b.bbox.x;
    });

    const grouped = [];
    const zoneBaselines = [];
    const zoneLineParts = [];
    for (const ln of zLines) {
      const curIsBullet = isBulletMarkerAdjacent(ln, bulletMarkers);
      if (grouped.length && canMergeLines(grouped[grouped.length - 1], ln, curIsBullet)) {
        const prev = grouped[grouped.length - 1];
        prev.text = `${prev.text.replace(/\s+$/, '')}\n${ln.text.replace(/^\s+/, '')}`;
        prev.bbox = mergeBoxes([prev.bbox, ln.bbox]);
        prev.runs.push(...(ln.runs || []));
        if (prev.provenance.original_bbox) {
          prev.provenance.original_bbox = mergeBoxes([prev.provenance.original_bbox, ln.bbox]);
        }
        prev.provenance.original_text = prev.text;
        if (ln.provenance.low_confidence) prev.provenance.low_confidence = true;
        prev.provenance.confidence = Math.min(prev.provenance.confidence ?? 1, ln.provenance.confidence ?? 1);
        zoneBaselines[zoneBaselines.length - 1].push(lineBaseline(ln));
        zoneLineParts[zoneLineParts.length - 1].push({ text: ln.text, bbox: cloneBox(ln.bbox) });
      } else {
        const copyObj = structuredClone(ln);
        if (curIsBullet) copyObj.role = 'bullet';
        grouped.push(copyObj);
        zoneBaselines.push([lineBaseline(ln)]);
        zoneLineParts.push([{ text: ln.text, bbox: cloneBox(ln.bbox) }]);
      }
    }

    const wideZoneBoxes = zoneLineParts.flat().filter((lp) => lp.bbox.width >= widthPt * 0.58);
    const zoneRightEdge = wideZoneBoxes.length ? Math.max(...wideZoneBoxes.map((lp) => boxX2(lp.bbox))) : 0;

    const childIds = [];
    const grpId = `p${pageIndex}_grp_${zIdx === -1 ? 'hdr' : `col${zIdx}`}`;
    for (let i = 0; i < grouped.length; i++) {
      const obj = grouped[i];
      const bList = zoneBaselines[i];
      const parts = zoneLineParts[i];
      readingCounter += 1;
      obj.reading_order = readingCounter;
      if (obj.role !== 'bullet') obj.role = inferTextRole(obj, bodyFontSize);

      // Detect justified PDF paragraphs: lines 0..N-2 hit right edge tightly while last line ends earlier
      if (parts.length >= 2 && zoneRightEdge > 0 && !/:\s*$/.test(parts[0].text)) {
        const nonLastAllFlush = parts.slice(0, -1).every((lp) => {
          const rx2 = boxX2(lp.bbox);
          return lp.bbox.width >= widthPt * 0.58 && Math.abs(rx2 - zoneRightEdge) <= 5.5;
        });
        const lastShort = boxX2(parts[parts.length - 1].bbox) < zoneRightEdge - 12;
        if (nonLastAllFlush && lastShort) {
          obj.style.align = 'justify';
          obj.wrapped_lines = parts.map((lp) => lp.text.trim());
          obj.text = parts.map((lp) => lp.text.replace(/\s+$/, '').replace(/^\s+/, '')).join(' ');
          obj.provenance.original_text = obj.text;
        }
      }
      if (bList.length > 1 && obj.style?.font_size > 0) {
        const deltas = [];
        for (let k = 1; k < bList.length; k++) {
          if (bList[k] > bList[k - 1]) deltas.push(bList[k] - bList[k - 1]);
        }
        if (deltas.length) {
          const estLh = median(deltas) / obj.style.font_size;
          obj.style.line_height = Math.round(Math.max(1, Math.min(2.2, estLh)) * 1000) / 1000;
        }
      }
      obj.group_id = grpId;
      childIds.push(obj.id);
      mergedTexts.push(obj);
    }

    groups.push({
      id: grpId,
      kind: 'group',
      group_type: zIdx === -1 ? 'header' : 'column',
      label: zIdx === -1 ? 'Full-Width Header Zone' : `Column ${zIdx + 1}`,
      bbox: mergeBoxes(grouped.map((o) => o.bbox)),
      column_index: Math.max(0, zIdx),
      reading_order: zIdx + 1,
      child_ids: childIds,
    });
  }

  for (const tl of tableLines) {
    readingCounter += 1;
    tl.reading_order = readingCounter;
    mergedTexts.push(tl);
  }

  const suppressedBoxes = [...(suppressedDuplicateBboxes || [])];
  if (mergedTexts.length > 1) {
    const prioritized = mergedTexts
      .map((obj, idx) => ({ obj, idx }))
      .sort((a, b) => {
        const ao = a.obj.provenance?.origin === 'ocr' ? 1 : 0;
        const bo = b.obj.provenance?.origin === 'ocr' ? 1 : 0;
        return ao !== bo ? ao - bo : a.idx - b.idx;
      });
    const keptPairs = [];
    const removedIds = new Set();
    for (const pair of prioritized) {
      const cand = pair.obj;
      const isDup = keptPairs.some((kp) => textsAreSpatialDuplicates(cand.bbox, cand.text, kp.obj.bbox, kp.obj.text));
      if (isDup) {
        removedIds.add(cand.id);
        if (cand.provenance?.origin === 'native') suppressedBoxes.push(cloneBox(cand.bbox));
      } else {
        keptPairs.push(pair);
      }
    }
    if (removedIds.size) {
      mergedTexts = keptPairs.sort((a, b) => a.idx - b.idx).map((p) => p.obj);
      for (const grp of groups) {
        grp.child_ids = grp.child_ids.filter((cid) => !removedIds.has(cid));
      }
    }
  }

  const iconList = [...icons];
  const relationships = inferVisualRelationships(pageIndex, mergedTexts, images, iconList, vectors);

  classification.ocr_regions_count = ocrLines.length;
  classification.icon_count = iconList.length;

  return {
    page_index: pageIndex,
    width_pt: widthPt,
    height_pt: heightPt,
    rotation,
    crop_box: cropBox,
    media_box: mediaBox,
    background_color: '#FFFFFF',
    scanned_background_uri: scannedBackgroundUri,
    classification,
    columns,
    texts: mergedTexts,
    images,
    icons: iconList,
    vectors,
    tables,
    groups,
    relationships,
    suppressed_duplicate_bboxes: suppressedBoxes,
    warnings: [...warnings],
  };
}
