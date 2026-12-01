/**
 * BioTailr AI — Fabric.js + PDF.js Interactive Object-Level PDF Studio.
 *
 * Uses PDF.js for original page reference rendering and Fabric.js v6 for
 * object-level canvas interaction, strictly synchronized with DocumentModelStore
 * in zoom-invariant PDF-point coordinates (72 DPI).
 *
 * Rendering & Crispness Strategy:
 *  - Disables Fabric offscreen objectCaching on text, vectors, and images so
 *    every object renders directly as sharp native vectors/text at full backing DPR.
 *  - Computes an adaptive high-DPI backing ratio (>= 2x on standard 1x displays,
 *    bounded by a 16MP pixel budget for memory safety) shared identically by
 *    both PDF.js and Fabric.js canvases.
 *  - Recomputes backing resolution cleanly on zoom changes and container resizes.
 */

import { DocumentModelStore } from './document-model.js';
import { runLocalMagicTransform } from './local-ai-engine.js';

const MAX_CANVAS_PIXELS = 16_000_000;
const MAX_CANVAS_EDGE = 4096;

export class FabricPdfStudio {
  constructor(options = {}) {
    this.container = options.container;
    this.store = options.store || new DocumentModelStore();
    this.client = options.client;
    this.onSelectionChange = options.onSelectionChange || (() => {});
    this.onStateChange = options.onStateChange || (() => {});

    this.currentPageIndex = 0;
    this.zoom = 1.15;
    this.viewMode = 'editable'; // 'editable' | 'original_pdf' | 'split_compare'
    this.fabricCanvas = null;
    this.pdfJsDoc = null;
    this.isSyncingFromModel = false;
    this.objectMap = new Map(); // modelId -> fabric.Object
    this._activeScale = this.zoom;
    this._loadedPdfFonts = new Map(); // cleanFontName -> @font-face CSS family alias
    this._resizeObserver = null;
    this._resizeTimer = null;
    this._lastContainerWidth = 0;

    this._clipboardObject = null;
    this._copiedStyle = null;
    this._stylePainterActive = false;
    this._findHighlightMatches = [];
    this._findHighlightActiveKey = null;
    this._pillEl = null;
    this._ctxMenuEl = null;
    this._modalEl = null;
    this._toastEl = null;
    this._toastTimer = null;

    this._attachContainerResizeObserver();
    this._bindGlobalOverlayDismiss();
  }

  _bindGlobalOverlayDismiss() {
    if (typeof document === 'undefined' || this._globalDismissBound) return;
    this._globalDismissBound = true;
    document.addEventListener('mousedown', (e) => {
      if (this._ctxMenuEl && this._ctxMenuEl.style.display !== 'none' && !this._ctxMenuEl.contains(e.target)) {
        this._hideContextMenu();
      }
    });
    window.addEventListener('scroll', () => this._positionFloatingPill(), true);
    window.addEventListener('resize', () => {
      this._hideContextMenu();
      this._positionFloatingPill();
    });
  }

