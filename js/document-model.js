/**
 * BioTailr AI — Authoritative Client-Side Document Model & Undo/Redo Store.
 *
 * Keeps all coordinates strictly in PDF Points (72 DPI, top-left origin),
 * completely independent of UI zoom, viewport dimensions, and DPR.
 * Synchronizes bidirectionally with Fabric.js without using Fabric as truth.
 */

export class DocumentModelStore {
  constructor(documentModel = null) {
    this.model = documentModel ? structuredClone(documentModel) : null;
    this.undoStack = [];
    this.redoStack = [];
    this.maxHistory = 40;
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify(reason = 'update') {
    for (const fn of this.listeners) {
      try { fn(this.model, reason); } catch (e) {}
    }
  }

  setModel(documentModel) {
    this.model = documentModel ? structuredClone(documentModel) : null;
    this.undoStack = [];
    this.redoStack = [];
    this.notify('loaded');
  }

  getModel() {
    return this.model;
  }

  getPage(pageIndex) {
    if (!this.model || !Array.isArray(this.model.pages)) return null;
    return this.model.pages[pageIndex] || null;
  }

  snapshot() {
    if (!this.model) return;
    this.undoStack.push(JSON.stringify(this.model));
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    if (!this.canUndo()) return false;
    this.redoStack.push(JSON.stringify(this.model));
    this.model = JSON.parse(this.undoStack.pop());
    this.notify('undo');
    return true;
  }

  redo() {
    if (!this.canRedo()) return false;
    this.undoStack.push(JSON.stringify(this.model));
    this.model = JSON.parse(this.redoStack.pop());
    this.notify('redo');
    return true;
  }

  // ─── Coordinate Conversions (PDF Points <-> Canvas Pixels) ──────────────────

  static ptToPx(pt, scale = 1.0) {
    return Number(pt) * Number(scale);
  }

  static pxToPt(px, scale = 1.0) {
    return scale > 0 ? Number(px) / Number(scale) : Number(px);
  }

  static bboxPtToPx(bbox, scale = 1.0) {
    return {
      left: bbox.x * scale,
      top: bbox.y * scale,
      width: bbox.width * scale,
      height: bbox.height * scale
    };
  }

  static bboxPxToPt(left, top, width, height, scale = 1.0) {
    const s = scale > 0 ? scale : 1.0;
    return {
      x: left / s,
      y: top / s,
      width: Math.max(2, width / s),
      height: Math.max(2, height / s)
    };
  }

  // ─── Object Lookup & Mutations ──────────────────────────────────────────────

  findObject(pageIndex, id) {
    const page = this.getPage(pageIndex);
    if (!page) return null;
    for (const collection of ['texts', 'images', 'icons', 'vectors', 'tables']) {
      const arr = page[collection] || [];
      const found = arr.find(o => o.id === id);
      if (found) return { collection, obj: found };
    }
    return null;
  }

  resolveAssetDataUri(obj) {
    if (!obj) return '';
    if (obj.data_uri) return obj.data_uri;
    if (obj.asset_id && this.model?.assets?.[obj.asset_id]) {
      return this.model.assets[obj.asset_id].data_uri || '';
    }
    return '';
  }

  updateImageCrop(pageIndex, id, cropBox = null, recordHistory = true) {
    const hit = this.findObject(pageIndex, id);
    if (!hit || hit.collection !== 'images') return null;
    if (recordHistory) this.snapshot();
    hit.obj.crop_box = cropBox;
    hit.obj.provenance = hit.obj.provenance || {};
    hit.obj.provenance.dirty = true;
    if (hit.obj.provenance.origin !== 'inserted') {
      hit.obj.provenance.origin = 'modified';
    }
    this.notify('image-cropped');
    return hit.obj;
  }

  updateTextObject(pageIndex, id, { text, bbox, style } = {}, recordHistory = true) {
    const hit = this.findObject(pageIndex, id);
    if (!hit || hit.collection !== 'texts') return null;
    if (recordHistory) this.snapshot();

    const t = hit.obj;
    if (typeof text === 'string') {
      t.text = text;
    }
    if (bbox) {
      t.bbox = { ...t.bbox, ...bbox };
    }
    if (style) {
      t.style = { ...t.style, ...style };
    }
    t.provenance = t.provenance || {};
    t.provenance.dirty = true;
    if (t.provenance.origin !== 'inserted') {
      t.provenance.origin = 'modified';
    }
    this.notify('text-edited');
    return t;
  }

  updateObjectGeometry(pageIndex, id, { bbox, rotation, opacity } = {}, recordHistory = true) {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return null;
    if (recordHistory) this.snapshot();

    const obj = hit.obj;
    if (bbox) {
      obj.bbox = { ...obj.bbox, ...bbox };
      if (hit.collection === 'vectors' && obj.shape_type === 'line' && Array.isArray(obj.points) && obj.points.length >= 2) {
        // Keep line endpoints aligned with new bounding box
        obj.points = [
          [obj.bbox.x, obj.bbox.y + obj.bbox.height / 2],
          [obj.bbox.x + obj.bbox.width, obj.bbox.y + obj.bbox.height / 2]
        ];
      }
    }
    if (typeof rotation === 'number') {
      obj.rotation = rotation;
    }
    if (typeof opacity === 'number') {
      if (obj.style) obj.style.opacity = opacity;
      else obj.opacity = opacity;
    }
    obj.provenance = obj.provenance || {};
    obj.provenance.dirty = true;
    if (obj.provenance.origin !== 'inserted') {
      obj.provenance.origin = 'modified';
    }
    this.notify('geometry-updated');
    return obj;
  }

  updateObjectStyle(pageIndex, id, stylePatch = {}, recordHistory = true) {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return null;
    if (recordHistory) this.snapshot();

    const obj = hit.obj;
    obj.style = { ...(obj.style || {}), ...stylePatch };
    obj.provenance = obj.provenance || {};
    obj.provenance.dirty = true;
    if (obj.provenance.origin !== 'inserted') {
      obj.provenance.origin = 'modified';
    }
    this.notify('style-updated');
    return obj;
  }

  addTextObject(pageIndex, { text = 'New Text', bbox, style = {} } = {}) {
    const page = this.getPage(pageIndex);
    if (!page) return null;
    this.snapshot();

    const id = `p${pageIndex}_ins_txt_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
    const maxZ = Math.max(100, ...(page.texts || []).map(t => t.z_index || 100));
    const newObj = {
      id,
      kind: 'text',
      role: 'paragraph',
      text,
      bbox: bbox || { x: 60, y: 60, width: 220, height: 22 },
      rotation: 0,
      z_index: maxZ + 1,
      reading_order: (page.texts?.length || 0) + 1,
      column_index: 0,
      editable: true,
      style: {
        font_family: 'Helvetica',
        original_font_name: '',
        mapped_font_family: 'Helvetica',
        font_substituted: false,
        font_size: 11,
        font_weight: 'normal',
        font_style: 'normal',
        color: '#000000',
        align: 'left',
        line_height: 1.25,
        ...style
      },
      runs: [],
      provenance: {
        origin: 'inserted',
        confidence: 1.0,
        low_confidence: false,
        source_engine: 'studio_user',
        dirty: true,
        deleted: false
      }
    };
    page.texts.push(newObj);
    this.notify('object-added');
    return newObj;
  }

  addVectorObject(pageIndex, { shapeType = 'rect', bbox, style = {}, points = [] } = {}) {
    const page = this.getPage(pageIndex);
    if (!page) return null;
    this.snapshot();

    const id = `p${pageIndex}_ins_vec_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
    const box = bbox || { x: 80, y: 120, width: 180, height: shapeType === 'line' ? 2 : 60 };
    const linePts = shapeType === 'line' && points.length < 2
      ? [[box.x, box.y + box.height / 2], [box.x + box.width, box.y + box.height / 2]]
      : points;

    const newObj = {
      id,
      kind: 'vector',
      shape_type: shapeType,
      bbox: box,
      rotation: 0,
      z_index: 35,
      editable: true,
      points: linePts,
      style: {
        font_family: 'Helvetica',
        color: '#1e1b78',
        fill_color: shapeType === 'line' ? null : '#e2e8f0',
        stroke_color: '#1e1b78',
        stroke_width: shapeType === 'line' ? 1.5 : 1.0,
        opacity: 1.0,
        ...style
      },
      provenance: {
        origin: 'inserted',
        confidence: 1.0,
        source_engine: 'studio_user',
        dirty: true,
        deleted: false
      }
    };
    page.vectors.push(newObj);
    this.notify('object-added');
    return newObj;
  }

  addImageObject(pageIndex, { dataUri, bbox, naturalWidth = 120, naturalHeight = 120 } = {}) {
    const page = this.getPage(pageIndex);
    if (!page || !dataUri) return null;
    this.snapshot();

    const id = `p${pageIndex}_ins_img_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
    const newObj = {
      id,
      kind: 'image',
      bbox: bbox || { x: 60, y: 60, width: 100, height: 100 },
      rotation: 0,
      z_index: 45,
      editable: true,
      is_page_background: false,
      is_profile_photo: false,
      mime_type: dataUri.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
      data_uri: dataUri,
      natural_width: naturalWidth,
      natural_height: naturalHeight,
      opacity: 1.0,
      provenance: {
        origin: 'inserted',
        confidence: 1.0,
        source_engine: 'studio_user',
        dirty: true,
        deleted: false
      }
    };
    page.images.push(newObj);
    this.notify('object-added');
    return newObj;
  }

  deleteObject(pageIndex, id) {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return false;
    this.snapshot();

    const page = this.getPage(pageIndex);
    if (hit.obj.provenance?.origin === 'inserted') {
      page[hit.collection] = page[hit.collection].filter(o => o.id !== id);
    } else {
      hit.obj.provenance = hit.obj.provenance || {};
      hit.obj.provenance.deleted = true;
      hit.obj.provenance.dirty = true;
    }
    this.notify('object-deleted');
    return true;
  }

  reorderLayer(pageIndex, id, direction = 'forward') {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return false;
    this.snapshot();
    const cur = Number(hit.obj.z_index || 50);
    hit.obj.z_index = direction === 'forward' ? cur + 15 : Math.max(1, cur - 15);
    this.notify('layer-reordered');
    return true;
  }

  setLayerOrder(pageIndex, id, mode = 'forward') {
    const page = this.getPage(pageIndex);
    const hit = this.findObject(pageIndex, id);
    if (!page || !hit) return false;
    this.snapshot();
    const all = [
      ...(page.vectors || []),
      ...(page.images || []),
      ...(page.icons || []),
      ...(page.texts || [])
    ].filter(o => !o.provenance?.deleted);
    const zs = all.map(o => Number(o.z_index || 50));
    const maxZ = zs.length ? Math.max(...zs) : 100;
    const minZ = zs.length ? Math.min(...zs) : 10;
    const cur = Number(hit.obj.z_index || 50);
    if (mode === 'front') hit.obj.z_index = maxZ + 5;
    else if (mode === 'back') hit.obj.z_index = Math.max(1, minZ - 5);
    else if (mode === 'forward') hit.obj.z_index = cur + 15;
    else if (mode === 'backward') hit.obj.z_index = Math.max(1, cur - 15);
    hit.obj.provenance = hit.obj.provenance || {};
    hit.obj.provenance.dirty = true;
    if (hit.obj.provenance.origin !== 'inserted') hit.obj.provenance.origin = 'modified';
    this.notify('layer-reordered');
    return true;
  }

  alignObjectToPage(pageIndex, id, align = 'center') {
    const page = this.getPage(pageIndex);
    const hit = this.findObject(pageIndex, id);
    if (!page || !hit) return false;
    this.snapshot();
    const obj = hit.obj;
    const pw = Number(page.width_pt || 595);
    const ph = Number(page.height_pt || 842);
    const bw = Number(obj.bbox?.width || 20);
    const bh = Number(obj.bbox?.height || 14);
    const prevX = Number(obj.bbox?.x || 0);
    const prevY = Number(obj.bbox?.y || 0);
    let nx = prevX;
    let ny = prevY;
    if (align === 'left') nx = 24;
    else if (align === 'center') nx = Math.max(0, (pw - bw) / 2);
    else if (align === 'right') nx = Math.max(0, pw - bw - 24);
    else if (align === 'top') ny = 24;
    else if (align === 'middle') ny = Math.max(0, (ph - bh) / 2);
    else if (align === 'bottom') ny = Math.max(0, ph - bh - 24);

    const dx = nx - prevX;
    const dy = ny - prevY;
    obj.bbox = { ...obj.bbox, x: nx, y: ny };
    if (hit.collection === 'vectors' && obj.shape_type === 'line' && Array.isArray(obj.points)) {
      obj.points = obj.points.map(([px, py]) => [px + dx, py + dy]);
    }
    obj.provenance = obj.provenance || {};
    obj.provenance.dirty = true;
    if (obj.provenance.origin !== 'inserted') obj.provenance.origin = 'modified';
    this.notify('geometry-updated');
    return obj;
  }

  duplicateObject(pageIndex, id, offsetPt = 12) {
    const page = this.getPage(pageIndex);
    const hit = this.findObject(pageIndex, id);
    if (!page || !hit) return null;
    this.snapshot();
    const clone = structuredClone(hit.obj);
    clone.id = `p${pageIndex}_dup_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
    clone.locked = false;
    if (clone.bbox) {
      clone.bbox.x = Math.min(Number(page.width_pt || 595) - 10, Number(clone.bbox.x || 0) + offsetPt);
      clone.bbox.y = Math.min(Number(page.height_pt || 842) - 10, Number(clone.bbox.y || 0) + offsetPt);
    }
    if (clone.shape_type === 'line' && Array.isArray(clone.points)) {
      clone.points = clone.points.map(([px, py]) => [px + offsetPt, py + offsetPt]);
    }
    clone.z_index = Number(clone.z_index || 50) + 2;
    clone.provenance = {
      ...(clone.provenance || {}),
      origin: 'inserted',
      dirty: true,
      deleted: false
    };
    delete clone.provenance.original_bbox;
    page[hit.collection].push(clone);
    this.notify('object-added');
    return { collection: hit.collection, obj: clone };
  }

  pasteObject(pageIndex, clipboardEntry, offsetPt = 14) {
    const page = this.getPage(pageIndex);
    if (!page || !clipboardEntry?.collection || !clipboardEntry?.obj) return null;
    this.snapshot();
    const clone = structuredClone(clipboardEntry.obj);
    clone.id = `p${pageIndex}_paste_${Date.now().toString(36)}_${Math.floor(Math.random() * 999)}`;
    clone.locked = false;
    if (clone.bbox) {
      clone.bbox.x = Math.min(Number(page.width_pt || 595) - 10, Number(clone.bbox.x || 0) + offsetPt);
      clone.bbox.y = Math.min(Number(page.height_pt || 842) - 10, Number(clone.bbox.y || 0) + offsetPt);
    }
    if (clone.shape_type === 'line' && Array.isArray(clone.points)) {
      clone.points = clone.points.map(([px, py]) => [px + offsetPt, py + offsetPt]);
    }
    clone.z_index = Number(clone.z_index || 50) + 2;
    clone.provenance = {
      ...(clone.provenance || {}),
      origin: 'inserted',
      dirty: true,
      deleted: false
    };
    delete clone.provenance.original_bbox;
    if (!Array.isArray(page[clipboardEntry.collection])) page[clipboardEntry.collection] = [];
    page[clipboardEntry.collection].push(clone);
    this.notify('object-added');
    return { collection: clipboardEntry.collection, obj: clone };
  }

  toggleLockObject(pageIndex, id) {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return null;
    this.snapshot();
    hit.obj.locked = !Boolean(hit.obj.locked);
    this.notify('lock-toggled');
    return hit.obj;
  }

  updateObjectMeta(pageIndex, id, metaPatch = {}) {
    const hit = this.findObject(pageIndex, id);
    if (!hit) return null;
    this.snapshot();
    const obj = hit.obj;
    if ('alt_text' in metaPatch) obj.alt_text = metaPatch.alt_text || null;
    if ('comment' in metaPatch) obj.comment = metaPatch.comment || null;
    if ('link_uri' in metaPatch) {
      obj.style = { ...(obj.style || {}), link_uri: metaPatch.link_uri || null };
      if (Array.isArray(obj.runs) && obj.runs.length) {
        const hadLinkedRuns = obj.runs.some(r => r.style?.link_uri);
        obj.runs.forEach(r => {
          if (!metaPatch.link_uri || !hadLinkedRuns || r.style?.link_uri) {
            r.style = { ...(r.style || {}), link_uri: metaPatch.link_uri || null };
          }
        });
      }
    }
    if ('underline' in metaPatch) {
      obj.style = { ...(obj.style || {}), underline: Boolean(metaPatch.underline) };
      if (Array.isArray(obj.runs) && obj.runs.length) {
        const hadLinkedRuns = obj.runs.some(r => r.style?.link_uri || r.style?.underline);
        obj.runs.forEach(r => {
          if (!hadLinkedRuns || r.style?.link_uri || r.style?.underline) {
            r.style = { ...(r.style || {}), underline: Boolean(metaPatch.underline) };
          }
        });
      }
    }
    obj.provenance = obj.provenance || {};
    obj.provenance.dirty = true;
    if (obj.provenance.origin !== 'inserted') obj.provenance.origin = 'modified';
    this.notify('meta-updated');
    return obj;
  }

  createUserGroup(pageIndex, objectIds = []) {
    const page = this.getPage(pageIndex);
    if (!page || objectIds.length < 2) return null;
    this.snapshot();

    const matched = objectIds.map(id => this.findObject(pageIndex, id)).filter(Boolean);
    if (matched.length < 2) return null;

    const grpId = `p${pageIndex}_ugrp_${Date.now().toString(36)}`;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    matched.forEach(({ obj }) => {
      obj.group_id = grpId;
      x1 = Math.min(x1, obj.bbox.x);
      y1 = Math.min(y1, obj.bbox.y);
      x2 = Math.max(x2, obj.bbox.x + obj.bbox.width);
      y2 = Math.max(y2, obj.bbox.y + obj.bbox.height);
    });

    const grp = {
      id: grpId,
      kind: 'group',
      group_type: 'user_group',
      label: 'Custom Group',
      bbox: { x: x1, y: y1, width: Math.max(4, x2 - x1), height: Math.max(4, y2 - y1) },
      column_index: 0,
      reading_order: 0,
      child_ids: matched.map(m => m.obj.id)
    };
    page.groups = page.groups || [];
    page.groups.push(grp);
    this.notify('grouped');
    return grp;
  }

  ungroupUserGroup(pageIndex, groupId) {
    const page = this.getPage(pageIndex);
    if (!page || !groupId) return false;
    this.snapshot();

    for (const col of ['texts', 'images', 'icons', 'vectors']) {
      (page[col] || []).forEach(o => {
        if (o.group_id === groupId) o.group_id = null;
      });
    }
    page.groups = (page.groups || []).filter(g => g.id !== groupId);
    this.notify('ungrouped');
    return true;
  }
}
