// 리더 화면: 페이지 넘기기, 필기, 책갈피, 필기 목록
import { openPdf, pdfjs } from './pdf.js';
import { promptBox as askPw } from './ui.js';
import { db, uid, loadData, mergeData } from './db.js';
import { drawStroke, hitStroke, strokeBBox, strokeThumb } from './ink.js';
import { ICON } from './icons.js';
import { h, toast, modal, confirmBox, promptBox, popover, closePopover, fmtDate } from './ui.js';
import { sync } from './sync.js';

export const HL_COLORS = ['#FFD84D', '#8EE09A', '#7CC8FF', '#FF9EC0', '#FFB35C'];
export const PEN_COLORS = ['#1E1E1E', '#E5484D', '#2F6FED', '#2E9E5B', '#8E4EC6'];
const STAMPS = ['★', '✓', '?', '!', '♥', '◎'];
const TOOL_INFO = {
  read: { label: '읽기', icon: 'hand' },
  highlight: { label: '형광펜', icon: 'highlight' },
  underline: { label: '밑줄', icon: 'underline' },
  pen: { label: '펜', icon: 'pencil' },
  marker: { label: '마커', icon: 'marker' },
  note: { label: '메모', icon: 'note' },
  stamp: { label: '표시', icon: 'stamp' },
  eraser: { label: '지우개', icon: 'eraser' },
};
const TYPE_LABEL = { highlight: '형광펜', underline: '밑줄', ink: '손글씨', note: '메모', stamp: '표시' };
const PEN_WIDTHS = { pen: [0.0022, 0.0038, 0.006], marker: [0.012, 0.02, 0.03] };
const DRAW_TOOLS = new Set(['pen', 'marker', 'note', 'stamp', 'eraser']);

export async function openReader(root, { book, blob, settings, saveSettings, onClose }) {
  const R = new Reader(root, { book, settings, saveSettings, onClose });
  await R.init(blob);
  return R;
}

class Reader {
  constructor(root, { book, settings, saveSettings, onClose }) {
    this.root = root;
    this.book = book;
    this.s = settings;
    this.saveSettings = saveSettings;
    this.onClose = onClose;
    this.page = 1;
    this.zoom = 1;
    this.cache = new Map();
    this.sizes = new Map();
    this.undoStack = [];
    this.penSeen = !!settings.penSeen;
    this.chromeHidden = false;
    this.listFilter = 'all';
    this.panelTab = 'notes';
    this.disposers = [];
  }

  // ─── 시작 ───────────────────────────────────────────────
  async init(blob) {
    this.buildDom();
    const buf = await blob.arrayBuffer();
    const saved = await db.get('pw:' + this.book.id);
    this.pdf = await openPdf(new Uint8Array(buf), {
      password: saved || undefined,
      askPassword: async wrong => {
        const pw = await askPw(wrong ? '암호가 틀렸어요. 다시 입력해 주세요' : `‘${this.book.title}’ 암호 입력`, '', { okLabel: '열기', placeholder: 'PDF 암호' });
        return pw;
      },
    });
    if (this.pdf.usedPassword && this.pdf.usedPassword !== saved) db.set('pw:' + this.book.id, this.pdf.usedPassword);
    this.num = this.pdf.numPages;
    this.data = await loadData(this.book.id);
    const start = Math.min(Math.max(1, this.data.progress?.page || 1), this.num);
    this.slider.max = this.num;
    this.bindEvents();
    await this.show(start, 0);
    this.updateChrome();
    if (start > 1) toast(`${start}쪽부터 이어서 읽어요`);
  }

  buildDom() {
    const r = this.root;
    r.innerHTML = '';
    r.className = 'reader' + (this.s.direction === 'vertical' ? ' vertical' : '');
    const btn = (icon, title, onclick, cls = '') => h('button', { class: 'icon-btn ' + cls, title, 'aria-label': title, onclick, html: ICON[icon] });

    this.titleEl = h('div', { class: 'rd-title' }, this.book.title);
    this.pageLabel = h('button', { class: 'rd-pagelabel', title: '쪽 이동', onclick: () => this.askGoto() });
    this.bmBtn = btn('bookmark', '책갈피', () => this.toggleBookmark());
    this.penBtn = btn('pencil', '필기 도구', () => this.toggleAnnotate());
    this.top = h('header', { class: 'rd-top' },
      btn('back', '서재로', () => this.close()),
      this.titleEl,
      h('div', { class: 'grow' }),
      this.pageLabel,
      this.penBtn,
      this.bmBtn,
      btn('list', '필기·책갈피 목록', () => this.togglePanel()),
      btn('gear', '보기 설정', e => this.openSettings(e.currentTarget)),
    );

    this.stage = h('main', { class: 'rd-stage' });
    this.canvasWrap = h('div', { class: 'rd-canvas' });
    this.stage.append(this.canvasWrap);

    this.prevBtn = btn('prev', '이전 쪽', () => this.prev(), 'rd-nav');
    this.nextBtn = btn('next', '다음 쪽', () => this.next(), 'rd-nav');
    this.slider = h('input', { type: 'range', min: 1, max: 1, value: 1, class: 'rd-slider', 'aria-label': '쪽 이동' });
    this.sliderTip = h('div', { class: 'slider-tip' });
    this.bottom = h('footer', { class: 'rd-bottom' },
      this.prevBtn,
      h('div', { class: 'slider-wrap' }, this.slider, this.sliderTip),
      this.nextBtn,
      btn('zoomOut', '축소', () => this.setZoom(this.zoom / 1.25)),
      btn('zoomIn', '확대', () => this.setZoom(this.zoom * 1.25)),
    );

    this.palette = h('div', { class: 'palette', hidden: true });
    this.panel = h('aside', { class: 'rd-panel' });
    this.selMenu = h('div', { class: 'sel-menu', hidden: true });

    r.append(this.top, this.stage, this.palette, this.bottom, this.panel, this.selMenu);
    this.tool = 'read';
    this.renderPalette();
  }

  // ─── 페이지 표시 ─────────────────────────────────────────
  async baseSize(n) {
    if (this.sizes.has(n)) return this.sizes.get(n);
    const p = await this.pdf.getPage(n);
    const vp = p.getViewport({ scale: 1 });
    const s = { w: vp.width, h: vp.height };
    this.sizes.set(n, s);
    return s;
  }

  async scaleFor(n) {
    const { w, h: ph } = await this.baseSize(n);
    const pad = window.innerWidth < 600 ? 8 : 24;
    const W = this.stage.clientWidth - pad * 2;
    const H = this.stage.clientHeight - pad * 2;
    const fit = this.s.fit === 'width' ? W / w : Math.min(W / w, H / ph);
    return Math.max(0.1, fit * this.zoom);
  }

