import { resolveLocalImageUrl } from "./image-cache.js?v=1.8.75";

const MAX_MEM_IMAGES = 10;

export class MapViewer {
  constructor({ viewport, world, imageEl, overlayEl }) {
    this.viewport = viewport;
    this.world = world;
    this.imageEl = imageEl;
    this.overlayEl = overlayEl;

    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.map = null;
    this.highlightId = null;
    this.annotate = false;
    /** Modalità "Aggiungi": un dito disegna il riquadro, due dita zoom */
    this.addMode = false;
    this._viewInitialized = false;
    /** URL logica remota (non blob:) */
    this._lastRemote = "";
    /** @type {Map<string, string>} remote -> display url */
    this._resolved = new Map();
    this._loadToken = 0;

    /** @type {Map<number,{x:number,y:number}>} */
    this._pointers = new Map();
    /** @type {'none'|'pan'|'pinch'|'draw'} */
    this._mode = "none";
    this._pinch = null;
    this._panStart = null;
    this._dragTag = null;
    /** @type {{x0:number,y0:number,x1:number,y1:number}|null} coords immagine px */
    this._addDrag = null;
    /** Ultimo riquadro normalizzato disegnato */
    this._addRectNorm = null;
    /** Rect viewport cacheato durante gesture (evita layout thrash) */
    this._vpRect = null;
    this._rafPending = false;
    this._gesturing = false;
    this._moved = false;
    /**
     * Dopo un pinch, ignora le dita rimaste finché non si alzano tutte.
     * Evita lo “zoom a 1 dito” / pan storto tipico di iPhone.
     */
    this._waitLiftAll = false;

    this.onAnnotatePlace = null;
    this.onTagMoved = null;
    /** Tap/click su un tag esistente -> ricerca */
    this.onTagDoubleSelect = null;
    /** @type {null|((rect:{x:number,y:number,w:number,h:number})=>void)} */
    this.onAddRect = null;

    this._bind();
  }