  _attachContainerResizeObserver() {
    if (!this.container || typeof ResizeObserver === 'undefined') return;
    this._lastContainerWidth = this.container.clientWidth || 0;
    this._resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const newW = Math.round(entry.contentRect.width);
      if (Math.abs(newW - this._lastContainerWidth) < 16) return;
      this._lastContainerWidth = newW;
      if (this.viewMode === 'split_compare' && this.getCurrentPage()) {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => {
          this.render();
        }, 120);
      }
    });
    this._resizeObserver.observe(this.container);
  }

  /**
   * Compute memory-safe backing pixel ratio so 1x and fractional-DPI screens
   * always receive >= 2x crisp oversampling without exceeding 16MP.
   */
  computeEffectiveDpr(cssWidth, cssHeight) {
    const rawDpr = Number(window.devicePixelRatio || 1);
    let target = Math.max(2.0, Math.min(rawDpr, 3.0));
    const safeW = Math.max(1, cssWidth);
    const safeH = Math.max(1, cssHeight);

    const maxByPixels = Math.sqrt(MAX_CANVAS_PIXELS / (safeW * safeH));
    const maxByEdge = Math.min(MAX_CANVAS_EDGE / safeW, MAX_CANVAS_EDGE / safeH);
    target = Math.min(target, maxByPixels, maxByEdge);
    return Math.max(1.0, Math.round(target * 100) / 100);
  }

  _computeSplitFitScale(page) {
    const availW = (this.container?.clientWidth || 960) - 72;
    const twoPaneW = Math.max(260, (availW - 20) / 2);
    const fitByWidth = twoPaneW / Math.max(1, page.width_pt);
    // Use user zoom when two panes fit side-by-side, otherwise fit comfortably without shrinking below 0.72
    return Math.max(0.72, Math.min(this.zoom, fitByWidth));
  }

  _inferFontVariantDescriptors(fontName = '') {
    const clean = String(fontName || '').replace(/__sub\d+$/i, '').trim();
    const low = clean.toLowerCase();
    const isBold = /(bold|black|heavy|semibold|demi|medi|-bd|_bd|bdmt|cmbx|sfbx|ecbx|600|700|800|900)/i.test(low);
    const isItalic = /(italic|oblique|slant|cmti|cmsl)/i.test(low);
    const base = clean
      .replace(/[,_-]?(BoldItalic|BoldOblique|BoldMT|PS-BoldMT|PS-ItalicMT|PS-BoldItalicMT|PSMT|SemiBold|ExtraBold|DemiBold|Medium|Regular|Italic|Oblique|Black|Heavy|Bold|Light|Book|Roman|MT|-Bd|_Bd)$/i, '')
      .replace(/[,_-]?(Bold|Italic|Oblique|Regular|Medium|SemiBold|MT)+$/i, '')
      .replace(/[^A-Za-z0-9_]/g, '_') || 'Font';
    return {
      clean,
      base,
      weight: isBold ? 'bold' : 'normal',
      style: isItalic ? 'italic' : 'normal'
    };
  }

  async _loadEmbeddedPdfFonts(fontsMap = {}) {
    this._loadedPdfFonts.clear();
    if (!fontsMap || typeof FontFace === 'undefined' || !document.fonts) return;
    let idx = 0;
    for (const [rawKey, dataUri] of Object.entries(fontsMap)) {
      if (!rawKey || !dataUri) continue;
      idx += 1;
      const info = this._inferFontVariantDescriptors(rawKey);
      const baseAlias = `BioPdfBase_${info.base}`;
      const exactAlias = `BioPdfExact_${info.clean.replace(/[^A-Za-z0-9_]/g, '_')}`;
      const descriptors = { weight: info.weight, style: info.style };
      try {
        const ffBase = new FontFace(baseAlias, `url(${dataUri})`, descriptors);
        const loadedBase = await ffBase.load();
        document.fonts.add(loadedBase);
        this._loadedPdfFonts.set(info.clean, baseAlias);
        this._loadedPdfFonts.set(`base:${info.base}`, baseAlias);

        // Also register exact alias matching requested weight/style for direct fallback lookup
        const ffExact = new FontFace(exactAlias, `url(${dataUri})`, descriptors);
        const loadedExact = await ffExact.load();
        document.fonts.add(loadedExact);
        this._loadedPdfFonts.set(`exact:${info.clean}`, exactAlias);
      } catch (e) {
        // Fallback smoothly to CSS web-font stack if subset font fails browser FontFace validation
      }
    }
    try {
      await document.fonts.ready;
    } catch (e) {}
  }

  async loadReconstruction({ model, originalBytes }) {
    this.store.setModel(model);
    this.currentPageIndex = 0;
    this.pdfJsDoc = null;

    await this._loadEmbeddedPdfFonts(model?.embedded_fonts_data || {});

    if (originalBytes && typeof window.pdfjsLib !== 'undefined') {
      try {
        this.pdfJsDoc = await window.pdfjsLib.getDocument({ data: originalBytes.slice(0) }).promise;
      } catch (e) {
        console.warn('[FabricPdfStudio] PDF.js load warning:', e);
      }
    }

    await this.render();
    this.onStateChange({ type: 'loaded', model, pageIndex: this.currentPageIndex });
  }

  getPageCount() {
    return this.store.getModel()?.page_count || this.store.getModel()?.pages?.length || 1;
  }

  getCurrentPage() {
    return this.store.getPage(this.currentPageIndex);
  }

  async setPage(pageIndex) {
    const count = this.getPageCount();
    const clamped = Math.max(0, Math.min(count - 1, pageIndex));
    if (clamped === this.currentPageIndex) return;
    this.currentPageIndex = clamped;
    await this.render();
    this.onStateChange({ type: 'page', pageIndex: this.currentPageIndex });
  }

  async setZoom(newZoom) {
    this.zoom = Math.max(0.45, Math.min(2.5, Math.round(newZoom * 100) / 100));
    const page = this.getCurrentPage();
    if (!page) {
      this.onStateChange({ type: 'zoom', zoom: this.zoom });
      return;
    }

    if (this.viewMode === 'editable' && this.fabricCanvas) {
      const cssW = Math.round(page.width_pt * this.zoom);
      const cssH = Math.round(page.height_pt * this.zoom);
      const dpr = this.computeEffectiveDpr(cssW, cssH);
      this._activeScale = this.zoom;

      if (window.fabric?.config) {
        window.fabric.config.devicePixelRatio = dpr;
      }

      const frame = this.fabricCanvas.lowerCanvasEl?.closest('.recon-page-frame');
      if (frame) {
        frame.style.width = `${cssW}px`;
        frame.style.height = `${cssH}px`;
      }

      this.fabricCanvas.setDimensions({ width: cssW, height: cssH });
      this.fabricCanvas.setZoom(this.zoom);
      this.fabricCanvas.requestRenderAll();
    } else {
      await this.render();
    }
    this.onStateChange({ type: 'zoom', zoom: this.zoom });
  }

  async setViewMode(mode) {
    this.viewMode = mode;
    await this.render();
    this.onStateChange({ type: 'viewMode', viewMode: mode });
  }

  async render() {
    if (!this.container) return;
    const page = this.getCurrentPage();
    if (!page) return;

    if (this.fabricCanvas) {
      try { this.fabricCanvas.dispose(); } catch (e) {}
      this.fabricCanvas = null;
    }
    this._hideFloatingPill();
    this._hideContextMenu();
    this._hideInlineModal();
    this.objectMap.clear();
    this.container.innerHTML = '';

    const wPx = Math.round(page.width_pt * this.zoom);
    const hPx = Math.round(page.height_pt * this.zoom);

    if (this.viewMode === 'original_pdf') {
      this._activeScale = this.zoom;
      const wrap = document.createElement('div');
      wrap.className = 'recon-page-frame';
      wrap.style.width = `${wPx}px`;
      wrap.style.height = `${hPx}px`;
      const cvs = document.createElement('canvas');
      wrap.appendChild(cvs);
      this.container.appendChild(wrap);
      await this._renderOriginalPdfJsToCanvas(cvs, this.currentPageIndex + 1, this.zoom);
      return;
    }

    if (this.viewMode === 'split_compare') {
      const fitScale = this._computeSplitFitScale(page);
      this._activeScale = fitScale;
      const splitW = Math.round(page.width_pt * fitScale);
      const splitH = Math.round(page.height_pt * fitScale);

      const splitWrap = document.createElement('div');
      splitWrap.className = 'recon-split-compare';

      const leftCol = document.createElement('div');
      leftCol.className = 'recon-split-pane';
      leftCol.innerHTML = `<div class="recon-pane-label">Original PDF (Page ${this.currentPageIndex + 1})</div>`;
      const origFrame = document.createElement('div');
      origFrame.className = 'recon-page-frame';
      origFrame.style.width = `${splitW}px`;
      origFrame.style.height = `${splitH}px`;
      const origCvs = document.createElement('canvas');
      origFrame.appendChild(origCvs);
      leftCol.appendChild(origFrame);

      const rightCol = document.createElement('div');
      rightCol.className = 'recon-split-pane';
      rightCol.innerHTML = `<div class="recon-pane-label">Reconstructed Editable Canvas</div>`;
      const editFrame = document.createElement('div');
      editFrame.className = 'recon-page-frame';
      editFrame.style.width = `${splitW}px`;
      editFrame.style.height = `${splitH}px`;
      const editCvs = document.createElement('canvas');
      editCvs.id = 'recon-fabric-canvas';
      editFrame.appendChild(editCvs);
      rightCol.appendChild(editFrame);

      splitWrap.appendChild(leftCol);
      splitWrap.appendChild(rightCol);
      this.container.appendChild(splitWrap);

      await this._renderOriginalPdfJsToCanvas(origCvs, this.currentPageIndex + 1, fitScale);
      await this._mountFabricCanvas(editCvs, page, fitScale);
      return;
    }

    // Default: Full Reconstructed Editable Canvas
    this._activeScale = this.zoom;
    const frame = document.createElement('div');
    frame.className = 'recon-page-frame';
    frame.style.width = `${wPx}px`;
    frame.style.height = `${hPx}px`;

    const canvasEl = document.createElement('canvas');
    canvasEl.id = 'recon-fabric-canvas';
    frame.appendChild(canvasEl);
    this.container.appendChild(frame);

    await this._mountFabricCanvas(canvasEl, page, this.zoom);
  }

  async _renderOriginalPdfJsToCanvas(canvasEl, pageNum, scaleOverride = null) {
    const scale = scaleOverride || this.zoom;
    const pageModel = this.getCurrentPage();
    const cssW = Math.round((pageModel?.width_pt || 595) * scale);
    const cssH = Math.round((pageModel?.height_pt || 842) * scale);
    const dpr = this.computeEffectiveDpr(cssW, cssH);

    if (!this.pdfJsDoc) {
      const ctx = canvasEl.getContext('2d');
      canvasEl.width = Math.round(cssW * dpr);
      canvasEl.height = Math.round(cssH * dpr);
      canvasEl.style.width = `${cssW}px`;
      canvasEl.style.height = `${cssH}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#64748b';
      ctx.font = '14px Inter, sans-serif';
      ctx.fillText('Original PDF preview unavailable in current session.', 24, 40);
      return;
    }

    const pdfPage = await this.pdfJsDoc.getPage(pageNum);
    const vp = pdfPage.getViewport({ scale });
    const exactCssW = Math.round(vp.width);
    const exactCssH = Math.round(vp.height);
    const effDpr = this.computeEffectiveDpr(exactCssW, exactCssH);

    canvasEl.width = Math.round(exactCssW * effDpr);
    canvasEl.height = Math.round(exactCssH * effDpr);
    canvasEl.style.width = `${exactCssW}px`;
    canvasEl.style.height = `${exactCssH}px`;

    const ctx = canvasEl.getContext('2d', { alpha: false });
    ctx.setTransform(effDpr, 0, 0, effDpr, 0, 0);
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
  }

  async _mountFabricCanvas(canvasEl, page, scale) {
    const F = window.fabric;
    if (!F || !F.Canvas) {
      throw new Error('Fabric.js is not loaded.');
    }

    const wPx = Math.round(page.width_pt * scale);
    const hPx = Math.round(page.height_pt * scale);
    const effDpr = this.computeEffectiveDpr(wPx, hPx);

    // Ensure Fabric uses the exact same memory-safe high-DPI backing ratio as PDF.js
    if (F.config) {
      F.config.devicePixelRatio = effDpr;
    }
    if (F.FabricObject?.ownDefaults) {
      F.FabricObject.ownDefaults.objectCaching = false;
    }

    const fc = new F.Canvas(canvasEl, {
      width: wPx,
      height: hPx,
      enableRetinaScaling: true,
      imageSmoothingEnabled: true,
      backgroundColor: page.background_color || '#ffffff',
      preserveObjectStacking: true,
      selection: true
    });
    fc.setZoom(scale);
    this.fabricCanvas = fc;
    this.isSyncingFromModel = true;

    try {
      // 1. If scanned page with recovered background image, lock background layer beneath editable OCR objects
      if (page.scanned_background_uri && F.FabricImage) {
        try {
          const bgImg = await F.FabricImage.fromURL(page.scanned_background_uri);
          bgImg.set({
            left: 0,
            top: 0,
            scaleX: page.width_pt / (bgImg.width || page.width_pt),
            scaleY: page.height_pt / (bgImg.height || page.height_pt),
            objectCaching: false,
            imageSmoothing: true,
            selectable: false,
            evented: false,
            excludeFromExport: false
          });
          fc.add(bgImg);
        } catch (err) {
          console.warn('[FabricPdfStudio] Scanned background load failed:', err);
        }
      }

      // 2. Collect all visible objects sorted by z_index
      const renderables = [];
      (page.vectors || []).forEach(v => {
        if (!v.provenance?.deleted) renderables.push({ kind: 'vector', z: v.z_index || 10, data: v });
      });
      (page.images || []).forEach(im => {
        if (!im.provenance?.deleted && !im.is_page_background) {
          renderables.push({ kind: 'image', z: im.z_index || 30, data: im });
        }
      });
      (page.icons || []).forEach(ico => {
        if (!ico.provenance?.deleted) renderables.push({ kind: 'icon', z: ico.z_index || 60, data: ico });
      });
      (page.texts || []).forEach(t => {
        if (!t.provenance?.deleted) renderables.push({ kind: 'text', z: t.z_index || 100, data: t });
      });
      renderables.sort((a, b) => a.z - b.z);

      for (const item of renderables) {
        let fObj = null;
        if (item.kind === 'vector') {
          fObj = this._createFabricVector(F, item.data);
        } else if (item.kind === 'image') {
          fObj = await this._createFabricImage(F, item.data);
        } else if (item.kind === 'icon') {
          fObj = await this._createFabricIcon(F, item.data);
        } else if (item.kind === 'text') {
          fObj = this._createFabricText(F, item.data, page);
        }
        if (fObj) {
          const isLowConf = Boolean(item.data.provenance?.low_confidence);
          const isLocked = Boolean(item.data.locked);
          fObj.set({
            objectCaching: false,
            bioTailrId: item.data.id,
            bioTailrKind: item.kind,
            borderColor: isLowConf ? '#f59e0b' : '#7c3aed',
            cornerColor: '#ffffff',
            cornerStrokeColor: isLowConf ? '#f59e0b' : '#7c3aed',
            cornerStyle: 'circle',
            cornerSize: 8,
            transparentCorners: false,
            borderScaleFactor: 1.5,
            lockMovementX: isLocked,
            lockMovementY: isLocked,
            lockScalingX: isLocked,
            lockScalingY: isLocked,
            lockRotation: isLocked,
            hasControls: !isLocked
          });
          if (item.kind === 'text' && isLocked) {
            fObj.set({ editable: false });
          }
          fc.add(fObj);
          this.objectMap.set(item.data.id, fObj);
        }
      }
    } finally {
      this.isSyncingFromModel = false;
    }

    this._bindFabricEvents(fc);
    fc.requestRenderAll();
  }

  _parseDashArray(dashesStr) {
    if (!dashesStr || typeof dashesStr !== 'string') return null;
    const m = dashesStr.match(/\[([^\]]+)\]/);
    if (!m) return null;
    const nums = m[1].trim().split(/\s+/).map(Number).filter(n => !Number.isNaN(n) && n > 0);
    return nums.length > 0 ? nums : null;
  }

  _createFabricVector(F, v) {
    const fill = v.style?.fill_color || 'transparent';
    const stroke = v.style?.stroke_color || (fill === 'transparent' ? '#000000' : null);
    const strokeWidth = v.style?.stroke_width ?? (stroke ? 1 : 0);
    const opacity = v.style?.opacity ?? 1;
    const dashArr = this._parseDashArray(v.dashes);

    if (v.shape_type === 'line') {
      const p1 = v.points?.[0] || [v.bbox.x, v.bbox.y];
      const p2 = v.points?.[1] || [v.bbox.x + v.bbox.width, v.bbox.y + v.bbox.height];
      return new F.Line([p1[0], p1[1], p2[0], p2[1]], {
        stroke: stroke || v.style?.color || '#000000',
        strokeWidth: Math.max(0.45, strokeWidth),
        strokeDashArray: dashArr,
        opacity,
        objectCaching: false,
        selectable: true,
        hasRotatingPoint: true
      });
    }

    if (v.shape_type === 'circle') {
      const rx = Math.max(0.5, v.bbox.width / 2);
      const ry = Math.max(0.5, v.bbox.height / 2);
      const thickDot = fill === 'transparent' && v.style?.stroke_color && strokeWidth >= Math.min(rx, ry) * 0.85;
      return new F.Ellipse({
        left: v.bbox.x,
        top: v.bbox.y,
        rx,
        ry,
        fill: thickDot ? v.style.stroke_color : fill,
        stroke: thickDot ? null : (v.style?.stroke_color || null),
        strokeWidth: (!thickDot && v.style?.stroke_color) ? strokeWidth : 0,
        strokeDashArray: dashArr,
        opacity,
        objectCaching: false,
        angle: v.rotation || 0
      });
    }

    if (v.shape_type === 'path' && v.svg_path && F.Path) {
      try {
        const origW = Math.max(0.5, v.provenance?.original_bbox?.width || v.bbox.width);
        const origH = Math.max(0.5, v.provenance?.original_bbox?.height || v.bbox.height);
        const pathObj = new F.Path(v.svg_path, {
          left: v.bbox.x,
          top: v.bbox.y,
          fill,
          stroke,
          strokeWidth,
          strokeUniform: true,
          strokeDashArray: dashArr,
          fillRule: v.even_odd ? 'evenodd' : 'nonzero',
          opacity,
          objectCaching: false,
          angle: v.rotation || 0
        });
        pathObj.set({
          scaleX: v.bbox.width / origW,
          scaleY: v.bbox.height / origH
        });
        return pathObj;
      } catch (e) {
        // Fallback to rect only if SVG path malformed
      }
    }

    return new F.Rect({
      left: v.bbox.x,
      top: v.bbox.y,
      width: Math.max(0.5, v.bbox.width),
      height: Math.max(0.5, v.bbox.height),
      fill,
      stroke,
      strokeWidth,
      strokeDashArray: dashArr,
      opacity,
      objectCaching: false,
      angle: v.rotation || 0
    });
  }

  async _createFabricIcon(F, ico) {
    // 1. Prefer high-DPI transparent rasterized icon image so complex SVG/glyph icons render cleanly without black-spot winding artifacts
    const uri = this.store.resolveAssetDataUri(ico);
    if (uri && F.FabricImage) {
      try {
        const img = await F.FabricImage.fromURL(uri);
        const natW = img.width || ico.bbox.width;
        const natH = img.height || ico.bbox.height;
        img.set({
          left: ico.bbox.x,
          top: ico.bbox.y,
          scaleX: ico.bbox.width / Math.max(1, natW),
          scaleY: ico.bbox.height / Math.max(1, natH),
          objectCaching: false,
          imageSmoothing: true,
          angle: ico.rotation || 0
        });
        return img;
      } catch (e) {}
    }

    // 2. Fallback: vector icon cluster or font icon SVG path with evenodd winding
    const subpaths = ico.subpaths || [];
    const origW = Math.max(0.5, ico.provenance?.original_bbox?.width || ico.bbox.width);
    const origH = Math.max(0.5, ico.provenance?.original_bbox?.height || ico.bbox.height);
    const sx = ico.bbox.width / origW;
    const sy = ico.bbox.height / origH;

    if (subpaths.length > 1 && F.Path && F.Group) {
      const children = [];
      for (const sp of subpaths) {
        if (!sp.svg_path) continue;
        try {
          const spFill = sp.fill_color || 'transparent';
          const spStroke = sp.stroke_color || (spFill === 'transparent' ? (ico.style?.color || '#000000') : null);
          const p = new F.Path(sp.svg_path, {
            fill: spFill,
            stroke: spStroke,
            strokeWidth: sp.stroke_width || (spStroke ? 0.8 : 0),
            strokeUniform: true,
            fillRule: (sp.even_odd ?? ico.even_odd) ? 'evenodd' : 'nonzero',
            opacity: sp.opacity ?? 1,
            objectCaching: false
          });
          children.push(p);
        } catch (e) {}
      }
      if (children.length > 0) {
        const grp = new F.Group(children, {
          left: ico.bbox.x,
          top: ico.bbox.y,
          scaleX: sx,
          scaleY: sy,
          objectCaching: false,
          angle: ico.rotation || 0
        });
        return grp;
      }
    }

    if (ico.svg_path && F.Path) {
      try {
        const sp0 = subpaths[0] || {};
        const spFill = ico.style?.fill_color || sp0.fill_color || 'transparent';
        const spStroke = sp0.stroke_color || ico.style?.stroke_color || (spFill === 'transparent' ? (ico.style?.color || '#000000') : null);
        const p = new F.Path(ico.svg_path, {
          left: ico.bbox.x,
          top: ico.bbox.y,
          fill: spFill,
          stroke: spStroke,
          strokeWidth: sp0.stroke_width || ico.style?.stroke_width || (spStroke ? 0.8 : 0),
          strokeUniform: true,
          fillRule: (sp0.even_odd ?? ico.even_odd) ? 'evenodd' : 'nonzero',
          opacity: ico.style?.opacity ?? 1,
          scaleX: sx,
          scaleY: sy,
          objectCaching: false,
          angle: ico.rotation || 0
        });
        return p;
      } catch (e) {}
    }

    return null;
  }

  async _createFabricImage(F, im) {
    const uri = this.store.resolveAssetDataUri(im);
    if (!uri || !F.FabricImage) return null;
    try {
      const img = await F.FabricImage.fromURL(uri);
      const natW = img.width || im.natural_width || im.bbox.width;
      const natH = img.height || im.natural_height || im.bbox.height;

      let cropX = 0;
      let cropY = 0;
      let visW = natW;
      let visH = natH;
      if (im.crop_box && im.crop_box.width > 0 && im.crop_box.height > 0) {
        if (im.crop_box.x + im.crop_box.width <= 1.05 && im.crop_box.y + im.crop_box.height <= 1.05) {
          cropX = Math.round(im.crop_box.x * natW);
          cropY = Math.round(im.crop_box.y * natH);
          visW = Math.max(2, Math.round(im.crop_box.width * natW));
          visH = Math.max(2, Math.round(im.crop_box.height * natH));
        } else {
          cropX = Math.round(im.crop_box.x);
          cropY = Math.round(im.crop_box.y);
          visW = Math.max(2, Math.round(im.crop_box.width));
          visH = Math.max(2, Math.round(im.crop_box.height));
        }
      }

      img.set({
        left: im.bbox.x,
        top: im.bbox.y,
        cropX,
        cropY,
        width: visW,
        height: visH,
        scaleX: im.bbox.width / Math.max(1, visW),
        scaleY: im.bbox.height / Math.max(1, visH),
        opacity: im.opacity ?? 1,
        objectCaching: false,
        imageSmoothing: true,
        angle: im.rotation || 0
      });
      return img;
    } catch (e) {
      return null;
    }
  }

  _resolveCanvasFontFamily(family, origFontName = '') {
    const raw = (family || 'Helvetica').trim();
    const origClean = (origFontName || '').includes('+')
      ? origFontName.split('+').slice(1).join('+').trim()
      : (origFontName || '').trim();
    const baseAlias = origClean ? this._loadedPdfFonts?.get(origClean) : null;
    const exactAlias = origClean ? this._loadedPdfFonts?.get(`exact:${origClean}`) : null;
    const pdfPrefixes = [];
    if (baseAlias) pdfPrefixes.push(`"${baseAlias}"`);
    if (exactAlias && exactAlias !== baseAlias) pdfPrefixes.push(`"${exactAlias}"`);
    const pdfAlias = pdfPrefixes.length ? `${pdfPrefixes.join(', ')}, ` : '';

    if (/^helvetica$/i.test(raw)) {
      return `${pdfAlias}Arial, Arimo, Helvetica, sans-serif`;
    }
    if (/^calibri$/i.test(raw)) {
      return `${pdfAlias}Calibri, Carlito, Arial, sans-serif`;
    }
    if (/^times new roman$/i.test(raw)) {
      return `${pdfAlias}"Times New Roman", Tinos, Times, serif`;
    }
    if (/^courier new$/i.test(raw)) {
      return `${pdfAlias}"Courier New", Courier, monospace`;
    }
    if (/^georgia$/i.test(raw)) {
      return `${pdfAlias}Georgia, Tinos, serif`;
    }
    if (/^lora$/i.test(raw)) {
      return `${pdfAlias}"Lora", Georgia, Tinos, serif`;
    }
    return `${pdfAlias}"${raw}", Arial, Arimo, sans-serif`;
  }

  _buildFabricRunStyles(t) {
    const runs = t.runs || [];
    if (runs.length <= 1) return null;
    const text = t.text || '';
    const styles = {};
    let searchPos = 0;

    // Precompute line start offsets in t.text
    const lines = text.split('\n');
    const lineStarts = [];
    let acc = 0;
    for (const ln of lines) {
      lineStarts.push(acc);
      acc += ln.length + 1;
    }

    const posToLineChar = (idx) => {
      for (let li = lineStarts.length - 1; li >= 0; li--) {
        if (idx >= lineStarts[li]) {
          return [li, idx - lineStarts[li]];
        }
      }
      return [0, idx];
    };

    for (const r of runs) {
      const rTxt = r.text || '';
      const trimmed = rTxt.trim();
      // Never advance searchPos on whitespace-only spans (line-wrap trim can shift space matches across words)
      if (!trimmed) continue;

      let startIdx = text.indexOf(rTxt, searchPos);
      let matchLen = rTxt.length;
      if (startIdx < 0) {
        startIdx = text.indexOf(trimmed, searchPos);
        matchLen = trimmed.length;
      }
      if (startIdx < 0) {
        const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
        const rx = new RegExp(escaped);
        const m = rx.exec(text.slice(searchPos));
        if (m) {
          startIdx = searchPos + m.index;
          matchLen = m[0].length;
        }
      }
      if (startIdx < 0) continue;

      const rStyle = r.style || {};
      const charStyle = {
        fontFamily: this._resolveCanvasFontFamily(rStyle.font_family || t.style?.font_family, rStyle.original_font_name || ''),
        fontSize: Math.max(5, Number(rStyle.font_size || t.style?.font_size || 10)),
        fontWeight: rStyle.font_weight_css || rStyle.font_weight || 'normal',
        fontStyle: rStyle.font_style || 'normal',
        underline: Boolean(rStyle.underline),
        fill: rStyle.color || t.style?.color || '#000000'
      };
      for (let k = 0; k < matchLen; k++) {
        const absIdx = startIdx + k;
        if (text[absIdx] === '\n') continue;
        const [li, ci] = posToLineChar(absIdx);
        if (!styles[li]) styles[li] = {};
        const isEdgeSpace = text[absIdx] === ' ' && Boolean(rStyle.underline) && (k === 0 || k === matchLen - 1);
        styles[li][ci] = isEdgeSpace ? { ...charStyle, underline: false } : charStyle;
      }
      searchPos = startIdx + matchLen;
    }
    return Object.keys(styles).length > 0 ? styles : null;
  }

  _createFabricText(F, t, page) {
    const st = t.style || {};
    const fontSize = Math.max(6, Number(st.font_size || 10));
    const pdfLineHeight = Math.max(1.0, Number(st.line_height || 1.25));
    // Fabric.js multiplies Textbox.lineHeight by _fontSizeMult (1.13); cancel it so multi-line pitch matches PDF baseline step
    const fabricLineHeight = Math.max(0.85, Math.min(2.2, pdfLineHeight / 1.13));
    const isLowConf = Boolean(t.provenance?.low_confidence);
    const isOcr = Boolean(t.provenance?.ocr_engine) || t.provenance?.origin === 'ocr';
    const isJustifiedSoftWrap = st.align === 'justify' && Array.isArray(t.wrapped_lines) && t.wrapped_lines.length > 1;
    const expectedLineCount = isJustifiedSoftWrap ? t.wrapped_lines.length : (t.text || '').split('\n').length;
    const isMultiline = expectedLineCount > 1;

    // Align Fabric line-0 baseline strictly to PyMuPDF origin.y (Fabric baseline = top + fontSize * (1.13 - 0.222))
    const firstBaselineY = t.runs?.[0]?.baseline_y;
    const topPos = (typeof firstBaselineY === 'number' && firstBaselineY > 0)
      ? Math.max(0, firstBaselineY - fontSize * 0.908)
      : Math.max(0, t.bbox.y);

    const boxWidth = isJustifiedSoftWrap
      ? Math.max(24, t.bbox.width + 0.5)
      : isMultiline
        ? Math.max(24, t.bbox.width + Math.max(8, fontSize * 0.7))
        : Math.max(24, t.bbox.width + Math.max(10, fontSize * 0.8));

    const runStyles = this._buildFabricRunStyles(t);

    const tb = new F.Textbox(t.text || '', {
      left: t.bbox.x,
      top: topPos,
      width: boxWidth,
      fontFamily: this._resolveCanvasFontFamily(st.font_family, st.original_font_name),
      fontSize,
      fontWeight: st.font_weight_css || st.font_weight || 'normal',
      fontStyle: st.font_style || 'normal',
      underline: Boolean(st.underline),
      linethrough: Boolean(st.linethrough),
      fill: st.color || '#000000',
      opacity: st.opacity ?? 1,
      textAlign: isJustifiedSoftWrap ? 'justify-left' : (st.align || 'left'),
      lineHeight: fabricLineHeight,
      padding: 0,
      styles: runStyles || {},
      objectCaching: false,
      angle: t.rotation || 0,
      editable: !t.locked,
      splitByGrapheme: false,
      backgroundColor: (isOcr && page.classification?.kind === 'scanned' && t.provenance?.dirty)
        ? 'rgba(255,255,255,0.94)'
        : '',
      borderColor: isLowConf ? '#f59e0b' : '#7c3aed',
      cornerColor: '#ffffff',
      cornerStrokeColor: isLowConf ? '#f59e0b' : '#7c3aed',
      cornerStyle: 'circle',
      cornerSize: 8,
      transparentCorners: false,
      borderScaleFactor: 1.5
    });

    if (typeof st.char_spacing === 'number' && !Number.isNaN(st.char_spacing)) {
      tb.set({ charSpacing: st.char_spacing });
    } else if (!isMultiline && (t.text || '').length >= 3 && t.bbox.width > 12 && typeof tb.calcTextWidth === 'function') {
      const actualW = tb.calcTextWidth();
      const diff = t.bbox.width - actualW;
      if (diff > 1.2 || diff < -1.8) {
        const rawCs = Math.round((diff / Math.max(1, t.text.length - 1)) * 1000 / fontSize);
        const clampedCs = Math.max(-28, Math.min(180, rawCs));
        if (clampedCs !== 0) {
          tb.set({ charSpacing: clampedCs });
        }
      }
    } else if (isJustifiedSoftWrap && tb._textLines) {
      if (tb._textLines.length > expectedLineCount) {
        for (const csTry of [-6, -12, -18, -24]) {
          tb.set({ charSpacing: csTry });
          if ((tb._textLines?.length || expectedLineCount) <= expectedLineCount) break;
        }
      } else if (tb._textLines.length < expectedLineCount) {
        // Fallback to exact PDF line breaks if browser font metrics fit fewer lines than original PDF
        const explicitText = t.wrapped_lines.join('\n');
        const patchedModel = { ...t, text: explicitText, wrapped_lines: null, style: { ...st, align: 'left' } };
        tb.set({
          text: explicitText,
          textAlign: 'left',
          width: Math.max(24, t.bbox.width + Math.max(8, fontSize * 0.7)),
          styles: this._buildFabricRunStyles(patchedModel) || {},
        });
      }
      if ((tb._textLines?.length || 0) > expectedLineCount) {
        tb.set({ width: boxWidth + Math.max(6, fontSize * 0.8), charSpacing: 0 });
      }
    } else if (isMultiline && tb._textLines && tb._textLines.length > expectedLineCount) {
      // Prevent unintended extra soft-wrap on pre-wrapped PDF paragraphs
      tb.set({ width: boxWidth + Math.max(10, fontSize * 1.1) });
    }

    return tb;
  }

  _bindFabricEvents(fc) {
    const emitSelection = () => {
      const active = fc.getActiveObject();
      if (!active) {
        this.onSelectionChange(null);
        this._hideFloatingPill();
        return;
      }
      if (active.type === 'activeSelection' || active.type === 'activeselection') {
        const ids = (active.getObjects?.() || []).map(o => o.bioTailrId).filter(Boolean);
        const hits = ids.map(id => this.store.findObject(this.currentPageIndex, id)).filter(Boolean);
        const ugrp = hits.find(h => h.obj?.group_id && /_ugrp_/.test(h.obj.group_id))?.obj?.group_id || null;
        const allSameGroup = Boolean(ugrp) && hits.every(h => h.obj?.group_id === ugrp);
        this.onSelectionChange({ multi: true, ids, userGroupId: allSameGroup ? ugrp : null });
        this._hideFloatingPill();
        return;
      }
      const hit = active.bioTailrId ? this.store.findObject(this.currentPageIndex, active.bioTailrId) : null;
      this.onSelectionChange(hit ? { multi: false, ...hit } : null);
      if (hit && this.viewMode === 'editable') {
        this._showFloatingPill(hit, active);
      } else {
        this._hideFloatingPill();
      }
    };

    fc.on('selection:created', async (opt) => {
      if (this._stylePainterActive && this._copiedStyle && !this.isSyncingFromModel) {
        const sel = opt?.selected?.[0] || fc.getActiveObject();
        if (sel?.bioTailrId) {
          this._stylePainterActive = false;
          await this.updateSelectedStyle({ ...this._copiedStyle });
          this._showToast('Style applied');
        }
      }
      emitSelection();
    });
    fc.on('selection:updated', async (opt) => {
      if (this._stylePainterActive && this._copiedStyle && !this.isSyncingFromModel) {
        const sel = opt?.selected?.[0] || fc.getActiveObject();
        if (sel?.bioTailrId) {
          this._stylePainterActive = false;
          await this.updateSelectedStyle({ ...this._copiedStyle });
          this._showToast('Style applied');
        }
      }
      emitSelection();
    });
    fc.on('selection:cleared', () => {
      this.onSelectionChange(null);
      this._hideFloatingPill();
    });

    fc.on('object:moving', () => this._hideFloatingPill());
    fc.on('object:scaling', () => this._hideFloatingPill());
    fc.on('object:rotating', () => this._hideFloatingPill());

    if (fc.upperCanvasEl) {
      fc.upperCanvasEl.addEventListener('contextmenu', (e) => {
        if (this.viewMode !== 'editable') return;
        e.preventDefault();
        e.stopPropagation();

        let target = null;
        try {
          const found = typeof fc.findTarget === 'function' ? fc.findTarget(e) : null;
          target = found?.target || (found?.bioTailrId ? found : null);
        } catch (err) {}

        if (target && target !== fc.getActiveObject()) {
          fc.setActiveObject(target);
          fc.requestRenderAll();
          emitSelection();
        }
        this._openContextMenu(e.clientX, e.clientY);
      });
    }

    fc.on('text:changed', (opt) => {
      if (this.isSyncingFromModel) return;
      const obj = opt.target;
      if (!obj || !obj.bioTailrId) return;
      const page = this.getCurrentPage();
      if (page?.classification?.kind === 'scanned') {
        obj.set('backgroundColor', 'rgba(255,255,255,0.94)');
      }
      this.store.updateTextObject(
        this.currentPageIndex,
        obj.bioTailrId,
        {
          text: obj.text,
          bbox: {
            x: obj.left,
            y: obj.top,
            width: Math.max(12, obj.getScaledWidth()),
            height: Math.max(8, obj.getScaledHeight())
          }
        },
        false
      );
      this._positionFloatingPill();
      this.onStateChange({ type: 'edited' });
    });

    fc.on('text:editing:entered', () => {
      this.store.snapshot();
      this._hideContextMenu();
    });

    fc.on('object:modified', (opt) => {
      if (this.isSyncingFromModel) return;
      const target = opt.target;
      if (!target) return;

      const syncSingle = (fObj) => {
        if (!fObj.bioTailrId) return;
        const kind = fObj.bioTailrKind;
        const w = Math.max(2, fObj.getScaledWidth());
        const h = Math.max(2, fObj.getScaledHeight());

        if (kind === 'text') {
          fObj.set({ width: w, scaleX: 1, scaleY: 1 });
          this.store.updateTextObject(this.currentPageIndex, fObj.bioTailrId, {
            text: fObj.text,
            bbox: { x: fObj.left, y: fObj.top, width: w, height: h }
          });
        } else {
          this.store.updateObjectGeometry(this.currentPageIndex, fObj.bioTailrId, {
            bbox: { x: fObj.left, y: fObj.top, width: w, height: h },
            rotation: fObj.angle || 0
          });
        }
      };

      if (target.type === 'activeSelection' || target.type === 'activeselection') {
        (target.getObjects?.() || []).forEach(syncSingle);
      } else {
        syncSingle(target);
      }
      emitSelection();
      this.onStateChange({ type: 'modified' });
    });

    fc.on('after:render', ({ ctx }) => {
      if (ctx === fc.contextContainer) {
        this._drawFindHighlights(ctx, fc);
      }
    });
  }

  /**
   * Store Find & Replace match spans and highlight them directly on the canvas.
   * Non-destructive: drawn via after:render overlay without mutating document styles.
   */
  setFindHighlights(matches = [], activeHit = null) {
    this._findHighlightMatches = Array.isArray(matches) ? matches : [];
    this._findHighlightActiveKey = activeHit
      ? `${activeHit.pageIndex}:${activeHit.objId}:${activeHit.start}:${activeHit.length}`
      : null;
    this.fabricCanvas?.requestRenderAll();
  }

  clearFindHighlights() {
    if (!this._findHighlightMatches.length && !this._findHighlightActiveKey) return;
    this._findHighlightMatches = [];
    this._findHighlightActiveKey = null;
    this.fabricCanvas?.requestRenderAll();
  }

  _drawFindHighlights(ctx, fc) {
    if (!this._findHighlightMatches.length || this.viewMode === 'original_pdf') return;
    const pageMatches = this._findHighlightMatches.filter((m) => m.pageIndex === this.currentPageIndex);
    if (!pageMatches.length) return;

    const v = fc.viewportTransform || [1, 0, 0, 1, 0, 0];
    const zoom = Math.max(0.5, fc.getZoom() || 1);
    const ordered = [];
    let activeEntry = null;
    for (const m of pageMatches) {
      const key = `${m.pageIndex}:${m.objId}:${m.start}:${m.length}`;
      if (key === this._findHighlightActiveKey) {
        activeEntry = { m, isActive: true };
      } else {
        ordered.push({ m, isActive: false });
      }
    }
    if (activeEntry) ordered.push(activeEntry);

    for (const { m, isActive } of ordered) {
      const fObj = this.objectMap.get(m.objId);
      if (!fObj || typeof fObj._getLeftOffset !== 'function') continue;
      if (!fObj._textLines || !fObj.__charBounds || !fObj.__charBounds.length) {
        try { fObj.initDimensions?.(); } catch (e) {}
      }
      const lines = fObj._textLines || [];
      if (!lines.length || !fObj.__charBounds) continue;

      const matchStart = m.start;
      const matchEnd = m.start + m.length;
      const leftOffset = fObj._getLeftOffset();
      let topOffset = fObj._getTopOffset();
      let cursor = 0;

      const rects = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineLen = line.length;
        const heightOfLine = fObj.getHeightOfLine(i);
        const lineEnd = cursor + lineLen;
        if (matchEnd > cursor && matchStart < lineEnd && lineLen > 0) {
          const bounds = fObj.__charBounds[i];
          if (bounds && bounds.length) {
            const ovStart = Math.max(matchStart, cursor);
            const ovEnd = Math.min(matchEnd, lineEnd);
            const c0 = Math.max(0, Math.min(bounds.length - 1, ovStart - cursor));
            const c1 = Math.max(c0, Math.min(bounds.length - 1, ovEnd - cursor - 1));
            const b0 = bounds[c0];
            const b1 = bounds[c1];
            if (b0 && b1) {
              const lineLeft = leftOffset + fObj._getLineLeftOffset(i);
              const glyphH = heightOfLine / (fObj.lineHeight || 1);
              const rx = lineLeft + (b0.left || 0) - 1.5;
              const rw = Math.max(4, ((b1.left || 0) + (b1.width || b1.kernedWidth || 4)) - (b0.left || 0) + 3);
              const rh = Math.max((fObj.fontSize || 10) * 1.12, glyphH) + 2;
              const ry = topOffset - 1;
              rects.push({ rx, ry, rw, rh });
            }
          }
        }
        topOffset += heightOfLine;
        const gap = typeof fObj.missingNewlineOffset === 'function' ? fObj.missingNewlineOffset(i, false) : 1;
        cursor += lineLen + gap;
      }

      if (!rects.length) continue;
      const mat = fObj.calcTransformMatrix();
      ctx.save();
      ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5]);
      ctx.transform(mat[0], mat[1], mat[2], mat[3], mat[4], mat[5]);
      ctx.fillStyle = isActive ? 'rgba(251, 146, 60, 0.42)' : 'rgba(250, 204, 21, 0.36)';
      ctx.strokeStyle = isActive ? '#ea580c' : 'rgba(202, 138, 4, 0.55)';
      ctx.lineWidth = (isActive ? 1.4 : 0.8) / zoom;
      for (const { rx, ry, rw, rh } of rects) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') {
          ctx.roundRect(rx, ry, rw, rh, 2);
        } else {
          ctx.rect(rx, ry, rw, rh);
        }
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ─── Studio Actions ─────────────────────────────────────────────────────────

  async addText(text = 'New Text Block') {
    const obj = this.store.addTextObject(this.currentPageIndex, { text });
    await this.render();
    const fObj = this.objectMap.get(obj.id);
    if (fObj && this.fabricCanvas) {
      this.fabricCanvas.setActiveObject(fObj);
      this.fabricCanvas.requestRenderAll();
    }
    this.onStateChange({ type: 'added', obj });
  }

  async addShape(shapeType = 'rect') {
    const obj = this.store.addVectorObject(this.currentPageIndex, { shapeType });
    await this.render();
    const fObj = this.objectMap.get(obj.id);
    if (fObj && this.fabricCanvas) {
      this.fabricCanvas.setActiveObject(fObj);
      this.fabricCanvas.requestRenderAll();
    }
    this.onStateChange({ type: 'added', obj });
  }

  async addImageFromFile(file) {
    if (!file) return;
    const dataUri = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const dims = await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth || 140, h: img.naturalHeight || 140 });
      img.onerror = () => resolve({ w: 140, h: 140 });
      img.src = dataUri;
    });
    const maxDim = 130;
    const ratio = Math.min(maxDim / dims.w, maxDim / dims.h, 1);
    const obj = this.store.addImageObject(this.currentPageIndex, {
      dataUri,
      bbox: { x: 60, y: 60, width: Math.round(dims.w * ratio), height: Math.round(dims.h * ratio) },
      naturalWidth: dims.w,
      naturalHeight: dims.h
    });
    await this.render();
    const fObj = this.objectMap.get(obj.id);
    if (fObj && this.fabricCanvas) {
      this.fabricCanvas.setActiveObject(fObj);
      this.fabricCanvas.requestRenderAll();
    }
    this.onStateChange({ type: 'added', obj });
  }

  async deleteSelected() {
    if (!this.fabricCanvas) return;
    const active = this.fabricCanvas.getActiveObject();
    if (!active) return;

    const ids = (active.type === 'activeSelection' || active.type === 'activeselection')
      ? (active.getObjects?.() || []).map(o => o.bioTailrId).filter(Boolean)
      : (active.bioTailrId ? [active.bioTailrId] : []);

    if (!ids.length) return;
    ids.forEach(id => this.store.deleteObject(this.currentPageIndex, id));
    this.onSelectionChange(null);
    await this.render();
    this.onStateChange({ type: 'deleted' });
  }

  async updateSelectedStyle(stylePatch) {
    if (!this.fabricCanvas) return;
    const active = this.fabricCanvas.getActiveObject();
    if (!active || !active.bioTailrId) return;

    this.store.updateObjectStyle(this.currentPageIndex, active.bioTailrId, stylePatch);
    const hit = this.store.findObject(this.currentPageIndex, active.bioTailrId);
    if (!hit) return;

    if (hit.collection === 'texts') {
      const nextFont = this._resolveCanvasFontFamily(hit.obj.style.font_family, hit.obj.style.original_font_name);
      const lh = Math.max(0.85, Math.min(2.5, Number(hit.obj.style.line_height || 1.25) / 1.13));
      const patchObj = {
        fontFamily: nextFont,
        fontSize: hit.obj.style.font_size,
        fontWeight: hit.obj.style.font_weight,
        fontStyle: hit.obj.style.font_style,
        underline: Boolean(hit.obj.style.underline),
        linethrough: Boolean(hit.obj.style.linethrough),
        fill: hit.obj.style.color,
        opacity: hit.obj.style.opacity ?? 1,
        textAlign: hit.obj.style.align,
        lineHeight: lh
      };
      if (typeof hit.obj.style.char_spacing === 'number') {
        patchObj.charSpacing = hit.obj.style.char_spacing;
      }
      if ('font_weight' in stylePatch) {
        this.store.updateObjectStyle(this.currentPageIndex, active.bioTailrId, { font_weight_css: stylePatch.font_weight });
      }
      if ('align' in stylePatch && stylePatch.align !== 'justify') {
        hit.obj.wrapped_lines = null;
      }
      if (active.styles && Object.keys(active.styles).length > 0) {
        const charPatch = {};
        if ('font_family' in stylePatch) charPatch.fontFamily = nextFont;
        if ('font_size' in stylePatch) charPatch.fontSize = hit.obj.style.font_size;
        if ('font_weight' in stylePatch) charPatch.fontWeight = hit.obj.style.font_weight;
        if ('font_style' in stylePatch) charPatch.fontStyle = hit.obj.style.font_style;
        if ('underline' in stylePatch) charPatch.underline = Boolean(hit.obj.style.underline);
        if ('linethrough' in stylePatch) charPatch.linethrough = Boolean(hit.obj.style.linethrough);
        if ('color' in stylePatch) charPatch.fill = hit.obj.style.color;
        if (Object.keys(charPatch).length > 0) {
          for (const li of Object.keys(active.styles)) {
            for (const ci of Object.keys(active.styles[li] || {})) {
              active.styles[li][ci] = { ...active.styles[li][ci], ...charPatch };
            }
          }
        }
      }
      active.set({ ...patchObj, dirty: true });
    } else if (hit.collection === 'vectors' || hit.collection === 'icons') {
      const st = hit.obj.style || {};
      const isStrokeOnly = hit.collection === 'vectors' && (hit.obj.shape_type === 'line' || !st.fill_color);
      if ('color' in stylePatch && isStrokeOnly) {
        this.store.updateObjectStyle(this.currentPageIndex, active.bioTailrId, { stroke_color: stylePatch.color, fill_color: null }, false);
      }
      const nextFill = hit.obj.style.fill_color || 'transparent';
      const nextStroke = hit.obj.style.stroke_color || null;
      if (active.type === 'group' && active.getObjects) {
        active.getObjects().forEach(ch => ch.set({
          ...(nextFill !== 'transparent' ? { fill: nextFill } : {}),
          ...(nextStroke ? { stroke: nextStroke } : {}),
          opacity: hit.obj.style.opacity ?? 1
        }));
      } else {
        active.set({
          fill: isStrokeOnly ? 'transparent' : (hit.obj.style.fill_color || hit.obj.style.color || 'transparent'),
          stroke: hit.obj.style.stroke_color || (isStrokeOnly ? hit.obj.style.color : null),
          opacity: hit.obj.style.opacity ?? 1
        });
      }
    } else if (hit.collection === 'images' && 'opacity' in stylePatch) {
      this.store.updateObjectGeometry(this.currentPageIndex, active.bioTailrId, { opacity: stylePatch.opacity }, false);
      active.set({ opacity: stylePatch.opacity });
    }
    this.fabricCanvas.requestRenderAll();
    this._positionFloatingPill();
    this.onSelectionChange({ multi: false, ...hit });
    this.onStateChange({ type: 'style' });
  }

  async cropSelectedImage(mode = 'inset10') {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active?.bioTailrId || active.bioTailrKind !== 'image') return false;
    const hit = this.store.findObject(this.currentPageIndex, active.bioTailrId);
    if (!hit) return false;

    if (mode === 'reset') {
      this.store.updateImageCrop(this.currentPageIndex, active.bioTailrId, null);
    } else if (mode === 'square') {
      const nw = hit.obj.natural_width || hit.obj.bbox.width || 100;
      const nh = hit.obj.natural_height || hit.obj.bbox.height || 100;
      const ratio = nw / Math.max(1, nh);
      let crop = { x: 0, y: 0, width: 1, height: 1 };
      if (ratio > 1) {
        const wNorm = 1 / ratio;
        crop = { x: (1 - wNorm) / 2, y: 0, width: wNorm, height: 1 };
      } else if (ratio < 1) {
        const hNorm = ratio;
        crop = { x: 0, y: (1 - hNorm) / 2, width: 1, height: hNorm };
      }
      this.store.updateImageCrop(this.currentPageIndex, active.bioTailrId, crop);
    } else {
      const cur = hit.obj.crop_box || { x: 0, y: 0, width: 1, height: 1 };
      const dw = cur.width * 0.1;
      const dh = cur.height * 0.1;
      if (cur.width - 2 * dw > 0.15 && cur.height - 2 * dh > 0.15) {
        this.store.updateImageCrop(this.currentPageIndex, active.bioTailrId, {
          x: cur.x + dw,
          y: cur.y + dh,
          width: cur.width - 2 * dw,
          height: cur.height - 2 * dh
        });
      }
    }
    await this.render();
    const fObj = this.objectMap.get(hit.obj.id);
    if (fObj && this.fabricCanvas) {
      this.fabricCanvas.setActiveObject(fObj);
      this.fabricCanvas.requestRenderAll();
    }
    this.onStateChange({ type: 'cropped' });
    return true;
  }

  async bringForwardSelected() {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active?.bioTailrId) return;
    const id = active.bioTailrId;
    this.store.reorderLayer(this.currentPageIndex, id, 'forward');
    await this._selectAndRenderById(id);
    this.onStateChange({ type: 'layer' });
  }

  async sendBackwardSelected() {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active?.bioTailrId) return;
    const id = active.bioTailrId;
    this.store.reorderLayer(this.currentPageIndex, id, 'backward');
    await this._selectAndRenderById(id);
    this.onStateChange({ type: 'layer' });
  }

  async groupSelected() {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active || !(active.type === 'activeSelection' || active.type === 'activeselection')) return;
    const ids = (active.getObjects?.() || []).map(o => o.bioTailrId).filter(Boolean);
    if (ids.length < 2) return;
    const grp = this.store.createUserGroup(this.currentPageIndex, ids);
    await this.render();
    const F = window.fabric;
    if (grp && F?.ActiveSelection && this.fabricCanvas) {
      const fObjs = ids.map(id => this.objectMap.get(id)).filter(Boolean);
      if (fObjs.length >= 2) {
        const sel = new F.ActiveSelection(fObjs, { canvas: this.fabricCanvas });
        this.fabricCanvas.setActiveObject(sel);
        this.fabricCanvas.requestRenderAll();
        this.onSelectionChange({ multi: true, ids, userGroupId: grp.id });
      }
    }
    this.onStateChange({ type: 'grouped' });
  }

  async ungroupSelected() {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active) return;
    let groupId = null;
    if (active.bioTailrId) {
      const hit = this.store.findObject(this.currentPageIndex, active.bioTailrId);
      if (hit?.obj?.group_id && /_ugrp_/.test(hit.obj.group_id)) groupId = hit.obj.group_id;
    } else if (active.type === 'activeSelection' || active.type === 'activeselection') {
      const objs = active.getObjects?.() || [];
      for (const o of objs) {
        const hit = o.bioTailrId ? this.store.findObject(this.currentPageIndex, o.bioTailrId) : null;
        if (hit?.obj?.group_id && /_ugrp_/.test(hit.obj.group_id)) {
          groupId = hit.obj.group_id;
          break;
        }
      }
    }
    if (!groupId) return;
    this.store.ungroupUserGroup(this.currentPageIndex, groupId);
    await this.render();
    this.onSelectionChange(null);
    this.onStateChange({ type: 'ungrouped' });
  }

  async undo() {
    if (this.store.undo()) {
      await this.render();
      this.onStateChange({ type: 'undo' });
    }
  }

  async redo() {
    if (this.store.redo()) {
      await this.render();
      this.onStateChange({ type: 'redo' });
    }
  }

  // ─── Extended Typography & Canva Context / Floating Actions ─────────────────

  _escHtml(str = '') {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  _getSelectedHit() {
    const active = this.fabricCanvas?.getActiveObject();
    if (!active?.bioTailrId) return null;
    const hit = this.store.findObject(this.currentPageIndex, active.bioTailrId);
    return hit ? { active, ...hit } : null;
  }

  _getPrimaryLinkUri(obj) {
    if (!obj) return '';
    if (obj.style?.link_uri) return obj.style.link_uri;
    const runHit = (obj.runs || []).find(r => r.style?.link_uri);
    return runHit?.style?.link_uri || '';
  }

  async _selectAndRenderById(id) {
    await this.render();
    const fObj = this.objectMap.get(id);
    if (fObj && this.fabricCanvas) {
      this.fabricCanvas.setActiveObject(fObj);
      this.fabricCanvas.requestRenderAll();
      const hit = this.store.findObject(this.currentPageIndex, id);
      if (hit) {
        this.onSelectionChange({ multi: false, ...hit });
        if (this.viewMode === 'editable') this._showFloatingPill(hit, fObj);
      }
    }
  }

  async toggleTextCase() {
    const sel = this._getSelectedHit();
    if (!sel || sel.collection !== 'texts') return;
    const cur = sel.obj.text || '';
    const next = cur === cur.toUpperCase() ? cur.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : cur.toUpperCase();
    this.store.updateTextObject(this.currentPageIndex, sel.obj.id, { text: next });
    await this._selectAndRenderById(sel.obj.id);
    this.onStateChange({ type: 'edited' });
  }

  async toggleBulletList() {
    const sel = this._getSelectedHit();
    if (!sel || sel.collection !== 'texts') return;
    const lines = (sel.obj.text || '').split('\n');
    const allBulleted = lines.every(l => !l.trim() || /^\s*[•\-\*▪]\s+/.test(l));
    const nextLines = lines.map(l => {
      if (!l.trim()) return l;
      return allBulleted ? l.replace(/^\s*[•\-\*▪]\s+/, '') : `• ${l.replace(/^\s*/, '')}`;
    });
    this.store.updateTextObject(this.currentPageIndex, sel.obj.id, { text: nextLines.join('\n') });
    await this._selectAndRenderById(sel.obj.id);
    this.onStateChange({ type: 'edited' });
  }

  async copySelected() {
    const sel = this._getSelectedHit();
    if (!sel) return false;
    this._clipboardObject = { collection: sel.collection, obj: structuredClone(sel.obj) };
    if (sel.collection === 'texts' && sel.obj.text && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(sel.obj.text); } catch (e) {}
    }
    this._showToast('Copied to clipboard');
    return true;
  }

  copyStyleSelected() {
    const sel = this._getSelectedHit();
    if (!sel || !sel.obj.style) return false;
    this._copiedStyle = structuredClone(sel.obj.style);
    this._stylePainterActive = true;
    this._showToast('Style copied — click any element to apply');
    return true;
  }

  async pasteClipboard() {
    if (!this._clipboardObject) return false;
    const res = this.store.pasteObject(this.currentPageIndex, this._clipboardObject);
    if (!res) return false;
    await this._selectAndRenderById(res.obj.id);
    this.onStateChange({ type: 'added', obj: res.obj });
    this._showToast('Pasted');
    return true;
  }

  async duplicateSelected() {
    const sel = this._getSelectedHit();
    if (!sel) return false;
    const res = this.store.duplicateObject(this.currentPageIndex, sel.obj.id);
    if (!res) return false;
    await this._selectAndRenderById(res.obj.id);
    this.onStateChange({ type: 'added', obj: res.obj });
    return true;
  }

  async setLayerSelected(mode = 'forward') {
    const sel = this._getSelectedHit();
    if (!sel) return false;
    this.store.setLayerOrder(this.currentPageIndex, sel.obj.id, mode);
    await this._selectAndRenderById(sel.obj.id);
    this.onStateChange({ type: 'layer' });
    return true;
  }

  async alignSelected(align = 'center') {
    const sel = this._getSelectedHit();
    if (!sel) return false;
    this.store.alignObjectToPage(this.currentPageIndex, sel.obj.id, align);
    await this._selectAndRenderById(sel.obj.id);
    this.onStateChange({ type: 'modified' });
    return true;
  }

  async toggleLockSelected() {
    const sel = this._getSelectedHit();
    if (!sel) return false;
    const updated = this.store.toggleLockObject(this.currentPageIndex, sel.obj.id);
    if (!updated) return false;
    const isLocked = Boolean(updated.locked);
    sel.active.set({
      lockMovementX: isLocked,
      lockMovementY: isLocked,
      lockScalingX: isLocked,
      lockScalingY: isLocked,
      lockRotation: isLocked,
      hasControls: !isLocked,
      ...(sel.collection === 'texts' ? { editable: !isLocked } : {})
    });
    this.fabricCanvas.requestRenderAll();
    this._showFloatingPill({ collection: sel.collection, obj: updated }, sel.active);
    this.onSelectionChange({ multi: false, collection: sel.collection, obj: updated });
    this._showToast(isLocked ? 'Element locked' : 'Element unlocked');
    return true;
  }

  // ─── Toast Notification ────────────────────────────────────────────────────

  _showToast(msg) {
    if (!this._toastEl) {
      const el = document.createElement('div');
      el.className = 'recon-toast';
      document.body.appendChild(el);
      this._toastEl = el;
    }
    this._toastEl.textContent = msg;
    this._toastEl.style.display = 'block';
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      if (this._toastEl) this._toastEl.style.display = 'none';
    }, 2200);
  }

  // ─── Floating Selection & Link Pill ────────────────────────────────────────

  _getSelectionScreenRect(fObj) {
    if (!this.fabricCanvas?.upperCanvasEl || !fObj) return null;
    const cvsRect = this.fabricCanvas.upperCanvasEl.getBoundingClientRect();
    const br = fObj.getBoundingRect(true);
    const scale = this._activeScale || this.zoom || 1;
    const left = cvsRect.left + br.left * scale;
    const top = cvsRect.top + br.top * scale;
    const width = Math.max(12, br.width * scale);
    const height = Math.max(10, br.height * scale);
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  _ensureFloatingPill() {
    if (this._pillEl) return this._pillEl;
    const pill = document.createElement('div');
    pill.id = 'recon-floating-pill';
    pill.className = 'recon-floating-pill';
    document.body.appendChild(pill);
    this._pillEl = pill;
    return pill;
  }

  _hideFloatingPill() {
    if (this._pillEl) this._pillEl.style.display = 'none';
  }

  _positionFloatingPill() {
    if (!this._pillEl || this._pillEl.style.display === 'none') return;
    const sel = this._getSelectedHit();
    if (!sel || this.viewMode !== 'editable') {
      this._hideFloatingPill();
      return;
    }
    const rect = this._getSelectionScreenRect(sel.active);
    if (!rect) return;
    const pw = this._pillEl.offsetWidth || 260;
    const ph = this._pillEl.offsetHeight || 38;
    let x = rect.left + rect.width / 2 - pw / 2;
    x = Math.max(10, Math.min(window.innerWidth - pw - 10, x));
    let y = rect.bottom + 10;
    if (rect.top > 130) {
      y = rect.top - ph - 10;
    }
    y = Math.max(10, Math.min(window.innerHeight - ph - 10, y));
    this._pillEl.style.left = `${Math.round(x)}px`;
    this._pillEl.style.top = `${Math.round(y)}px`;
  }

  _showFloatingPill(hit, fObj) {
    if (typeof document === 'undefined' || !hit || !fObj) return;
    const pill = this._ensureFloatingPill();
    const obj = hit.obj;
    const linkUri = this._getPrimaryLinkUri(obj);
    const isLocked = Boolean(obj.locked);

    const pencilSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>';
    const commentSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="7" x2="12" y2="13"/><line x1="9" y1="10" x2="15" y2="10"/></svg>';
    const lockSvg = isLocked
      ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
      : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>';
    const dupSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/><line x1="15.5" y1="12.5" x2="15.5" y2="18.5"/><line x1="12.5" y1="15.5" x2="18.5" y2="15.5"/></svg>';
    const trashSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>';
    const moreSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';

    let html = '';
    if (linkUri) {
      const safeHref = this._escHtml(linkUri);
      html += `<a class="recon-pill-link" href="${safeHref}" target="_blank" rel="noopener noreferrer" title="${safeHref}">${safeHref}</a>`;
      html += `<button type="button" class="recon-pill-btn" data-pill-act="link" title="Edit Link (Ctrl+K)">${pencilSvg}</button>`;
      html += `<span class="recon-pill-sep"></span>`;
    }
    html += `<button type="button" class="recon-pill-btn${obj.comment ? ' is-active' : ''}" data-pill-act="comment" title="Comment (Ctrl+Alt+N)">${commentSvg}</button>`;
    html += `<button type="button" class="recon-pill-btn${isLocked ? ' is-active' : ''}" data-pill-act="lock" title="${isLocked ? 'Unlock' : 'Lock'} (Alt+Shift+L)">${lockSvg}</button>`;
    html += `<button type="button" class="recon-pill-btn" data-pill-act="duplicate" title="Duplicate (Ctrl+D)">${dupSvg}</button>`;
    html += `<button type="button" class="recon-pill-btn is-danger" data-pill-act="delete" title="Delete">${trashSvg}</button>`;
    html += `<button type="button" class="recon-pill-btn" data-pill-act="more" title="More options">${moreSvg}</button>`;

    pill.innerHTML = html;
    pill.style.display = 'flex';
    this._positionFloatingPill();

    pill.querySelectorAll('[data-pill-act]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = btn.dataset.pillAct;
        const bRect = btn.getBoundingClientRect();
        if (act === 'link') this.openLinkEditor(bRect);
        else if (act === 'comment') this.openCommentEditor(bRect);
        else if (act === 'lock') this.toggleLockSelected();
        else if (act === 'duplicate') this.duplicateSelected();
        else if (act === 'delete') this.deleteSelected();
        else if (act === 'more') this._openContextMenu(bRect.left, bRect.bottom + 6);
      });
    });
  }

  // ─── Right-Click Context Menu (1st Reference Image, No Crown Items) ────────

  _hideContextMenu() {
    if (this._ctxMenuEl) this._ctxMenuEl.style.display = 'none';
  }

  _openContextMenu(clientX, clientY) {
    if (typeof document === 'undefined') return;
    if (!this._ctxMenuEl) {
      const menu = document.createElement('div');
      menu.id = 'recon-context-menu';
      menu.className = 'recon-ctx-menu';
      document.body.appendChild(menu);
      this._ctxMenuEl = menu;
    }

    const sel = this._getSelectedHit();
    const hasSel = Boolean(sel);
    const isText = sel?.collection === 'texts';
    const isLocked = Boolean(sel?.obj?.locked);
    const canPaste = Boolean(this._clipboardObject);

    const icons = {
      copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
      copyStyle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M19 3H5a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z"/><path d="M10 11v4l-1 6h6l-1-6v-4"/></svg>',
      paste: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>',
      dup: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/><line x1="14.5" y1="11.5" x2="14.5" y2="17.5"/><line x1="11.5" y1="14.5" x2="17.5" y2="14.5"/></svg>',
      del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>',
      layer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>',
      align: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><line x1="4" y1="3" x2="4" y2="21"/><rect x="8" y="6" width="12" height="4" rx="1"/><rect x="8" y="14" width="8" height="4" rx="1"/></svg>',
      comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="7" x2="12" y2="13"/><line x1="9" y1="10" x2="15" y2="10"/></svg>',
      lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
      link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
      timing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
      alt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="8" r="1" fill="currentColor"/><path d="M8 11h8"/><path d="m10 17 2-4 2 4"/></svg>',
      magic: '<svg viewBox="0 0 24 24" fill="none" stroke="#6366f1" stroke-width="1.9"><path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8 19 13M17.8 6.2 19 5M3 21l9-9M12.2 6.2 11 5"/></svg>',
      chev: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>'
    };

    const row = (act, icon, label, kbd = '', disabled = false) => `
      <button type="button" class="recon-ctx-item" data-ctx-act="${act}" ${disabled ? 'disabled' : ''}>
        <span class="recon-ctx-left">${icon}<span>${label}</span></span>
        ${kbd ? `<kbd class="recon-ctx-kbd">${kbd}</kbd>` : ''}
      </button>`;

    const menu = this._ctxMenuEl;
    menu.innerHTML = `
      ${row('copy', icons.copy, 'Copy', 'Ctrl+C', !hasSel)}
      ${row('copy-style', icons.copyStyle, 'Copy style', 'Ctrl+Alt+C', !hasSel)}
      ${row('paste', icons.paste, 'Paste', 'Ctrl+V', !canPaste)}
      ${row('duplicate', icons.dup, 'Duplicate', 'Ctrl+D', !hasSel)}
      ${row('delete', icons.del, 'Delete', 'DELETE', !hasSel)}
      <div class="recon-ctx-sep"></div>
      <div class="recon-ctx-submenu-wrap">
        <button type="button" class="recon-ctx-item" ${!hasSel ? 'disabled' : ''}>
          <span class="recon-ctx-left">${icons.layer}<span>Layer</span></span>
          ${icons.chev}
        </button>
        <div class="recon-ctx-submenu">
          <button type="button" class="recon-ctx-item" data-ctx-act="layer-front">Bring to front</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="layer-forward">Bring forward</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="layer-backward">Send backward</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="layer-back">Send to back</button>
        </div>
      </div>
      <div class="recon-ctx-submenu-wrap">
        <button type="button" class="recon-ctx-item" ${!hasSel ? 'disabled' : ''}>
          <span class="recon-ctx-left">${icons.align}<span>Align to page</span></span>
          ${icons.chev}
        </button>
        <div class="recon-ctx-submenu">
          <button type="button" class="recon-ctx-item" data-ctx-act="align-left">Left</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="align-center">Center</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="align-right">Right</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="align-top">Top</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="align-middle">Middle</button>
          <button type="button" class="recon-ctx-item" data-ctx-act="align-bottom">Bottom</button>
        </div>
      </div>
      <div class="recon-ctx-sep"></div>
      ${row('comment', icons.comment, 'Comment', 'Ctrl+Alt+N', !hasSel)}
      ${row('lock', icons.lock, isLocked ? 'Unlock' : 'Lock', 'Alt+Shift+L', !hasSel)}
      ${row('link', icons.link, 'Link', 'Ctrl+K', !hasSel)}
      ${row('timing', icons.timing, 'Show element timing', '', !hasSel)}
      ${row('alt-text', icons.alt, 'Alternative text', '', !hasSel)}
      <div class="recon-ctx-sep"></div>
      ${row('magic-write', icons.magic, 'Magic Write', '', !isText)}
    `;

    menu.style.display = 'flex';
    const mw = menu.offsetWidth || 252;
    const mh = menu.offsetHeight || 420;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX));
    const top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;

    const flipSub = left + mw + 185 > window.innerWidth;
    menu.querySelectorAll('.recon-ctx-submenu').forEach(sm => sm.classList.toggle('flip-left', flipSub));

    menu.querySelectorAll('[data-ctx-act]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const act = btn.dataset.ctxAct;
        const anchorRect = { left, top, bottom: top + 28, right: left + mw };
        this._hideContextMenu();
        if (act === 'copy') await this.copySelected();
        else if (act === 'copy-style') this.copyStyleSelected();
        else if (act === 'paste') await this.pasteClipboard();
        else if (act === 'duplicate') await this.duplicateSelected();
        else if (act === 'delete') await this.deleteSelected();
        else if (act.startsWith('layer-')) await this.setLayerSelected(act.replace('layer-', ''));
        else if (act.startsWith('align-')) await this.alignSelected(act.replace('align-', ''));
        else if (act === 'comment') this.openCommentEditor(anchorRect);
        else if (act === 'lock') await this.toggleLockSelected();
        else if (act === 'link') this.openLinkEditor(anchorRect);
        else if (act === 'timing') this.openTimingModal(anchorRect);
        else if (act === 'alt-text') this.openAltTextEditor(anchorRect);
        else if (act === 'magic-write') this.openMagicWriteModal(anchorRect);
      });
    });
  }

  // ─── Inline Modals (Link, Comment, Alt Text, Timing, Magic Write) ──────────

  _hideInlineModal() {
    if (this._modalEl) this._modalEl.style.display = 'none';
  }

  _showInlineModal(title, bodyHtml, anchorRect = null) {
    if (!this._modalEl) {
      const box = document.createElement('div');
      box.id = 'recon-inline-modal';
      box.className = 'recon-inline-modal';
      document.body.appendChild(box);
      this._modalEl = box;
    }
    const modal = this._modalEl;
    modal.innerHTML = `
      <h5><span>${this._escHtml(title)}</span><button type="button" class="recon-inline-close" title="Close">&times;</button></h5>
      ${bodyHtml}
    `;
    modal.querySelector('.recon-inline-close')?.addEventListener('click', () => this._hideInlineModal());
    modal.style.display = 'flex';

    const sel = this._getSelectedHit();
    const fallbackRect = sel ? this._getSelectionScreenRect(sel.active) : null;
    const ref = anchorRect || fallbackRect || { left: 260, bottom: 180 };
    const mw = modal.offsetWidth || 310;
    const mh = modal.offsetHeight || 190;
    const x = Math.max(12, Math.min(window.innerWidth - mw - 12, ref.left));
    const y = Math.max(12, Math.min(window.innerHeight - mh - 12, (ref.bottom || 160) + 8));
    modal.style.left = `${Math.round(x)}px`;
    modal.style.top = `${Math.round(y)}px`;
    return modal;
  }

  openLinkEditor(anchorRect = null) {
    const sel = this._getSelectedHit();
    if (!sel) return;
    const curUrl = this._getPrimaryLinkUri(sel.obj);
    const hasU = Boolean(sel.obj.style?.underline || (sel.obj.runs || []).some(r => r.style?.underline));
    const modal = this._showInlineModal('Link (Ctrl+K)', `
      <input type="url" id="recon-modal-link-url" class="recon-inline-input" placeholder="https://example.com or mailto:..." value="${this._escHtml(curUrl)}">
      <label style="display:flex;align-items:center;gap:7px;font-size:0.79rem;color:#334155;cursor:pointer;">
        <input type="checkbox" id="recon-modal-link-underline" ${hasU || !curUrl ? 'checked' : ''}>
        <span>Underline linked text</span>
      </label>
      <div class="recon-inline-actions">
        ${curUrl ? '<button type="button" class="recon-mini-btn" id="recon-modal-link-remove">Remove</button>' : ''}
        <button type="button" class="recon-mini-btn" id="recon-modal-link-apply" style="background:#7c3aed;color:#fff;border-color:#7c3aed;">Apply</button>
      </div>
    `, anchorRect);

    const urlInput = modal.querySelector('#recon-modal-link-url');
    const uChk = modal.querySelector('#recon-modal-link-underline');
    urlInput?.focus();
    urlInput?.select();

    modal.querySelector('#recon-modal-link-apply')?.addEventListener('click', async () => {
      const nextUrl = (urlInput?.value || '').trim();
      this.store.updateObjectMeta(this.currentPageIndex, sel.obj.id, {
        link_uri: nextUrl || null,
        underline: nextUrl ? Boolean(uChk?.checked) : false
      });
      await this._selectAndRenderById(sel.obj.id);
      this._hideInlineModal();
      this.onStateChange({ type: 'style' });
      this._showToast(nextUrl ? 'Link updated' : 'Link removed');
    });

    modal.querySelector('#recon-modal-link-remove')?.addEventListener('click', async () => {
      this.store.updateObjectMeta(this.currentPageIndex, sel.obj.id, { link_uri: null, underline: false });
      await this._selectAndRenderById(sel.obj.id);
      this._hideInlineModal();
      this.onStateChange({ type: 'style' });
      this._showToast('Link removed');
    });
  }

  openCommentEditor(anchorRect = null) {
    const sel = this._getSelectedHit();
    if (!sel) return;
    const modal = this._showInlineModal('Comment (Ctrl+Alt+N)', `
      <textarea id="recon-modal-comment-txt" class="recon-inline-textarea" placeholder="Add a note for this element...">${this._escHtml(sel.obj.comment || '')}</textarea>
      <div class="recon-inline-actions">
        ${sel.obj.comment ? '<button type="button" class="recon-mini-btn" id="recon-modal-comment-clear">Clear</button>' : ''}
        <button type="button" class="recon-mini-btn" id="recon-modal-comment-save" style="background:#7c3aed;color:#fff;border-color:#7c3aed;">Save</button>
      </div>
    `, anchorRect);

    const ta = modal.querySelector('#recon-modal-comment-txt');
    ta?.focus();
    modal.querySelector('#recon-modal-comment-save')?.addEventListener('click', () => {
      const val = (ta?.value || '').trim();
      this.store.updateObjectMeta(this.currentPageIndex, sel.obj.id, { comment: val || null });
      const updated = this.store.findObject(this.currentPageIndex, sel.obj.id);
      if (updated) {
        this._showFloatingPill(updated, sel.active);
        this.onSelectionChange({ multi: false, ...updated });
      }
      this._hideInlineModal();
      this._showToast(val ? 'Comment saved' : 'Comment cleared');
    });
    modal.querySelector('#recon-modal-comment-clear')?.addEventListener('click', () => {
      this.store.updateObjectMeta(this.currentPageIndex, sel.obj.id, { comment: null });
      const updated = this.store.findObject(this.currentPageIndex, sel.obj.id);
      if (updated) {
        this._showFloatingPill(updated, sel.active);
        this.onSelectionChange({ multi: false, ...updated });
      }
      this._hideInlineModal();
      this._showToast('Comment cleared');
    });
  }

  openAltTextEditor(anchorRect = null) {
    const sel = this._getSelectedHit();
    if (!sel) return;
    const modal = this._showInlineModal('Alternative Text', `
      <textarea id="recon-modal-alt-txt" class="recon-inline-textarea" placeholder="Describe this element for screen readers &amp; ATS...">${this._escHtml(sel.obj.alt_text || '')}</textarea>
      <div class="recon-inline-actions">
        <button type="button" class="recon-mini-btn" id="recon-modal-alt-save" style="background:#7c3aed;color:#fff;border-color:#7c3aed;">Save Alt Text</button>
      </div>
    `, anchorRect);
    const ta = modal.querySelector('#recon-modal-alt-txt');
    ta?.focus();
    modal.querySelector('#recon-modal-alt-save')?.addEventListener('click', () => {
      const val = (ta?.value || '').trim();
      this.store.updateObjectMeta(this.currentPageIndex, sel.obj.id, { alt_text: val || null });
      const updated = this.store.findObject(this.currentPageIndex, sel.obj.id);
      if (updated) this.onSelectionChange({ multi: false, ...updated });
      this._hideInlineModal();
      this._showToast('Alternative text updated');
    });
  }

  openTimingModal(anchorRect = null) {
    const sel = this._getSelectedHit();
    if (!sel) return;
    const z = Number(sel.obj.z_index || 10);
    const ro = Number(sel.obj.reading_order || 0);
    const modal = this._showInlineModal('Element Timing & Layering', `
      <div style="font-size:0.78rem;color:#475569;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;justify-content:space-between;"><span>Element ID</span><strong>${this._escHtml(sel.obj.id)}</strong></div>
        <div style="display:flex;justify-content:space-between;"><span>Z-Index / Stack</span><strong>Layer ${z}</strong></div>
        <div style="display:flex;justify-content:space-between;"><span>Reading Order</span><strong>#${ro || 1}</strong></div>
        <div style="margin-top:4px;background:#f1f5f9;border-radius:6px;height:14px;overflow:hidden;position:relative;">
          <div style="width:100%;height:100%;background:linear-gradient(90deg,#7c3aed,#38bdf8);"></div>
          <span style="position:absolute;inset:0;font-size:0.65rem;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;">0.0s &mdash; 5.0s (Full Page)</span>
        </div>
      </div>
    `, anchorRect);
    return modal;
  }

  openMagicWriteModal(anchorRect = null) {
    const sel = this._getSelectedHit();
    if (!sel || sel.collection !== 'texts') return;
    const orig = sel.obj.text || '';
    const modal = this._showInlineModal('Magic Write', `
      <div class="recon-magic-chips">
        <button type="button" class="recon-magic-chip" data-mw-mode="polish">Polish wording</button>
        <button type="button" class="recon-magic-chip" data-mw-mode="action">Stronger verb</button>
        <button type="button" class="recon-magic-chip" data-mw-mode="concise">Make concise</button>
      </div>
      <textarea id="recon-modal-mw-txt" class="recon-inline-textarea">${this._escHtml(orig)}</textarea>
      <div class="recon-inline-actions">
        <button type="button" class="recon-mini-btn" id="recon-modal-mw-cancel">Cancel</button>
        <button type="button" class="recon-mini-btn" id="recon-modal-mw-apply" style="background:#7c3aed;color:#fff;border-color:#7c3aed;">Apply</button>
      </div>
    `, anchorRect);

    const ta = modal.querySelector('#recon-modal-mw-txt');
    const transformLocal = (txt, mode) => {
      const clean = txt.replace(/\s+/g, ' ').trim();
      if (mode === 'concise') {
        return clean.replace(/\b(responsible for|worked on|helped with|in order to)\b/gi, m => (m.toLowerCase() === 'in order to' ? 'to' : 'led'));
      }
      if (mode === 'action') {
        return clean
          .replace(/^(worked on|helped|assisted with|made|did)\b/i, 'Engineered')
          .replace(/^(developed|built)\b/i, 'Architected');
      }
      return clean.charAt(0).toUpperCase() + clean.slice(1);
    };

    modal.querySelectorAll('[data-mw-mode]').forEach(ch => {
      ch.addEventListener('click', async () => {
        if (!ta) return;
        const m = ch.dataset.mwMode;
        const mapped = m === 'action' ? 'metrics' : m === 'concise' ? 'shorten' : 'improve';
        ch.disabled = true;
        try {
          ta.value = await runLocalMagicTransform(ta.value, mapped);
        } catch (_e) {
          ta.value = transformLocal(ta.value, m);
        } finally {
          ch.disabled = false;
        }
      });
    });

    modal.querySelector('#recon-modal-mw-cancel')?.addEventListener('click', () => this._hideInlineModal());
    modal.querySelector('#recon-modal-mw-apply')?.addEventListener('click', async () => {
      const next = (ta?.value || '').trim();
      if (next && next !== orig) {
        this.store.updateTextObject(this.currentPageIndex, sel.obj.id, { text: next });
        await this._selectAndRenderById(sel.obj.id);
        this.onStateChange({ type: 'edited' });
        this._showToast('Magic Write applied');
      }
      this._hideInlineModal();
    });
  }
}