  pageEntry(n, scale) {
    const key = n + '@' + scale.toFixed(4);
    let e = this.cache.get(key);
    if (e) { this.cache.delete(key); this.cache.set(key, e); return e; }
    e = { n, scale, el: null, ready: null };
    e.ready = this.renderPage(e);
    this.cache.set(key, e);
    // 오래된 렌더 정리 (최대 6쪽 보관)
    while (this.cache.size > 6) {
      const [k, old] = this.cache.entries().next().value;
      if (old.el === this.curEl) break;
      this.cache.delete(k);
      old.el?.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; });
    }
    return e;
  }

  async renderPage(e) {
    const L = await pdfjs();
    const page = await this.pdf.getPage(e.n);
    const vp = page.getViewport({ scale: e.scale });
    const W = Math.floor(vp.width), H = Math.floor(vp.height);
    let dpr = Math.min(window.devicePixelRatio || 1, 3);
    const maxPx = 14_000_000;
    if (W * H * dpr * dpr > maxPx) dpr = Math.sqrt(maxPx / (W * H));

    const el = h('div', { class: 'page', 'data-page': e.n });
    el.style.width = W + 'px';
    el.style.height = H + 'px';
    el.style.setProperty('--scale-factor', e.scale);
    const canvas = h('canvas', { class: 'pdf-canvas' });
    canvas.width = Math.floor(W * dpr); canvas.height = Math.floor(H * dpr);
    const hl = h('div', { class: 'hl-layer' });
    const tl = h('div', { class: 'textLayer' });
    const ink = h('canvas', { class: 'ink-canvas' });
    ink.width = canvas.width; ink.height = canvas.height;
    const top = h('div', { class: 'top-layer' });
    const input = h('div', { class: 'input-layer' });
    el.append(canvas, hl, tl, ink, top, input);
    Object.assign(e, { el, W, H, dpr, canvas, hl, tl, ink, top, input });

    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
    try {
      const textLayer = new L.TextLayer({ textContentSource: page.streamTextContent(), container: tl, viewport: vp });
      await textLayer.render();
    } catch (err) { console.warn('text layer', err); }
    this.bindPageInput(e);
    this.drawAnnos(e);
    return e;
  }

  async show(n, dir = 0) {
    n = Math.max(1, Math.min(this.num, n));
    const token = (this.showToken = (this.showToken || 0) + 1);
    const scale = await this.scaleFor(n);
    const e = this.pageEntry(n, scale);
    await e.ready;
    if (token !== this.showToken) return;
    closePopover();
    this.hideSelMenu();
    const old = this.curEl;
    this.cur = e;
    this.curEl = e.el;
    this.page = n;
    if (old && old !== e.el) old.remove();
    e.el.classList.remove('enter-next', 'enter-prev');
    if (dir && this.s.animation !== 'none') {
      void e.el.offsetWidth;
      e.el.classList.add(dir > 0 ? 'enter-next' : 'enter-prev');
    }
    if (!e.el.isConnected) this.canvasWrap.append(e.el);
    this.drawAnnos(e);
    this.stage.scrollTop = dir < 0 && this.s.direction === 'vertical' ? this.stage.scrollHeight : 0;
    this.stage.scrollLeft = 0;
    this.updateChrome();
    this.saveProgress();
    // 다음/이전 쪽 미리 그려두기
    setTimeout(async () => {
      for (const m of [n + 1, n - 1]) {
        if (m >= 1 && m <= this.num) this.pageEntry(m, await this.scaleFor(m));
      }
    }, 150);
  }

  next() { if (this.page < this.num) this.show(this.page + 1, 1); }
  prev() { if (this.page > 1) this.show(this.page - 1, -1); }

  refresh() {
    for (const e of this.cache.values()) e.el?.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; });
    this.cache.clear();
    this.show(this.page, 0);
  }

  setZoom(z) {
    this.zoom = Math.max(0.5, Math.min(5, z));
    this.stage.classList.toggle('zoomed', this.zoom > 1.01);
    this.refresh();
  }

  updateChrome() {
    this.pageLabel.textContent = `${this.page} / ${this.num || '…'}`;
    this.slider.value = this.page;
    const marked = this.bookmarkFor(this.page);
    this.bmBtn.innerHTML = marked ? ICON.bookmarkFill : ICON.bookmark;
    this.bmBtn.classList.toggle('on', !!marked);
    this.penBtn.classList.toggle('on', !this.palette.hidden);
    this.prevBtn.disabled = this.page <= 1;
    this.nextBtn.disabled = this.page >= this.num;
    const v = this.s.direction === 'vertical';
    this.root.classList.toggle('vertical', v);
    this.prevBtn.innerHTML = v ? ICON.up : ICON.prev;
    this.nextBtn.innerHTML = v ? ICON.down : ICON.next;
    this.root.classList.toggle('chrome-hidden', this.chromeHidden);
    if (this.panel.classList.contains('open')) this.renderPanel();
  }

  saveProgress() {
    clearTimeout(this.progTimer);
    this.progTimer = setTimeout(() => {
      this.data.progress = { page: this.page, updatedAt: Date.now() };
      this.persist(10000);
      db.get('lastOpened').then(m => db.set('lastOpened', { ...(m || {}), [this.book.id]: Date.now() }));
    }, 700);
  }

  async persist(syncDelay = 3000) {
    const cur = await loadData(this.book.id);
    const merged = mergeData(cur, this.data);
    merged.dirty = true;
    this.data = { ...merged };
    await db.putData(merged);
    sync.soon(syncDelay);
  }

  // 동기화로 다른 기기 변경이 들어왔을 때
  async onRemoteData() {
    const remote = await loadData(this.book.id);
    const before = this.data.progress?.page;
    this.data = mergeData(this.data, remote);
    this.data.dirty = remote.dirty;
    for (const e of this.cache.values()) if (e.el) this.drawAnnos(e);
    this.updateChrome();
    const rp = remote.progress?.page;
    if (rp && rp !== this.page && rp !== before && (remote.progress.updatedAt || 0) > Date.now() - 1000 * 60 * 60 * 24 * 30) {
      toast(`다른 기기에서 ${rp}쪽까지 읽었어요`, { action: '이동', onAction: () => this.show(rp, rp > this.page ? 1 : -1) });
    }
  }

  // ─── 이벤트 ─────────────────────────────────────────────
  bindEvents() {
    const on = (t, ev, fn, opt) => { t.addEventListener(ev, fn, opt); this.disposers.push(() => t.removeEventListener(ev, fn, opt)); };

    on(window, 'keydown', e => {
      if (e.target.closest('input,textarea,[contenteditable]') || document.querySelector('.modal-back')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); this.undo(); return; }
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); this.setZoom(this.zoom * 1.25); return; }
      if ((e.metaKey || e.ctrlKey) && e.key === '-') { e.preventDefault(); this.setZoom(this.zoom / 1.25); return; }
      if ((e.metaKey || e.ctrlKey) && e.key === '0') { e.preventDefault(); this.setZoom(1); return; }
      const k = e.key;
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(k)) {
        if (this.stage.classList.contains('zoomed') && (k === 'ArrowDown' || k === ' ') && !this.atEdge(1)) return;
        e.preventDefault(); this.next();
      } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(k)) {
        if (this.stage.classList.contains('zoomed') && k === 'ArrowUp' && !this.atEdge(-1)) return;
        e.preventDefault(); this.prev();
      } else if (k === 'Home') this.show(1, -1);
      else if (k === 'End') this.show(this.num, 1);
      else if (k === 'Escape') { if (this.panel.classList.contains('open')) this.togglePanel(false); else if (!this.palette.hidden) this.toggleAnnotate(false); }
    });

    // 휠/트랙패드
    let acc = 0, lock = 0;
    on(this.stage, 'wheel', e => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.pinchZoom = (this.pinchZoom || this.zoom) * Math.exp(-e.deltaY / 200);
        this.previewZoom(this.pinchZoom / this.zoom);
        clearTimeout(this.wheelZoomT);
        this.wheelZoomT = setTimeout(() => { const z = this.pinchZoom; this.pinchZoom = null; this.setZoom(z); }, 250);
        return;
      }
      const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : (this.s.direction === 'vertical' ? 0 : e.deltaX);
      if (!d) return;
      const dir = d > 0 ? 1 : -1;
      if (!this.atEdge(dir)) { acc = 0; return; }
      e.preventDefault();
      if (Date.now() < lock) return;
      acc += d;
      if (Math.abs(acc) > 60) {
        acc = 0;
        lock = Date.now() + 450;
        dir > 0 ? this.next() : this.prev();
      }
    }, { passive: false });

    // 터치: 넘기기(스와이프), 확대(핀치), 이동(확대 상태)
    const pts = new Map();
    let g = null;
    on(this.stage, 'pointerdown', e => {
      if (e.pointerType !== 'touch') return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) g = { x: e.clientX, y: e.clientY, t: Date.now(), sl: this.stage.scrollLeft, st: this.stage.scrollTop, moved: false };
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        g = { pinch: true, d0: Math.hypot(a.x - b.x, a.y - b.y), z0: this.zoom };
      }
    });
    on(this.stage, 'pointermove', e => {
      if (e.pointerType !== 'touch' || !pts.has(e.pointerId) || !g) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (g.pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const ratio = Math.hypot(a.x - b.x, a.y - b.y) / g.d0;
        g.ratio = ratio;
        this.previewZoom(ratio);
        return;
      }
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (Math.hypot(dx, dy) > 8) g.moved = true;
      if (this.stage.classList.contains('zoomed') && !window.getSelection()?.toString()) {
        this.stage.scrollLeft = g.sl - dx;
        this.stage.scrollTop = g.st - dy;
      }
    });
    const end = e => {
      if (e.pointerType !== 'touch' || !pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (!g) return;
      if (g.pinch) {
        if (pts.size === 0) { const r = g.ratio; g = null; if (r && Math.abs(r - 1) > 0.05) this.setZoom(this.zoom * r); else this.previewZoom(1); }
        return;
      }
      const dx = e.clientX - g.x, dy = e.clientY - g.y, dt = Date.now() - g.t;
      const gg = g; g = null;
      if (e.type === 'pointercancel' || window.getSelection()?.toString()) return;
      const zoomed = this.stage.classList.contains('zoomed');
      const vertical = this.s.direction === 'vertical';
      const main = vertical ? dy : dx, cross = vertical ? dx : dy;
      if (Math.abs(main) > 45 && Math.abs(main) > Math.abs(cross) * 1.2 && dt < 900) {
        const dir = main < 0 ? 1 : -1;
        if (!zoomed || this.wasAtEdge(gg, dir)) dir > 0 ? this.next() : this.prev();
      }
    };
    on(this.stage, 'pointerup', end);
    on(this.stage, 'pointercancel', end);

    // 탭: 가장자리=넘기기, 가운데=메뉴 숨기기, 필기 누르면 메뉴
    on(this.stage, 'click', e => this.onTap(e));

    // 슬라이더
    on(this.slider, 'input', () => {
      this.sliderTip.textContent = this.slider.value + '쪽';
      this.sliderTip.style.left = ((this.slider.value - 1) / Math.max(1, this.num - 1) * 100) + '%';
      this.sliderTip.classList.add('show');
    });
    on(this.slider, 'change', () => {
      this.sliderTip.classList.remove('show');
      const n = Number(this.slider.value);
      this.show(n, n > this.page ? 1 : -1);
    });

    // 텍스트 선택 → 형광펜/밑줄 메뉴
    on(document, 'selectionchange', () => {
      clearTimeout(this.selT);
      this.selT = setTimeout(() => this.onSelection(false), 250);
    });
    on(document, 'pointerup', e => {
      if (e.pointerType === 'mouse') setTimeout(() => this.onSelection(true), 10);
    });

    on(this.root, 'scroll', () => { this.root.scrollLeft = 0; this.root.scrollTop = 0; });
    let rt;
    on(window, 'resize', () => { clearTimeout(rt); rt = setTimeout(() => this.refresh(), 200); });
    const onData = ev => { if (ev.detail?.bookId === this.book.id) this.onRemoteData(); };
    on(window, 'rn:data', onData);
  }

  atEdge(dir) {
    const s = this.stage;
    const vertical = this.s.direction === 'vertical' || s.scrollHeight > s.clientHeight + 2;
    if (vertical) {
      if (s.scrollHeight <= s.clientHeight + 2) return true;
      return dir > 0 ? s.scrollTop + s.clientHeight >= s.scrollHeight - 2 : s.scrollTop <= 1;
    }
    if (s.scrollWidth <= s.clientWidth + 2) return true;
    return dir > 0 ? s.scrollLeft + s.clientWidth >= s.scrollWidth - 2 : s.scrollLeft <= 1;
  }

  wasAtEdge(g, dir) {
    const s = this.stage;
    if (this.s.direction === 'vertical') return dir > 0 ? g.st + s.clientHeight >= s.scrollHeight - 2 : g.st <= 1;
    return dir > 0 ? g.sl + s.clientWidth >= s.scrollWidth - 2 : g.sl <= 1;
  }

  previewZoom(ratio) {
    if (this.curEl) this.curEl.style.transform = ratio === 1 ? '' : `scale(${ratio})`;
  }

  onTap(e) {
    if (!this.cur || e.target.closest('.top-layer > *, .sel-menu, button')) return;
    if (window.getSelection()?.toString()) return;
    const pr = this.curEl.getBoundingClientRect();
    const inside = e.clientX >= pr.left && e.clientX <= pr.right && e.clientY >= pr.top && e.clientY <= pr.bottom;
    if (inside) {
      const x = (e.clientX - pr.left) / pr.width, y = (e.clientY - pr.top) / pr.height;
      const hit = this.hitTest(this.page, x, y, 0.008);
      if (hit) { this.openAnnoMenu(hit, e); return; }
    }
    // 가장자리 탭으로 넘기기
    const sr = this.stage.getBoundingClientRect();
    const vertical = this.s.direction === 'vertical';
    const rel = vertical ? (e.clientY - sr.top) / sr.height : (e.clientX - sr.left) / sr.width;
    if (rel < 0.18) { this.prev(); return; }
    if (rel > 0.82) { this.next(); return; }
    if (this.palette.hidden) { this.chromeHidden = !this.chromeHidden; this.updateChrome(); }
  }

  // ─── 필기 입력 (펜·마커·메모·표시·지우개) ────────────────
  bindPageInput(e) {
    const layer = e.input;
    layer.classList.toggle('active', DRAW_TOOLS.has(this.tool));
    let stroke = null, erasing = false, lastPt = null;
    const norm = ev => {
      const r = e.el.getBoundingClientRect();
      return [(ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height, ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5];
    };
    layer.addEventListener('pointerdown', ev => {
      if (!DRAW_TOOLS.has(this.tool)) return;
      if (ev.pointerType === 'pen' && !this.penSeen) {
        this.penSeen = true;
        this.s.penSeen = true;
        if (this.s.penOnly == null) { this.s.penOnly = true; toast('펜슬이 감지돼서, 손가락으로는 페이지만 넘기도록 바꿨어요 (설정에서 변경)'); }
        this.saveSettings(this.s);
      }
      layer.consumed = false;
      if (ev.pointerType === 'touch' && this.s.penOnly && this.penSeen) return; // 손가락은 넘기기
      layer.consumed = true;
      if (this.activePointer != null && ev.pointerId !== this.activePointer) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.activePointer = ev.pointerId;
      layer.setPointerCapture(ev.pointerId);
      const p = norm(ev);
      if (this.tool === 'pen' || this.tool === 'marker') {
        stroke = { tool: this.tool, color: this.color(), width: this.width(), points: [round(p)] };
        lastPt = p;
      } else if (this.tool === 'eraser') {
        erasing = true;
        this.eraseAt(e, p[0], p[1]);
      }
    });
    layer.addEventListener('pointermove', ev => {
      if (ev.pointerId !== this.activePointer) return;
      ev.preventDefault();
      ev.stopPropagation();
      const evs = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev];
      for (const ce of (evs.length ? evs : [ev])) {
        const p = norm(ce);
        if (stroke) {
          const minD = 0.0015;
          if (Math.hypot(p[0] - lastPt[0], (p[1] - lastPt[1]) * e.H / e.W) < minD) continue;
          stroke.points.push(round(p));
          lastPt = p;
        } else if (erasing) this.eraseAt(e, p[0], p[1]);
      }
      if (stroke) this.drawLive(e, stroke);
    });
    const up = ev => {
      if (ev.pointerId !== this.activePointer) return;
      ev.stopPropagation();
      this.activePointer = null;
      if (stroke) {
        if (ev.type !== 'pointercancel' || stroke.points.length > 2) {
          this.addAnno({ type: 'ink', ...stroke, aspect: e.H / e.W });
        }
        stroke = null;
        this.drawAnnos(e);
      } else if (erasing) {
        erasing = false;
      } else if (ev.type === 'pointerup') {
        const p = norm(ev);
        if (this.tool === 'note') this.createNote(p[0], p[1]);
        if (this.tool === 'stamp') this.addAnno({ type: 'stamp', x: p[0], y: p[1], symbol: this.s.stamp || '★', color: this.color(), size: 0.035 });
      }
    };
    layer.addEventListener('pointerup', up);
    layer.addEventListener('pointercancel', up);
    layer.addEventListener('click', ev => { if (layer.consumed) ev.stopPropagation(); });
  }

  drawLive(e, stroke) {
    if (this.liveRaf) return;
    this.liveRaf = requestAnimationFrame(() => {
      this.liveRaf = null;
      this.drawInk(e, stroke);
    });
  }

  color() {
    const t = this.tool === 'eraser' || this.tool === 'read' ? 'highlight' : this.tool;
    const list = t === 'highlight' || t === 'underline' || t === 'marker' ? HL_COLORS : PEN_COLORS;
    return this.s.colors?.[t] || (t === 'underline' ? '#E5484D' : list[0]);
  }
  width() {
    const i = this.s.widths?.[this.tool] ?? 1;
    return (PEN_WIDTHS[this.tool] || PEN_WIDTHS.pen)[i];
  }

  // ─── 필기 데이터 ─────────────────────────────────────────
  annosOn(n) {
    return Object.values(this.data.annotations || {}).filter(a => !a.deleted && a.page === n);
  }

  addAnno(a) {
    const now = Date.now();
    const item = { id: uid(), page: this.page, createdAt: now, updatedAt: now, ...a };
    this.data.annotations = { ...this.data.annotations, [item.id]: item };
    this.undoStack.push({ id: item.id, before: null });
    this.afterChange(item.page);
    return item;
  }

  updateAnno(id, patch) {
    const before = this.data.annotations[id];
    if (!before) return;
    const after = { ...before, ...patch, updatedAt: Date.now() };
    this.data.annotations = { ...this.data.annotations, [id]: after };
    this.undoStack.push({ id, before });
    this.afterChange(after.page);
  }

  deleteAnno(id, { silent = false } = {}) {
    const before = this.data.annotations[id];
    if (!before || before.deleted) return;
    this.data.annotations = { ...this.data.annotations, [id]: { id, page: before.page, deleted: true, updatedAt: Date.now() } };
    this.undoStack.push({ id, before });
    this.afterChange(before.page);
    if (!silent) toast('필기를 지웠어요', { action: '되돌리기', onAction: () => this.undo() });
  }

  undo() {
    const u = this.undoStack.pop();
    if (!u) { toast('되돌릴 작업이 없어요'); return; }
    const now = Date.now();
    const cur = this.data.annotations[u.id];
    const restored = u.before ? { ...u.before, updatedAt: now } : { id: u.id, page: cur?.page, deleted: true, updatedAt: now };
    this.data.annotations = { ...this.data.annotations, [u.id]: restored };
    this.afterChange(restored.page);
  }

  afterChange(page) {
    for (const e of this.cache.values()) if (e.el && e.n === page) this.drawAnnos(e);
    if (this.panel.classList.contains('open')) this.renderPanel();
    this.persist();
  }

  eraseAt(e, x, y) {
    const r = 0.012;
    const hit = this.hitTest(e.n, x, y, r, true);
    if (hit) this.deleteAnno(hit.id, { silent: true });
  }

  hitTest(n, x, y, r, includeInk = true) {
    const list = this.annosOn(n).sort((a, b) => b.updatedAt - a.updatedAt);
    const size = this.sizes.get(n) || { w: 1, h: 1.414 };
    const aspect = size.h / size.w;
    for (const a of list) {
      if (a.type === 'ink' && includeInk && hitStroke(a, x, y, r, aspect)) return a;
      if ((a.type === 'highlight' || a.type === 'underline') && a.rects?.some(q => x >= q.x - r && x <= q.x + q.w + r && y >= q.y - r && y <= q.y + q.h + r)) return a;
      if ((a.type === 'note' || a.type === 'stamp') && Math.hypot(x - a.x, (y - a.y) * aspect) < 0.03) return a;
    }
    return null;
  }

  // ─── 필기 그리기 ─────────────────────────────────────────
  drawInk(e, extra) {
    const ctx = e.ink.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, e.ink.width, e.ink.height);
    ctx.setTransform(e.dpr, 0, 0, e.dpr, 0, 0);
    for (const a of this.annosOn(e.n)) if (a.type === 'ink') drawStroke(ctx, a, e.W, e.H);
    if (extra) drawStroke(ctx, extra, e.W, e.H);
  }

  drawAnnos(e) {
    if (!e.el) return;
    e.input.classList.toggle('active', DRAW_TOOLS.has(this.tool));
    e.input.dataset.tool = this.tool;
    this.drawInk(e);
    e.hl.innerHTML = '';
    e.top.innerHTML = '';
    const list = this.annosOn(e.n);
    for (const a of list) {
      if (a.type === 'highlight' || a.type === 'underline') {
        for (const q of a.rects || []) {
          const d = h('div', { class: a.type === 'highlight' ? 'hl' : 'ul', 'data-id': a.id });
          if (a.type === 'highlight') {
            Object.assign(d.style, { left: q.x * 100 + '%', top: q.y * 100 + '%', width: q.w * 100 + '%', height: q.h * 100 + '%', background: a.color });
          } else {
            const th = Math.max(1.5, e.W * 0.0022);
            Object.assign(d.style, { left: q.x * 100 + '%', top: `calc(${(q.y + q.h) * 100}% - ${th * 0.6}px)`, width: q.w * 100 + '%', height: th + 'px', background: a.color });
          }
          e.hl.append(d);
        }
        if (a.note) {
          const last = a.rects?.[a.rects.length - 1];
          if (last) {
            const dot = h('button', { class: 'note-dot', title: a.note, style: { left: (last.x + last.w) * 100 + '%', top: last.y * 100 + '%', background: a.color }, onclick: ev => { ev.stopPropagation(); this.openAnnoMenu(a, ev); } });
            e.top.append(dot);
          }
        }
      } else if (a.type === 'note') {
        const pin = h('button', { class: 'note-pin', title: a.text || '메모', style: { left: a.x * 100 + '%', top: a.y * 100 + '%', color: a.color || '#F5A524' }, html: NOTE_SVG, onclick: ev => { ev.stopPropagation(); this.editNote(a); } });
        e.top.append(pin);
      } else if (a.type === 'stamp') {
        const st = h('button', { class: 'stamp', style: { left: a.x * 100 + '%', top: a.y * 100 + '%', color: a.color, fontSize: (a.size || 0.035) * e.W + 'px' }, onclick: ev => { ev.stopPropagation(); if (this.tool === 'eraser') this.deleteAnno(a.id, { silent: true }); else this.openAnnoMenu(a, ev); } }, a.symbol);
        e.top.append(st);
      }
    }
    if (this.bookmarkFor(e.n)) {
      e.top.append(h('button', { class: 'ribbon', title: '책갈피 해제', html: ICON.bookmarkFill, onclick: ev => { ev.stopPropagation(); this.toggleBookmark(e.n); } }));
    }
    if (e.flash) {
      const f = e.flash; e.flash = null;
      const box = h('div', { class: 'flash', style: { left: f.x * 100 + '%', top: f.y * 100 + '%', width: f.w * 100 + '%', height: f.h * 100 + '%' } });
      e.top.append(box);
      setTimeout(() => box.remove(), 1600);
    }
  }

  // ─── 텍스트 선택 → 형광펜/밑줄 ───────────────────────────
  selectionInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = (node.nodeType === 1 ? node : node.parentElement)?.closest('.page');
    if (!el || el !== this.curEl) return null;
    const pageEl = this.curEl;
    const pr = pageEl.getBoundingClientRect();
    let rects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1);
    if (!rects.length) return null;
    const hs = rects.map(r => r.height).sort((a, b) => a - b);
    const med = hs[Math.floor(hs.length / 2)];
    rects = rects.filter(r => r.height < med * 2.2 && r.right > pr.left && r.left < pr.right && r.bottom > pr.top && r.top < pr.bottom);
    const norm = rects.map(r => ({
      x: (Math.max(r.left, pr.left) - pr.left) / pr.width,
      y: (r.top - pr.top) / pr.height,
      w: (Math.min(r.right, pr.right) - Math.max(r.left, pr.left)) / pr.width,
      h: r.height / pr.height,
    }));
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || !norm.length) return null;
    return { rects: mergeRects(norm), text, bounds: range.getBoundingClientRect() };
  }

  onSelection(fromMouseUp) {
    const info = this.selectionInfo();
    if (!info) { if (!fromMouseUp) this.hideSelMenu(); return; }
    if (fromMouseUp && (this.tool === 'highlight' || this.tool === 'underline')) {
      this.applySelection(this.tool, this.color(), info);
      return;
    }
    this.showSelMenu(info);
  }

  applySelection(type, color, info = this.selectionInfo(), withNote = false) {
    if (!info) return;
    const a = this.addAnno({ type, color, rects: info.rects, text: info.text });
    window.getSelection()?.removeAllRanges();
    this.hideSelMenu();
    if (withNote) this.editHighlightNote(a);
  }

  showSelMenu(info) {
    const m = this.selMenu;
    m.innerHTML = '';
    for (const c of HL_COLORS.slice(0, 4)) {
      m.append(h('button', { class: 'dot', style: { background: c }, title: '형광펜', onpointerdown: ev => ev.preventDefault(), onclick: () => { this.s.colors = { ...this.s.colors, highlight: c }; this.saveSettings(this.s); this.applySelection('highlight', c); } }));
    }
    m.append(h('span', { class: 'sep' }));
    m.append(h('button', { class: 'txt', onpointerdown: ev => ev.preventDefault(), onclick: () => this.applySelection('underline', this.s.colors?.underline || '#E5484D') }, h('span', { html: ICON.underline }), '밑줄'));
    m.append(h('button', { class: 'txt', onpointerdown: ev => ev.preventDefault(), onclick: () => this.applySelection('highlight', this.s.colors?.highlight || HL_COLORS[0], undefined, true) }, h('span', { html: ICON.note }), '메모'));
    m.append(h('button', { class: 'txt', onpointerdown: ev => ev.preventDefault(), onclick: async () => { try { await navigator.clipboard.writeText(info.text); toast('복사했어요'); } catch {} this.hideSelMenu(); } }, h('span', { html: ICON.copy }), '복사'));
    m.hidden = false;
    const b = info.bounds;
    const mw = m.offsetWidth, mh = m.offsetHeight;
    // 터치 기기는 시스템 메뉴가 위에 뜨므로 아래쪽에 표시
    const below = matchMedia('(pointer: coarse)').matches;
    let y = below ? b.bottom + 14 : b.top - mh - 10;
    if (y < 60) y = b.bottom + 14;
    if (y + mh > innerHeight - 10) y = b.top - mh - 10;
    m.style.left = Math.max(8, Math.min(innerWidth - mw - 8, b.left + b.width / 2 - mw / 2)) + 'px';
    m.style.top = y + 'px';
  }
  hideSelMenu() { this.selMenu.hidden = true; }

  // ─── 필기 메뉴 / 메모 ────────────────────────────────────
  openAnnoMenu(a, ev) {
    const content = h('div', { class: 'anno-menu' });
    if (a.type === 'highlight' || a.type === 'underline' || a.type === 'stamp' || a.type === 'ink') {
      const colors = a.type === 'highlight' ? HL_COLORS : PEN_COLORS;
      const row = h('div', { class: 'row' });
      for (const c of colors) row.append(h('button', { class: 'dot' + (c === a.color ? ' sel' : ''), style: { background: c }, onclick: () => { closePopover(); this.updateAnno(a.id, { color: c }); } }));
      content.append(row);
    }
    if (a.type === 'highlight' || a.type === 'underline') {
      content.append(h('button', { class: 'item', onclick: () => { closePopover(); this.editHighlightNote(a); } }, h('span', { html: ICON.note }), a.note ? '메모 보기·수정' : '메모 달기'));
      content.append(h('button', { class: 'item', onclick: () => { closePopover(); this.updateAnno(a.id, { type: a.type === 'highlight' ? 'underline' : 'highlight', color: a.type === 'highlight' ? '#E5484D' : HL_COLORS[0] }); } }, h('span', { html: a.type === 'highlight' ? ICON.underline : ICON.highlight }), a.type === 'highlight' ? '밑줄로 바꾸기' : '형광펜으로 바꾸기'));
      content.append(h('button', { class: 'item', onclick: async () => { closePopover(); try { await navigator.clipboard.writeText(a.text || ''); toast('복사했어요'); } catch {} } }, h('span', { html: ICON.copy }), '글자 복사'));
    }
    content.append(h('button', { class: 'item danger', onclick: () => { closePopover(); this.deleteAnno(a.id); } }, h('span', { html: ICON.trash }), '지우기'));
    const anchor = { left: ev.clientX, top: ev.clientY, right: ev.clientX, bottom: ev.clientY, width: 0, height: 0 };
    popover(content, anchor, { place: 'above' });
  }

  async editHighlightNote(a) {
    const cur = this.data.annotations[a.id] || a;
    const res = await promptBox('메모', cur.note || '', { multiline: true, placeholder: cur.text ? `“${cur.text.slice(0, 60)}”에 대한 메모` : '메모를 적어 주세요', extra: cur.note ? { label: '메모 삭제', value: '\u0000del', kind: 'danger-text' } : null });
    if (res == null) return;
    this.updateAnno(a.id, { note: res === '\u0000del' ? '' : res.trim() });
  }

  async createNote(x, y) {
    const text = await promptBox('메모 추가', '', { multiline: true, placeholder: '이 위치에 남길 메모' });
    if (text == null || !text.trim()) return;
    this.addAnno({ type: 'note', x, y, text: text.trim(), color: this.s.colors?.note || '#F5A524' });
  }

  async editNote(a) {
    if (this.tool === 'eraser') { this.deleteAnno(a.id); return; }
    const res = await promptBox('메모', a.text || '', { multiline: true, extra: { label: '삭제', value: '\u0000del', kind: 'danger-text' } });
    if (res == null) return;
    if (res === '\u0000del') this.deleteAnno(a.id);
    else this.updateAnno(a.id, { text: res.trim() });
  }

  // ─── 책갈피 ─────────────────────────────────────────────
  bookmarkFor(n) {
    const b = this.data.bookmarks?.['p' + n];
    return b && !b.deleted ? b : null;
  }

  async toggleBookmark(n = this.page) {
    const id = 'p' + n;
    const cur = this.bookmarkFor(n);
    const now = Date.now();
    if (cur) {
      this.data.bookmarks = { ...this.data.bookmarks, [id]: { id, page: n, deleted: true, updatedAt: now } };
      toast(`${n}쪽 책갈피를 뺐어요`);
    } else {
      let label = '';
      try {
        const tc = await (await this.pdf.getPage(n)).getTextContent();
        label = tc.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      } catch {}
      this.data.bookmarks = { ...this.data.bookmarks, [id]: { id, page: n, label, createdAt: now, updatedAt: now } };
      toast(`${n}쪽에 책갈피를 꽂았어요`);
    }
    for (const e of this.cache.values()) if (e.el && e.n === n) this.drawAnnos(e);
    this.updateChrome();
    this.persist();
  }

  // ─── 도구 팔레트 ─────────────────────────────────────────
  toggleAnnotate(force) {
    const show = force ?? this.palette.hidden;
    this.palette.hidden = !show;
    if (!show) this.setTool('read');
    else { this.chromeHidden = false; if (this.tool === 'read') this.setTool(this.s.lastTool || 'pen'); }
    this.updateChrome();
  }

  setTool(t) {
    this.tool = t;
    if (t !== 'read') { this.s.lastTool = t; this.saveSettings(this.s); }
    this.root.dataset.tool = t;
    for (const e of this.cache.values()) if (e.el) { e.input.classList.toggle('active', DRAW_TOOLS.has(t)); e.input.dataset.tool = t; }
    this.renderPalette();
  }

  renderPalette() {
    const p = this.palette;
    p.innerHTML = '';
    const tools = h('div', { class: 'tools' });
    for (const [t, info] of Object.entries(TOOL_INFO)) {
      tools.append(h('button', { class: 'tool' + (this.tool === t ? ' on' : ''), title: info.label, onclick: () => this.setTool(t) }, h('span', { html: ICON[info.icon] }), h('small', {}, info.label)));
    }
    p.append(tools);
    const opts = h('div', { class: 'opts' });
    const t = this.tool;
    if (['highlight', 'underline', 'pen', 'marker', 'stamp', 'note'].includes(t)) {
      const list = t === 'highlight' || t === 'marker' ? HL_COLORS : t === 'note' ? ['#F5A524', '#E5484D', '#2F6FED', '#2E9E5B', '#8E4EC6'] : PEN_COLORS;
      const cur = this.color();
      for (const c of list) {
        opts.append(h('button', { class: 'dot' + (c === cur ? ' sel' : ''), style: { background: c }, title: '색', onclick: () => { this.s.colors = { ...this.s.colors, [t]: c }; this.saveSettings(this.s); this.renderPalette(); } }));
      }
    }
    if (t === 'pen' || t === 'marker') {
      opts.append(h('span', { class: 'sep' }));
      const cur = this.s.widths?.[t] ?? 1;
      [0, 1, 2].forEach(i => opts.append(h('button', { class: 'width' + (i === cur ? ' sel' : ''), title: '굵기', onclick: () => { this.s.widths = { ...this.s.widths, [t]: i }; this.saveSettings(this.s); this.renderPalette(); } }, h('i', { style: { width: 4 + i * 4 + 'px', height: 4 + i * 4 + 'px' } }))));
    }
    if (t === 'stamp') {
      opts.append(h('span', { class: 'sep' }));
      for (const s of STAMPS) opts.append(h('button', { class: 'stamp-opt' + ((this.s.stamp || '★') === s ? ' sel' : ''), onclick: () => { this.s.stamp = s; this.saveSettings(this.s); this.renderPalette(); } }, s));
    }
    const hint = {
      read: '글자를 길게 누르거나 드래그해서 선택하면 형광펜·밑줄 메뉴가 떠요',
      highlight: '칠할 글자를 드래그해서 선택하세요',
      underline: '밑줄 그을 글자를 드래그해서 선택하세요',
      note: '메모를 붙일 곳을 누르세요',
      eraser: '지울 필기를 문지르거나 누르세요',
    }[t];
    if (hint) opts.append(h('span', { class: 'hint' }, hint));
    opts.append(h('div', { class: 'grow' }));
    opts.append(h('button', { class: 'icon-btn', title: '되돌리기', html: ICON.undo, onclick: () => this.undo() }));
    opts.append(h('button', { class: 'icon-btn', title: '필기 닫기', html: ICON.close, onclick: () => this.toggleAnnotate(false) }));
    p.append(opts);
  }

  // ─── 목록 패널 (필기 / 책갈피 / 목차) ─────────────────────
  togglePanel(force) {
    const open = force ?? !this.panel.classList.contains('open');
    this.panel.classList.toggle('open', open);
    this.root.classList.toggle('panel-open', open);
    if (window.innerWidth >= 1100) this.refresh();
    if (open) this.renderPanel();
  }

  async renderPanel() {
    const p = this.panel;
    const scrollTop = p.querySelector('.panel-body')?.scrollTop || 0;
    p.innerHTML = '';
    const annos = Object.values(this.data.annotations || {}).filter(a => !a.deleted);
    const bms = Object.values(this.data.bookmarks || {}).filter(b => !b.deleted).sort((a, b) => a.page - b.page);
    const tab = (id, label, count) => h('button', { class: 'tab' + (this.panelTab === id ? ' on' : ''), onclick: () => { this.panelTab = id; this.renderPanel(); } }, label, count != null ? h('span', { class: 'count' }, count) : null);
    p.append(h('div', { class: 'panel-head' },
      tab('notes', '필기', annos.length), tab('bookmarks', '책갈피', bms.length), tab('toc', '목차'),
      h('div', { class: 'grow' }),
      h('button', { class: 'icon-btn', title: '닫기', html: ICON.close, onclick: () => this.togglePanel(false) })));
    const body = h('div', { class: 'panel-body' });
    p.append(body);

    if (this.panelTab === 'notes') {
      const filters = [['all', '전체'], ['text', '형광펜·밑줄'], ['ink', '손글씨'], ['note', '메모'], ['stamp', '표시']];
      const fr = h('div', { class: 'chips' });
      for (const [k, l] of filters) fr.append(h('button', { class: 'chip' + (this.listFilter === k ? ' on' : ''), onclick: () => { this.listFilter = k; this.renderPanel(); } }, l));
      body.append(fr);
      const match = a => this.listFilter === 'all' || (this.listFilter === 'text' ? (a.type === 'highlight' || a.type === 'underline') : this.listFilter === 'note' ? (a.type === 'note' || !!a.note) : a.type === this.listFilter);
      const list = annos.filter(match);
      if (!list.length) {
        body.append(h('div', { class: 'empty' }, annos.length ? '이 종류의 필기가 없어요' : '아직 필기가 없어요. 위쪽 연필 버튼으로 필기를 시작해 보세요.'));
      } else {
        // 쪽별로 묶고, 같은 쪽의 손글씨는 하나로 모아 보여주기
        const byPage = new Map();
        for (const a of list) { if (!byPage.has(a.page)) byPage.set(a.page, []); byPage.get(a.page).push(a); }
        for (const pg of [...byPage.keys()].sort((a, b) => a - b)) {
          body.append(h('div', { class: 'pg-head' }, `${pg}쪽`, this.bookmarkFor(pg) ? h('span', { class: 'bm-mark', html: ICON.bookmarkFill }) : null));
          const yOf = a => a.rects?.[0]?.y ?? a.y ?? (a.points ? strokeBBox(a).y : 0);
          const items = byPage.get(pg).sort((a, b) => yOf(a) - yOf(b));
          const inks = items.filter(a => a.type === 'ink');
          const others = items.filter(a => a.type !== 'ink');
          for (const a of others) body.append(this.listItem(a));
          if (inks.length) body.append(this.inkItem(pg, inks));
        }
      }
      body.append(h('div', { class: 'panel-foot' }, h('button', { class: 'btn small', onclick: () => this.exportNotes() }, '필기 내용 텍스트로 복사')));
    } else if (this.panelTab === 'bookmarks') {
      body.append(h('div', { class: 'panel-actions' }, h('button', { class: 'btn small primary', onclick: () => this.toggleBookmark() }, this.bookmarkFor(this.page) ? `${this.page}쪽 책갈피 빼기` : `${this.page}쪽에 책갈피 꽂기`)));
      if (!bms.length) body.append(h('div', { class: 'empty' }, '책갈피가 없어요. 읽던 곳에서 위쪽 책갈피 버튼을 누르면 여기 모여요.'));
      for (const b of bms) {
        const row = h('div', { class: 'li bm' + (b.page === this.page ? ' cur' : '') },
          h('span', { class: 'li-icon bm-ic', html: ICON.bookmarkFill }),
          h('div', { class: 'li-main', onclick: () => this.jump(b.page) },
            h('div', { class: 'li-title' }, `${b.page}쪽`, b.page === this.page ? h('span', { class: 'cur-tag' }, '지금') : null),
            h('div', { class: 'li-text' }, b.label || '(내용 없음)'),
            h('div', { class: 'li-meta' }, fmtDate(b.createdAt))),
          h('button', { class: 'icon-btn small', title: '이름 바꾸기', html: ICON.edit, onclick: async () => {
            const v = await promptBox('책갈피 이름', b.label || '');
            if (v == null) return;
            this.data.bookmarks = { ...this.data.bookmarks, [b.id]: { ...b, label: v.trim(), updatedAt: Date.now() } };
            this.persist(); this.renderPanel();
          } }),
          h('button', { class: 'icon-btn small', title: '삭제', html: ICON.trash, onclick: () => this.toggleBookmark(b.page) }));
        body.append(row);
      }
      const pct = Math.round(this.page / this.num * 100);
      body.append(h('div', { class: 'progress-box' }, h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } })), `지금 ${this.page}쪽 · ${pct}% 읽음`));
    } else {
      const outline = this.outline ?? (this.outline = await this.pdf.getOutline().catch(() => null) || []);
      if (!outline.length) body.append(h('div', { class: 'empty' }, '이 PDF에는 목차 정보가 없어요.'));
      const addItems = async (items, depth) => {
        for (const it of items) {
          const row = h('button', { class: 'toc-item', style: { paddingLeft: 12 + depth * 16 + 'px' } }, it.title);
          row.addEventListener('click', async () => {
            const n = await this.destPage(it.dest);
            if (n) this.jump(n);
          });
          body.append(row);
          if (it.items?.length && depth < 3) await addItems(it.items, depth + 1);
        }
      };
      await addItems(outline, 0);
    }
    body.scrollTop = scrollTop;
  }

  listItem(a) {
    const typeLabel = TYPE_LABEL[a.type] + (a.type !== 'note' && a.note ? ' + 메모' : '');
    let text = '';
    if (a.type === 'highlight' || a.type === 'underline') text = a.text || '';
    if (a.type === 'note') text = a.text || '';
    if (a.type === 'stamp') text = a.symbol;
    const sw = h('span', { class: 'li-swatch ' + a.type, style: { '--c': a.color || '#F5A524' } });
    return h('div', { class: 'li' },
      sw,
      h('div', { class: 'li-main', onclick: () => this.jump(a.page, a) },
        h('div', { class: 'li-meta' }, typeLabel, ' · ', fmtDate(a.createdAt)),
        text ? h('div', { class: 'li-text' + (a.type === 'stamp' ? ' stamp-text' : ''), style: a.type === 'stamp' ? { color: a.color } : null }, text) : null,
        a.note && a.type !== 'note' ? h('div', { class: 'li-note' }, a.note) : null),
      h('button', { class: 'icon-btn small', title: '메뉴', html: ICON.more, onclick: ev => this.openAnnoMenu(a, ev) }));
  }

  inkItem(page, inks) {
    const thumb = strokeThumb(inks, 180, 74);
    const bb = inks.map(strokeBBox).reduce((m, b) => ({ x0: Math.min(m.x0, b.x), y0: Math.min(m.y0, b.y), x1: Math.max(m.x1, b.x + b.w), y1: Math.max(m.y1, b.y + b.h) }), { x0: 1, y0: 1, x1: 0, y1: 0 });
    return h('div', { class: 'li' },
      h('span', { class: 'li-swatch ink', style: { '--c': inks[0].color } }),
      h('div', { class: 'li-main', onclick: () => this.jump(page, { flash: { x: bb.x0, y: bb.y0, w: bb.x1 - bb.x0, h: bb.y1 - bb.y0 } }) },
        h('div', { class: 'li-meta' }, `손글씨 ${inks.length}획 · `, fmtDate(Math.max(...inks.map(i => i.createdAt)))),
        h('div', { class: 'li-thumb' }, thumb)),
    );
  }

  async jump(n, a) {
    if (window.innerWidth < 760) this.togglePanel(false);
    let flash = null;
    if (a?.flash) flash = a.flash;
    else if (a?.rects?.length) {
      const xs = a.rects.map(r => r.x), ys = a.rects.map(r => r.y);
      flash = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...a.rects.map(r => r.x + r.w)) - Math.min(...xs), h: Math.max(...a.rects.map(r => r.y + r.h)) - Math.min(...ys) };
    } else if (a && a.x != null) flash = { x: a.x - 0.03, y: a.y - 0.03, w: 0.06, h: 0.06 };
    await this.show(n, n === this.page ? 0 : n > this.page ? 1 : -1);
    if (flash && this.cur) { this.cur.flash = flash; this.drawAnnos(this.cur); }
  }

  async destPage(dest) {
    try {
      if (typeof dest === 'string') dest = await this.pdf.getDestination(dest);
      if (!dest) return null;
      const ref = dest[0];
      if (typeof ref === 'number') return ref + 1;
      return (await this.pdf.getPageIndex(ref)) + 1;
    } catch { return null; }
  }

  async exportNotes() {
    const annos = Object.values(this.data.annotations || {}).filter(a => !a.deleted && a.type !== 'ink').sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
    const lines = [`# ${this.book.title} — 필기`, ''];
    for (const a of annos) {
      if (a.type === 'note') lines.push(`p.${a.page} [메모] ${a.text}`);
      else if (a.type === 'stamp') lines.push(`p.${a.page} [표시 ${a.symbol}]`);
      else lines.push(`p.${a.page} [${TYPE_LABEL[a.type]}] “${a.text}”${a.note ? `\n    └ 메모: ${a.note}` : ''}`);
    }
    try { await navigator.clipboard.writeText(lines.join('\n')); toast('필기 내용을 복사했어요'); }
    catch { toast('복사하지 못했어요'); }
  }

  // ─── 기타 ───────────────────────────────────────────────
  async askGoto() {
    const v = await promptBox(`쪽 이동 (1–${this.num})`, String(this.page), { okLabel: '이동' });
    const n = parseInt(v, 10);
    if (n >= 1 && n <= this.num) this.show(n, n > this.page ? 1 : -1);
  }

  openSettings(anchor) {
    const s = this.s;
    const seg = (label, key, options) => h('div', { class: 'set-row' }, h('div', { class: 'set-label' }, label),
      h('div', { class: 'seg' }, ...options.map(([v, l]) => h('button', { class: (s[key] ?? options[0][0]) === v ? 'on' : '', onclick: () => {
        s[key] = v; this.saveSettings(s);
        closePopover();
        if (key === 'fit') { this.zoom = 1; this.stage.classList.remove('zoomed'); this.refresh(); }
        this.updateChrome();
        this.openSettings(anchor);
      } }, l))));
    const content = h('div', { class: 'settings-pop' },
      seg('넘기는 방향', 'direction', [['horizontal', '좌우'], ['vertical', '위아래']]),
      seg('화면 맞춤', 'fit', [['page', '쪽 전체'], ['width', '너비 맞춤']]),
      seg('넘김 효과', 'animation', [['slide', '밀기'], ['none', '없음']]),
      seg('손가락 필기', 'penOnly', [[false, '허용'], [true, '넘기기만']]),
      h('p', { class: 'set-hint' }, '‘넘기기만’을 고르면 애플펜슬로만 필기하고 손가락으로는 페이지를 넘겨요.'),
    );
    popover(content, anchor, { className: 'settings' });
  }

  close() {
    clearTimeout(this.progTimer);
    this.data.progress = { page: this.page, updatedAt: Date.now() };
    this.persist(1500);
    for (const d of this.disposers) d();
    for (const e of this.cache.values()) e.el?.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; });
    this.cache.clear();
    this.pdf?.destroy();
    closePopover();
    this.selMenu.remove();
    this.onClose?.();
  }
}