  _bind() {
    const vp = this.viewport;
    // Touch Events = fonte di verità su iPhone (niente pointer fantasma)
    vp.addEventListener("touchstart", (e) => this._onTouchStart(e), {
      passive: false,
    });
    vp.addEventListener("touchmove", (e) => this._onTouchMove(e), {
      passive: false,
    });
    vp.addEventListener("touchend", (e) => this._onTouchEnd(e), {
      passive: false,
    });
    vp.addEventListener("touchcancel", (e) => this._onTouchEnd(e), {
      passive: false,
    });
    // Safari legacy: blocca zoom pagina sul viewport
    const blockGesture = (e) => e.preventDefault();
    vp.addEventListener("gesturestart", blockGesture, { passive: false });
    vp.addEventListener("gesturechange", blockGesture, { passive: false });
    vp.addEventListener("gestureend", blockGesture, { passive: false });

    // Mouse/pen only (touch già gestito sopra: evita doppio handling)
    vp.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") return;
      this._onMouseDown(e);
    });
    vp.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      this._onMouseMove(e);
    });
    vp.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch") return;
      this._onMouseUp(e);
    });
    vp.addEventListener("pointercancel", (e) => {
      if (e.pointerType === "touch") return;
      this._onMouseUp(e);
    });
    vp.addEventListener("dblclick", (e) => {
      e.preventDefault();
      this._emitTagDoubleSelect(e.clientX, e.clientY);
    });
    vp.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this._viewportRect(true);
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        this.zoomAt(cx, cy, factor);
      },
      { passive: false }
    );
  }

  _viewportRect(force = false) {
    if (!force && this._vpRect) return this._vpRect;
    this._vpRect = this.viewport.getBoundingClientRect();
    return this._vpRect;
  }

  _setGesturing(on) {
    if (this._gesturing === !!on) return;
    this._gesturing = !!on;
    this.viewport.classList.toggle("gesturing", this._gesturing);
  }

  /** Applica transform al prossimo frame (coalesce move multi-touch). */
  _scheduleTransform() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this.applyTransform();
    });
  }

  /** Sempre da TouchList viva: niente dita fantasma. */
  _syncTouches(touchList) {
    this._pointers.clear();
    for (let i = 0; i < touchList.length; i++) {
      const t = touchList.item(i);
      this._pointers.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
  }

  _touchPoints() {
    return [...this._pointers.values()];
  }

  _isUiChromeTouch(target) {
    return !!target?.closest?.(
      ".tag-box.edit, .label, button, input, select, textarea, a"
    );
  }

  _endGestureClean() {
    this._mode = "none";
    this._pinch = null;
    this._panStart = null;
    this._addDrag = null;
    this.viewport.classList.remove("panning");
    this._vpRect = null;
    this._setGesturing(false);
    this.applyTransform();
  }

  _emitTagDoubleSelect(clientX, clientY) {
    if (!this.onTagDoubleSelect) return;
    const tag = this.findTagAtClient(clientX, clientY);
    if (!tag) return;
    const now = Date.now();
    const id = String(tag.id);
    // Solo anti-doppio (pointerup + dblclick sullo STESSO tag).
    // Tap rapidi su tag diversi devono passare subito.
    if (
      this._lastEmitSelect &&
      this._lastEmitTagId === id &&
      now - this._lastEmitSelect < 100
    ) {
      return;
    }
    this._lastEmitSelect = now;
    this._lastEmitTagId = id;
    // Evidenzia subito (prima del resto UI) così il tap si sente istantaneo
    this.highlight(id);
    this.onTagDoubleSelect(tag);
  }

  /** Tag sotto le coordinate schermo (hit-test su tutti i tag della mappa). */
  findTagAtClient(clientX, clientY) {
    if (!this.map || !this.imageEl?.width) return null;
    const rect = this.viewport.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    const iw = this.imageEl.width;
    const ih = this.imageEl.height;
    const nx = (vx - this.tx) / this.scale / iw;
    const ny = (vy - this.ty) / this.scale / ih;
    const tags = this.map.tags || [];
    let best = null;
    let bestArea = Infinity;
    for (const t of tags) {
      const x = Number(t.x) || 0;
      const y = Number(t.y) || 0;
      const w = Math.max(Number(t.w) || 0.02, 0.01);
      const h = Math.max(Number(t.h) || 0.02, 0.01);
      // margine touch un po' più generoso per tap veloci
      const padX = 14 / this.scale / iw;
      const padY = 14 / this.scale / ih;
      if (
        nx >= x - padX &&
        nx <= x + w + padX &&
        ny >= y - padY &&
        ny <= y + h + padY
      ) {
        const area = w * h;
        if (area < bestArea) {
          best = t;
          bestArea = area;
        }
      }
    }
    return best;
  }

  setAnnotate(on) {
    this.annotate = !!on;
    if (this.annotate) this.setAddMode(false);
    this.viewport.classList.toggle("annotate", this.annotate);
    this.renderOverlay();
  }

  setAddMode(on) {
    this.addMode = !!on;
    if (this.addMode) {
      this.annotate = false;
      this.viewport.classList.remove("annotate");
    }
    this.viewport.classList.toggle("add-mode", this.addMode);
    this._addDrag = null;
    if (!this.addMode) this._addRectNorm = null;
    this.renderOverlay();
  }

  /** Client -> pixel immagine */
  _clientToImagePx(clientX, clientY) {
    const vp = this._viewportPoint(clientX, clientY);
    const iw = this.imageEl.naturalWidth || this.imageEl.width || 1;
    const ih = this.imageEl.naturalHeight || this.imageEl.height || 1;
    const x = (vp.x - this.tx) / this.scale;
    const y = (vp.y - this.ty) / this.scale;
    return {
      x: Math.min(iw, Math.max(0, x)),
      y: Math.min(ih, Math.max(0, y)),
      iw,
      ih,
    };
  }

  _normFromDrag(drag) {
    const iw = this.imageEl.naturalWidth || this.imageEl.width || 1;
    const ih = this.imageEl.naturalHeight || this.imageEl.height || 1;
    const left = Math.min(drag.x0, drag.x1);
    const top = Math.min(drag.y0, drag.y1);
    const right = Math.max(drag.x0, drag.x1);
    const bottom = Math.max(drag.y0, drag.y1);
    return {
      x: left / iw,
      y: top / ih,
      w: Math.max(0.008, (right - left) / iw),
      h: Math.max(0.01, (bottom - top) / ih),
    };
  }

  _paintSelectionBox(norm, pending = false) {
    if (!norm) return;
    const iw = this.imageEl.naturalWidth || this.imageEl.width || 1;
    const ih = this.imageEl.naturalHeight || this.imageEl.height || 1;
    const el = document.createElement("div");
    el.className = pending ? "sel-box pending" : "sel-box";
    el.style.left = `${norm.x * iw}px`;
    el.style.top = `${norm.y * ih}px`;
    el.style.width = `${norm.w * iw}px`;
    el.style.height = `${norm.h * ih}px`;
    this.overlayEl.appendChild(el);
  }

  /** Precache in IndexedDB + memoria (non blocca UI). */
  preload(src) {
    if (!src) return;
    resolveLocalImageUrl(src)
      .then((url) => {
        this._resolved.set(src, url);
        const img = new Image();
        img.decoding = "async";
        img.src = url;
      })
      .catch(() => {});
  }

  async _displayUrl(remote) {
    if (this._resolved.has(remote)) return this._resolved.get(remote);
    let url;
    try {
      url = await resolveLocalImageUrl(remote);
    } catch (err) {
      // retry path pulito
      const bare = String(remote || "").split("?")[0];
      url = await resolveLocalImageUrl(`${bare}?retry=${Date.now()}`);
    }
    this._resolved.set(remote, url);
    // Limita mappa risoluzioni tenute in memoria (i blob restano in IDB)
    while (this._resolved.size > MAX_MEM_IMAGES) {
      const first = this._resolved.keys().next().value;
      this._resolved.delete(first);
    }
    return url;
  }

  async _setImageSrc(display) {
    await new Promise((resolve, reject) => {
      const done = () => resolve();
      this.imageEl.onload = done;
      this.imageEl.onerror = () => reject(new Error("Immagine mappa non caricata"));
      if (this.imageEl.src === display && this.imageEl.complete && this.imageEl.naturalWidth) {
        done();
        return;
      }
      this.imageEl.src = display;
    });
    try {
      if (this.imageEl.decode) await this.imageEl.decode();
    } catch (_) {
      /* ignore */
    }
  }

  async loadMap(map, { keepView = false } = {}) {
    this.map = map;
    const remote = map.image;
    const token = ++this._loadToken;
    const sameImage = remote === this._lastRemote && this.imageEl.naturalWidth;

    if (!sameImage) {
      let display = await this._displayUrl(remote);
      if (token !== this._loadToken) return;
      try {
        await this._setImageSrc(display);
      } catch (_) {
        // blob revocato / cache rotta -> riscarica
        this._resolved.delete(remote);
        const bare = String(remote || "").split("?")[0];
        display = await resolveLocalImageUrl(`${bare}?fresh=${Date.now()}`);
        if (token !== this._loadToken) return;
        this._resolved.set(remote, display);
        await this._setImageSrc(display);
      }
      if (token !== this._loadToken) return;
      this._lastRemote = remote;
    }

    const w = this.imageEl.naturalWidth || map.width;
    const h = this.imageEl.naturalHeight || map.height;
    this.imageEl.width = w;
    this.imageEl.height = h;
    this.overlayEl.style.width = `${w}px`;
    this.overlayEl.style.height = `${h}px`;
    // Cambio mappa: parte sempre dall'angolo alto-sinistra. keepView solo sulla stessa foto.
    if (keepView && sameImage) {
      this.applyTransform();
    } else {
      this.fit();
      this._viewInitialized = true;
    }
    this.renderOverlay();
    this._forcePaint();
  }

  /** Forza ridisegno layer su mobile (il riquadro nero sparisce solo dopo un pan). */
  _forcePaint() {
    const w = this.world;
    if (!w) return;
    // micro-nudge + reflow
    const tx = this.tx;
    const ty = this.ty;
    const s = this.scale;
    w.style.transform = `translate3d(${tx}px, ${ty + 0.01}px, 0) scale(${s})`;
    void w.offsetHeight;
    requestAnimationFrame(() => {
      this.applyTransform();
    });
  }

  /**
   * Posizione iniziale uguale per tutte le mappe:
   * - pagina intera visibile (contain)
   * - attaccata a sinistra (barra menu)
   * - centrata in verticale
   * Pan/zoom dopo restano liberi.
   */
  fit() {
    if (!this.imageEl.naturalWidth && !this.imageEl.width) return;
    const vw = this.viewport.clientWidth;
    const vh = this.viewport.clientHeight;
    const iw = this.imageEl.width || this.imageEl.naturalWidth;
    const ih = this.imageEl.height || this.imageEl.naturalHeight;
    if (!iw || !ih || !vw || !vh) return;
    const padL = 2; // attaccata alla colonna sinistra
    const padR = 6;
    const padY = 8;
    // Stessa regola per tutte: entra tutta in viewport, zoom leggermente più piccolo
    const fitScale = Math.min((vw - padL - padR) / iw, (vh - padY * 2) / ih);
    this.scale = Math.min(fitScale * 0.98, 4);
    this.tx = padL;
    this.ty = (vh - ih * this.scale) / 2;
    this.applyTransform();
  }

  applyTransform() {
    this.world.style.transform = `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.scale})`;
    this._syncLabelScreenScale();
  }

  /** Sigla digitale: stessa grandezza a schermo a ogni livello di zoom. */
  _syncLabelScreenScale() {
    const s = Math.max(Number(this.scale) || 1, 0.05);
    this.overlayEl?.style?.setProperty("--ti-scale", String(s));
  }

  /** Zoom ancorato al punto (cx,cy) in coordinate viewport: quel pixel resta fermo. */
  zoomAt(cx, cy, factor) {
    const before = this.scale;
    const next = Math.min(12, Math.max(0.15, before * factor));
    if (next === before) return;
    const wx = (cx - this.tx) / before;
    const wy = (cy - this.ty) / before;
    this.scale = next;
    this.tx = cx - wx * next;
    this.ty = cy - wy * next;
    this.applyTransform();
  }

  _viewportPoint(clientX, clientY) {
    const rect = this._viewportRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  _beginPinch(pts) {
    if (!pts || pts.length < 2) return false;
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    // Soglia: evita pinch “accidental” con dita quasi sovrapposte
    if (dist < 24) return false;
    this._viewportRect(true);
    const mid = this._viewportPoint(
      (pts[0].x + pts[1].x) / 2,
      (pts[0].y + pts[1].y) / 2
    );
    this._pinch = {
      startDist: dist,
      startScale: this.scale,
      wx: (mid.x - this.tx) / this.scale,
      wy: (mid.y - this.ty) / this.scale,
    };
    this._mode = "pinch";
    this._panStart = null;
    this._addDrag = null;
    this.viewport.classList.remove("panning");
    this._setGesturing(true);
    this._moved = true;
    return true;
  }

  _applyPinch(pts) {
    if (this._mode !== "pinch" || !this._pinch || !pts || pts.length < 2) return;
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (dist < 8) return;
    const mid = this._viewportPoint(
      (pts[0].x + pts[1].x) / 2,
      (pts[0].y + pts[1].y) / 2
    );
    // Rapporto lineare: lo zoom segue esattamente le dita (niente curve)
    const next = Math.min(
      12,
      Math.max(0.15, this._pinch.startScale * (dist / this._pinch.startDist))
    );
    this.scale = next;
    this.tx = mid.x - this._pinch.wx * next;
    this.ty = mid.y - this._pinch.wy * next;
    this._scheduleTransform();
    this._moved = true;
  }

  _beginPan(clientX, clientY) {
    this._mode = "pan";
    this._pinch = null;
    this._viewportRect(true);
    this._panStart = {
      x: clientX,
      y: clientY,
      tx: this.tx,
      ty: this.ty,
    };
    this.viewport.classList.add("panning");
    this._setGesturing(true);
  }

  _applyPan(clientX, clientY) {
    if (this._mode !== "pan" || !this._panStart) return;
    const dx = clientX - this._panStart.x;
    const dy = clientY - this._panStart.y;
    // Slop: micro-tremolio non annulla il tap
    if (!this._moved && Math.abs(dx) + Math.abs(dy) <= 10) return;
    this._moved = true;
    // 1:1 col dito — niente scale nel pan
    this.tx = this._panStart.tx + dx;
    this.ty = this._panStart.ty + dy;
    this._scheduleTransform();
  }

  highlight(tagId) {
    this.highlightId = tagId || null;
    this.renderOverlay();
  }

  renderOverlay() {
    const overlay = this.overlayEl;
    overlay.innerHTML = "";

    if (this._addDrag) {
      this._paintSelectionBox(this._normFromDrag(this._addDrag), false);
    } else if (this._addRectNorm) {
      this._paintSelectionBox(this._addRectNorm, true);
    }

    if (!this.map || !this.highlightId) return;
    const want = String(this.highlightId);
    const tag = (this.map.tags || []).find(
      (t) => String(t.id) === want || String(t.id).toUpperCase() === want.toUpperCase()
    );
    if (!tag) return;
    const iw =
      this.imageEl.naturalWidth ||
      this.imageEl.width ||
      this.map.width ||
      1;
    const ih =
      this.imageEl.naturalHeight ||
      this.imageEl.height ||
      this.map.height ||
      1;
    // riquadro sempre visibile (anche se il tag era finito troppo piccolo dopo un crop)
    const minPx = 28;
    let left = (Number(tag.x) || 0) * iw;
    let top = (Number(tag.y) || 0) * ih;
    let width = Math.max((Number(tag.w) || 0.04) * iw, minPx);
    let height = Math.max((Number(tag.h) || 0.04) * ih, minPx);
    if (left + width > iw) left = Math.max(0, iw - width);
    if (top + height > ih) top = Math.max(0, ih - height);
    const el = document.createElement("div");
    el.className = "tag-box hit";
    if (this.annotate) el.classList.add("edit");
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    el.dataset.tagId = tag.id;
    const lab = document.createElement("div");
    lab.className = "label";
    // In alto sul disegno la label sopra uscirebbe dal viewport: mettila sotto
    if (top < 36) lab.classList.add("label-below");
    const siglaText = String(tag.label || tag.id || "").trim();
    lab.textContent = siglaText;
    lab.title = "Clicca per copiare la sigla";
    lab.setAttribute("role", "button");
    lab.tabIndex = 0;
    // Click sulla sigla digitale → copia negli appunti (niente dialoghi)
    const copySigla = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!siglaText) return;
      let ok = false;
      try {
        await navigator.clipboard.writeText(siglaText);
        ok = true;
      } catch {
        try {
          const ta = document.createElement("textarea");
          ta.value = siglaText;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.left = "-9999px";
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand("copy");
          ta.remove();
        } catch {
          ok = false;
        }
      }
      if (ok) {
        lab.classList.add("copied");
        clearTimeout(lab._copyFlash);
        lab._copyFlash = setTimeout(() => lab.classList.remove("copied"), 450);
      }
    };
    lab.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    lab.addEventListener("pointerup", copySigla);
    lab.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    el.appendChild(lab);
    this._syncLabelScreenScale();
    if (this.annotate) {
      el.addEventListener("pointerdown", (e) => {
        if (e.target?.closest?.(".label")) return;
        e.stopPropagation();
        el.setPointerCapture(e.pointerId);
        this._dragTag = {
          id: tag.id,
          startX: e.clientX,
          startY: e.clientY,
          ox: tag.x,
          oy: tag.y,
        };
      });
    }
    overlay.appendChild(el);
  }

  /* ===================== Touch (iPhone / Android) ===================== */

  _onTouchStart(e) {
    if (this._dragTag) return;
    if (this._isUiChromeTouch(e.target)) return;

    this._syncTouches(e.touches);
    const n = this._pointers.size;
    this._viewportRect(true);

    if (n >= 1) e.preventDefault();

    // Ancora in coda dopo un pinch: niente pan finché non alzi tutte le dita
    if (this._waitLiftAll) {
      if (n === 0) this._waitLiftAll = false;
      return;
    }

    if (n >= 2) {
      const hadSel = this._mode === "draw" || !!this._addDrag;
      this._mode = "none";
      this._panStart = null;
      this.viewport.classList.remove("panning");
      const pts = this._touchPoints();
      if (this._beginPinch(pts) && hadSel) this.renderOverlay();
      return;
    }

    if (n === 1) {
      const p = this._touchPoints()[0];
      this._moved = false;
      if (this.addMode) {
        this._mode = "draw";
        const ip = this._clientToImagePx(p.x, p.y);
        this._addDrag = { x0: ip.x, y0: ip.y, x1: ip.x, y1: ip.y };
        this._addRectNorm = null;
        this.renderOverlay();
      } else {
        this._beginPan(p.x, p.y);
      }
    }
  }

  _onTouchMove(e) {
    if (this._dragTag) return;
    if (this._isUiChromeTouch(e.target) && this._mode === "none") return;

    this._syncTouches(e.touches);
    const n = this._pointers.size;
    if (n >= 1) e.preventDefault();

    if (this._waitLiftAll) return;

    const pts = this._touchPoints();

    // Secondo dito a metà pan → passa a pinch
    if (n >= 2) {
      if (this._mode !== "pinch") {
        const hadSel = this._mode === "draw" || !!this._addDrag;
        this._panStart = null;
        this.viewport.classList.remove("panning");
        if (this._beginPinch(pts) && hadSel) this.renderOverlay();
      } else {
        this._applyPinch(pts);
      }
      return;
    }

    if (n === 1 && this._mode === "pinch") {
      // Un dito rimasto dopo pinch: NON convertire in pan (confonde su iOS)
      this._pinch = null;
      this._mode = "none";
      this._waitLiftAll = true;
      this.viewport.classList.remove("panning");
      this.applyTransform();
      return;
    }

    if (n === 1 && this._mode === "draw" && this._addDrag) {
      const p = pts[0];
      const ip = this._clientToImagePx(p.x, p.y);
      this._addDrag.x1 = ip.x;
      this._addDrag.y1 = ip.y;
      if (
        Math.abs(this._addDrag.x1 - this._addDrag.x0) +
          Math.abs(this._addDrag.y1 - this._addDrag.y0) >
        6
      ) {
        this._moved = true;
      }
      this.renderOverlay();
      return;
    }

    if (n === 1 && this._mode === "pan") {
      this._applyPan(pts[0].x, pts[0].y);
    }
  }

  _onTouchEnd(e) {
    if (this._dragTag) {
      // Annota drag usa pointer sul box: non interferire
      this._syncTouches(e.touches);
      return;
    }

    const wasMode = this._mode;
    const moved = this._moved;
    const finishingAdd =
      wasMode === "draw" && this._addDrag && e.touches.length === 0;
    const endX = e.changedTouches?.[0]?.clientX ?? 0;
    const endY = e.changedTouches?.[0]?.clientY ?? 0;

    this._syncTouches(e.touches);
    const n = this._pointers.size;
    if (e.cancelable) e.preventDefault();

    if (finishingAdd && this._addDrag) {
      const norm = this._normFromDrag(this._addDrag);
      const iw = this.imageEl.naturalWidth || this.imageEl.width || 1;
      const ih = this.imageEl.naturalHeight || this.imageEl.height || 1;
      const pxW = norm.w * iw;
      const pxH = norm.h * ih;
      this._addDrag = null;
      if (pxW >= 12 && pxH >= 12) {
        this._addRectNorm = norm;
        this.renderOverlay();
        if (this.onAddRect) this.onAddRect(norm);
      } else {
        this.renderOverlay();
      }
    }

    if (n >= 2) {
      // Ancora 2+ dita: riparti pinch sull’insieme attuale
      this._beginPinch(this._touchPoints());
      return;
    }

    if (n === 1) {
      if (wasMode === "pinch" || this._waitLiftAll) {
        this._pinch = null;
        this._mode = "none";
        this._panStart = null;
        this._waitLiftAll = true;
        this.viewport.classList.remove("panning");
        this.applyTransform();
        return;
      }
      // Un dito solo ancora giù in pan: continua (posizione aggiornata da sync)
      if (this._mode === "pan") {
        const p = this._touchPoints()[0];
        this._panStart = {
          x: p.x,
          y: p.y,
          tx: this.tx,
          ty: this.ty,
        };
      }
      return;
    }

    // n === 0: gesture finita
    if (
      !this.addMode &&
      !moved &&
      wasMode !== "pinch" &&
      !this._waitLiftAll &&
      this.onTagDoubleSelect
    ) {
      if (this.findTagAtClient(endX, endY)) {
        this._emitTagDoubleSelect(endX, endY);
      }
    }

    this._waitLiftAll = false;
    this._moved = false;
    this._pointers.clear();
    this._endGestureClean();
  }

  /* ===================== Mouse / pen ===================== */

  _onMouseDown(e) {
    if (this._dragTag) return;
    this._pointers.clear();
    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this._viewportRect(true);
    this._waitLiftAll = false;
    this._moved = false;
    try {
      this.viewport.setPointerCapture(e.pointerId);
    } catch (_) {
      /* ignore */
    }
    if (this.addMode) {
      this._mode = "draw";
      const p = this._clientToImagePx(e.clientX, e.clientY);
      this._addDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      this._addRectNorm = null;
      this.renderOverlay();
    } else {
      this._beginPan(e.clientX, e.clientY);
    }
  }

  _onMouseMove(e) {
    if (this._dragTag && this.map) {
      const dx =
        (e.clientX - this._dragTag.startX) / this.scale / this.imageEl.width;
      const dy =
        (e.clientY - this._dragTag.startY) / this.scale / this.imageEl.height;
      const tag = this.map.tags.find((t) => t.id === this._dragTag.id);
      if (tag) {
        tag.x = Math.min(1 - tag.w, Math.max(0, this._dragTag.ox + dx));
        tag.y = Math.min(1 - tag.h, Math.max(0, this._dragTag.oy + dy));
        this.renderOverlay();
      }
      return;
    }
    if (!this._pointers.has(e.pointerId)) return;
    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this._mode === "draw" && this._addDrag) {
      const p = this._clientToImagePx(e.clientX, e.clientY);
      this._addDrag.x1 = p.x;
      this._addDrag.y1 = p.y;
      if (
        Math.abs(this._addDrag.x1 - this._addDrag.x0) +
          Math.abs(this._addDrag.y1 - this._addDrag.y0) >
        6
      ) {
        this._moved = true;
      }
      this.renderOverlay();
      return;
    }
    if (this._mode === "pan") this._applyPan(e.clientX, e.clientY);
  }

  _onMouseUp(e) {
    const wasDrag = this._dragTag;
    const moved = this._moved;
    const finishingAdd = this._mode === "draw" && this._addDrag;

    if (wasDrag) {
      this._dragTag = null;
      if (this.onTagMoved) this.onTagMoved(wasDrag.id);
    }

    this._pointers.delete(e.pointerId);
    try {
      if (this.viewport.hasPointerCapture?.(e.pointerId)) {
        this.viewport.releasePointerCapture(e.pointerId);
      }
    } catch (_) {
      /* ignore */
    }

    if (finishingAdd && this._addDrag) {
      const norm = this._normFromDrag(this._addDrag);
      const iw = this.imageEl.naturalWidth || this.imageEl.width || 1;
      const ih = this.imageEl.naturalHeight || this.imageEl.height || 1;
      const pxW = norm.w * iw;
      const pxH = norm.h * ih;
      this._addDrag = null;
      if (pxW >= 12 && pxH >= 12) {
        this._addRectNorm = norm;
        this.renderOverlay();
        if (this.onAddRect) this.onAddRect(norm);
      } else {
        this.renderOverlay();
      }
    }

    if (this._pointers.size === 0) {
      if (!this.addMode && !wasDrag && !moved && this.onTagDoubleSelect) {
        if (this.findTagAtClient(e.clientX, e.clientY)) {
          this._emitTagDoubleSelect(e.clientX, e.clientY);
        }
      }
      this._moved = false;
      this._endGestureClean();
    }
  }
}