const NOTE_SVG = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M5 3h14a2 2 0 0 1 2 2v10l-6 6H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="currentColor"/><path d="M15 21v-4a2 2 0 0 1 2-2h4" fill="rgba(0,0,0,.18)"/><path d="M7 8h10M7 12h7" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>';

function round(p) { return [Math.round(p[0] * 10000) / 10000, Math.round(p[1] * 10000) / 10000, Math.round(p[2] * 100) / 100]; }

// 같은 줄의 사각형 합치기
function mergeRects(rects) {
  const sorted = rects.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last) {
      const overlap = Math.min(last.y + last.h, r.y + r.h) - Math.max(last.y, r.y);
      const sameLine = overlap > Math.min(last.h, r.h) * 0.5;
      const gap = r.x - (last.x + last.w);
      if (sameLine && gap < 0.03) {
        const x0 = Math.min(last.x, r.x), y0 = Math.min(last.y, r.y);
        const x1 = Math.max(last.x + last.w, r.x + r.w), y1 = Math.max(last.y + last.h, r.y + r.h);
        Object.assign(last, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        continue;
      }
    }
    out.push({ ...r });
  }
  return out.map(r => ({ x: +r.x.toFixed(4), y: +r.y.toFixed(4), w: +r.w.toFixed(4), h: +r.h.toFixed(4) }));
}
