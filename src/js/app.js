// 리드노트: 서재 화면, 계정·동기화, 책 추가
import { CONFIG } from './config.js';
import { db, uid, emptyData, loadData } from './db.js';
import { auth } from './auth.js';
import { sync } from './sync.js';
import { openPdf, makeThumb, sha256, pdfErrorMessage } from './pdf.js';
import { openReader } from './reader.js';
import { ICON } from './icons.js';
import { h, toast, confirmBox, promptBox, popover, closePopover, modal, fmtDate } from './ui.js';

const app = document.getElementById('app');
const desktop = window.readnoteDesktop || null;
const DEFAULT_SETTINGS = { direction: 'horizontal', fit: 'page', animation: 'slide', colors: {}, widths: {} };
let settings = { ...DEFAULT_SETTINGS };
let reader = null;
let query = '';

async function saveSettings(s) { settings = s; await db.set('settings', s); }

// ─── 서재 ───────────────────────────────────────────────
async function renderLibrary() {
  if (reader) return;
  document.title = CONFIG.appName;
  app.className = 'library';
  const books = (await db.getAllBooks()).filter(b => !b.deleted);
  const lastOpened = (await db.get('lastOpened')) || {};
  books.sort((a, b) => (lastOpened[b.id] || b.addedAt || 0) - (lastOpened[a.id] || a.addedAt || 0));

  const account = auth.account();
  const header = h('header', { class: 'lib-top' },
    h('div', { class: 'brand' }, h('span', { class: 'logo', html: ICON.book }), CONFIG.appName),
    h('div', { class: 'grow' }),
    books.length > 3 ? h('label', { class: 'search' }, h('span', { html: ICON.search }),
      h('input', { type: 'search', placeholder: '책 찾기', value: query, oninput: e => { query = e.target.value; filterCards(); } })) : null,
    syncChip(),
    h('button', { class: 'icon-btn account-btn' + (account ? ' in' : ''), title: account ? account.email : '로그인', onclick: e => accountMenu(e.currentTarget) },
      account ? h('span', { class: 'avatar' }, (account.name || account.email || '?').trim()[0].toUpperCase()) : h('span', { html: ICON.user })),
    h('button', { class: 'btn primary add-btn', onclick: pickFiles }, h('span', { html: ICON.plus }), h('span', { class: 'lbl' }, 'PDF 추가')),
  );

  const grid = h('section', { class: 'grid' });
  const datas = await Promise.all(books.map(b => loadData(b.id)));
  const files = await Promise.all(books.map(b => db.hasFile(b.id)));
  books.forEach((b, i) => grid.append(bookCard(b, datas[i], files[i])));

  const main = h('main', { class: 'lib-main' });
  if (!books.length) {
    main.append(h('div', { class: 'empty-lib' },
      h('div', { class: 'empty-ill', html: ICON.book }),
      h('h2', {}, '서재가 비어 있어요'),
      h('p', {}, 'PDF 파일을 이 창에 끌어다 놓거나, 아래 버튼으로 추가해 주세요.'),
      h('button', { class: 'btn primary big', onclick: pickFiles }, 'PDF 추가하기'),
      !account ? h('p', { class: 'muted' }, '다른 기기에서 쓰던 책은 오른쪽 위 계정 버튼으로 로그인하면 불러와져요.') : null));
  } else {
    main.append(h('div', { class: 'lib-sub' }, `책 ${books.length}권`), grid);
  }
  app.innerHTML = '';
  app.append(header, main);
  filterCards();
}

function filterCards() {
  const q = query.trim().toLowerCase();
  document.querySelectorAll('.card').forEach(c => { c.hidden = q && !c.dataset.title.toLowerCase().includes(q); });
}

function bookCard(b, data, hasFile) {
  const page = data.progress?.page || 1;
  const pct = b.pageCount ? Math.round(((page > 1 ? page : 0) / b.pageCount) * 100) : 0;
  const noteCount = Object.values(data.annotations || {}).filter(a => !a.deleted).length;
  const bmCount = Object.values(data.bookmarks || {}).filter(a => !a.deleted).length;
  const cover = h('div', { class: 'cover' },
    b.thumb ? h('img', { src: b.thumb, alt: '', loading: 'lazy' }) : h('div', { class: 'cover-ph' }, b.title.slice(0, 12)),
    !hasFile ? h('span', { class: 'cloud-badge', title: '드라이브에 있어요 — 열면 내려받아요', html: ICON.cloudDown }) : null,
    pct > 0 ? h('div', { class: 'cover-progress' }, h('i', { style: { width: pct + '%' } })) : null);
  return h('article', { class: 'card', 'data-title': b.title, tabindex: 0, onclick: e => { if (!e.target.closest('.card-more')) openBook(b); }, onkeydown: e => { if (e.key === 'Enter') openBook(b); } },
    cover,
    h('div', { class: 'card-info' },
      h('div', { class: 'card-title', title: b.title }, b.title),
      h('div', { class: 'card-meta' },
        pct > 0 ? `${pct}%` : '새 책',
        b.pageCount ? ` · ${b.pageCount}쪽` : '',
        noteCount ? h('span', { class: 'pill' }, `필기 ${noteCount}`) : null,
        bmCount ? h('span', { class: 'pill bm' }, `책갈피 ${bmCount}`) : null),
      h('button', { class: 'icon-btn small card-more', title: '더보기', html: ICON.more, onclick: e => { e.stopPropagation(); cardMenu(b, e.currentTarget, hasFile); } })));
}

function cardMenu(b, anchor, hasFile) {
  const content = h('div', { class: 'menu' },
    h('button', { class: 'item', onclick: async () => {
      closePopover();
      const v = await promptBox('책 이름 바꾸기', b.title);
      if (v == null || !v.trim()) return;
      const nb = { ...b, title: v.trim(), updatedAt: Date.now() };
      await db.putBook(nb);
      sync.renameRemotePdf(nb);
      sync.soon(1500);
      renderLibrary();
    } }, h('span', { html: ICON.edit }), '이름 바꾸기'),
    hasFile && auth.account() ? h('button', { class: 'item', onclick: async () => {
      closePopover();
      if (!(await confirmBox('이 기기에서만 지우기', `‘${b.title}’ PDF를 이 기기에서만 지워 저장 공간을 비워요. 드라이브와 필기는 그대로 남고, 다시 열면 내려받아요.`, '지우기'))) return;
      await db.deleteFile(b.id);
      renderLibrary();
    } }, h('span', { html: ICON.cloud }), '이 기기에서만 지우기') : null,
    h('button', { class: 'item danger', onclick: async () => {
      closePopover();
      const msg = auth.account() ? `‘${b.title}’와 필기·책갈피를 모든 기기와 구글 드라이브에서 지워요. 되돌릴 수 없어요.` : `‘${b.title}’와 필기·책갈피를 지워요. 되돌릴 수 없어요.`;
      if (!(await confirmBox('책 삭제', msg, '삭제', true))) return;
      await db.putBook({ id: b.id, title: b.title, deleted: true, updatedAt: Date.now() });
      await db.deleteFile(b.id);
      await db.deleteData(b.id);
      sync.soon(800);
      renderLibrary();
    } }, h('span', { html: ICON.trash }), '삭제'));
  popover(content, anchor);
}

// ─── 계정 / 동기화 ───────────────────────────────────────
function syncChip() {
  const chip = h('button', { class: 'sync-chip', onclick: () => {
    if (sync.state.status === 'reconnect') reconnect();
    else if (auth.account()) sync.now();
    else accountMenu(chip);
  } });
  const paint = st => {
    chip.className = 'sync-chip ' + st.status;
    const label = {
      off: '동기화 꺼짐', idle: '', syncing: st.message || '동기화 중…', ok: '동기화됨', offline: '오프라인',
      error: '동기화 오류', reconnect: '다시 연결',
    }[st.status] ?? '';
    chip.innerHTML = '';
    chip.append(h('span', { class: 'ic', html: st.status === 'reconnect' || st.status === 'off' ? ICON.cloud : ICON.sync }), h('span', { class: 'lbl' }, label));
    chip.title = st.status === 'error' ? st.message : st.lastSync ? '마지막 동기화 ' + fmtDate(st.lastSync) : '';
    chip.hidden = !auth.account() && st.status !== 'off';
  };
  const off = sync.onChange(paint);
  const mo = new MutationObserver(() => { if (!chip.isConnected) { off(); mo.disconnect(); } });
  setTimeout(() => mo.observe(document.body, { childList: true, subtree: true }), 0);
  if (!auth.account()) paint({ status: 'off' });
  return chip;
}

async function reconnect() {
  try { await auth.login(); sync.now(); }
  catch (e) { toast(e.message || '연결하지 못했어요'); }
}

function accountMenu(anchor) {
  const a = auth.account();
  const st = sync.state;
  const ver = h('div', { class: 'muted small' }, `${CONFIG.appName} ${CONFIG.version}${desktop ? ' · 맥 앱' : ' · 웹'}`);
  let content;
  if (!a) {
    content = h('div', { class: 'account-pop' },
      h('h4', {}, '기기 간 동기화'),
      h('p', {}, '구글 계정으로 로그인하면 PDF, 필기, 책갈피, 읽던 위치가 내 구글 드라이브의 ‘리드노트’ 폴더에 저장되고, 같은 계정으로 로그인한 다른 기기와 맞춰져요.'),
      !auth.configured ? h('p', { class: 'err small' }, '아직 구글 로그인 설정(클라이언트 ID)이 들어가지 않아서, 지금은 이 기기에서만 저장돼요.') : null,
      h('button', { class: 'btn primary block google', disabled: !auth.configured, onclick: async () => {
        closePopover();
        try {
          await auth.login();
          toast('로그인했어요. 동기화를 시작해요');
          sync.start();
          renderLibrary();
        } catch (e) { toast(e.message || '로그인하지 못했어요'); }
      } }, h('span', { class: 'g', html: GOOGLE_G }), '구글로 로그인'),
      ver);
  } else {
    content = h('div', { class: 'account-pop' },
      h('div', { class: 'acct' }, h('span', { class: 'avatar big' }, (a.name || a.email)[0].toUpperCase()), h('div', {}, h('b', {}, a.name || ''), h('div', { class: 'muted' }, a.email))),
      h('div', { class: 'muted small' }, st.lastSync ? `마지막 동기화: ${fmtDate(st.lastSync)}` : st.message || ''),
      st.status === 'error' ? h('div', { class: 'err small' }, st.message) : null,
      h('button', { class: 'btn block', onclick: () => { closePopover(); st.status === 'reconnect' ? reconnect() : sync.now(); } }, h('span', { html: ICON.sync }), st.status === 'reconnect' ? '다시 연결' : '지금 동기화'),
      desktop ? h('button', { class: 'btn block', onclick: async () => { closePopover(); toast('업데이트 확인 중…'); const r = await desktop.checkUpdate(); toast(r?.message || '최신 버전이에요'); } }, '업데이트 확인') : null,
      h('button', { class: 'btn block ghost', onclick: async () => {
        closePopover();
        if (!(await confirmBox('로그아웃', '로그아웃해도 이 기기의 책과 필기는 그대로 남아요. 동기화만 멈춰요.', '로그아웃'))) return;
        await auth.logout();
        await sync.resetLocalSyncInfo();
        renderLibrary();
      } }, '로그아웃'),
      ver);
  }
  popover(content, anchor, { className: 'account' });
}

const GOOGLE_G = '<svg viewBox="0 0 48 48" width="18" height="18"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';

// ─── 책 추가 ────────────────────────────────────────────
function pickFiles() {
  const inp = h('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, style: { display: 'none' } });
  inp.addEventListener('change', () => { importFiles([...inp.files]); inp.remove(); });
  document.body.append(inp);
  inp.click();
}

async function importFiles(files) {
  const pdfs = files.filter(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (!pdfs.length) { toast('PDF 파일만 추가할 수 있어요'); return; }
  const existing = (await db.getAllBooks()).filter(b => !b.deleted);
  let added = 0, last = null;
  for (const f of pdfs) {
    const busy = overlay(`‘${f.name}’ 추가하는 중…`);
    try {
      const buf = await f.arrayBuffer();
      const hash = await sha256(buf);
      const dup = hash && existing.find(b => b.hash === hash);
      if (dup) { toast(`‘${dup.title}’는 이미 서재에 있어요`); continue; }
      busy.remove();
      const pdf = await openPdf(new Uint8Array(buf.slice(0)), {
        askPassword: wrong => promptBox(wrong ? '암호가 틀렸어요. 다시 입력해 주세요' : `‘${f.name}’ 암호 입력`, '', { okLabel: '열기', placeholder: 'PDF 암호' }),
      });
      document.body.append(busy);
      let title = f.name.replace(/\.pdf$/i, '');
      try {
        const meta = await pdf.getMetadata();
        const t = meta?.info?.Title?.trim();
        if (t && t.length > 2 && !/^untitled|^microsoft word|\.docx?$|\.pdf$/i.test(t)) title = t;
      } catch {}
      const thumb = await makeThumb(pdf).catch(() => '');
      const now = Date.now();
      const book = { id: uid(), title, fileName: f.name, size: f.size, hash, pageCount: pdf.numPages, thumb, addedAt: now, updatedAt: now };
      await pdf.destroy();
      await db.putFile(book.id, new Blob([buf], { type: 'application/pdf' }));
      await db.putData({ ...emptyData(book.id), dirty: true });
      await db.putBook(book);
      if (pdf.usedPassword) await db.set('pw:' + book.id, pdf.usedPassword);
      existing.push(book);
      added++;
      last = book;
    } catch (e) {
      console.error(e);
      toast(pdfErrorMessage(e, f.name), { ms: 6000 });
    } finally { busy.remove(); }
  }
  if (added) {
    sync.soon(1500);
    if (added === 1 && !reader) openBook(last);
    else { toast(`${added}권을 추가했어요`); renderLibrary(); }
  }
}

function overlay(msg) {
  const label = h('div', { class: 'ov-msg' }, msg);
  const bar = h('div', { class: 'ov-bar' }, h('i'));
  const el = h('div', { class: 'overlay' }, h('div', { class: 'ov-box' }, h('div', { class: 'spinner' }), label, bar));
  el.setProgress = p => { bar.classList.add('det'); bar.firstChild.style.width = Math.round(p * 100) + '%'; };
  el.setMsg = m => { label.textContent = m; };
  document.body.append(el);
  return el;
}

// ─── 책 열기 ────────────────────────────────────────────
async function openBook(b) {
  let blob = await db.getFile(b.id);
  if (!blob) {
    if (!auth.account()) { toast('이 책은 드라이브에만 있어요. 로그인한 뒤 다시 눌러 주세요.'); return; }
    const ov = overlay(`‘${b.title}’ 내려받는 중…`);
    try {
      const book = (await db.getBook(b.id)) || b;
      blob = await sync.downloadPdf(book, p => ov.setProgress(p));
      await db.putFile(b.id, blob);
    } catch (e) {
      toast(e.message || '내려받지 못했어요');
      return;
    } finally { ov.remove(); }
  }
  app.className = '';
  app.innerHTML = '';
  const root = h('div', { class: 'reader' });
  app.append(root);
  document.title = b.title;
  try {
    reader = await openReader(root, {
      book: b, blob, settings, saveSettings,
      onClose: () => { reader = null; history.state?.reader && history.back(); renderLibrary(); },
    });
    history.pushState({ reader: b.id }, '');
  } catch (e) {
    console.error(e);
    reader = null;
    toast(pdfErrorMessage(e, b.title), { ms: 6000 });
    renderLibrary();
  }
}

window.addEventListener('popstate', () => { if (reader) { const r = reader; reader = null; r.onClose = () => renderLibrary(); r.close(); } });

// ─── 끌어다 놓기 ─────────────────────────────────────────
let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) importFiles(files);
});

window.addEventListener('rn:library', () => { if (!reader) renderLibrary(); });
window.addEventListener('rn:data', () => { if (!reader) renderLibrary(); });

// ─── 시작 ───────────────────────────────────────────────
async function start() {
  settings = { ...DEFAULT_SETTINGS, ...((await db.get('settings')) || {}) };
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await auth.init().catch(() => {});
  await renderLibrary();
  if (auth.account()) sync.start();
  auth.onChange(() => { if (!reader) renderLibrary(); });

  if (desktop) {
    desktop.onOpenFiles?.(list => importFiles(list.map(f => new File([f.data], f.name, { type: 'application/pdf' }))));
    desktop.onUpdateReady?.(info => toast(`새 버전 ${info.version}이 준비됐어요`, { action: '다시 시작', onAction: () => desktop.restart() }));
  } else if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').then(reg => {
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) {
            toast('새 버전이 있어요', { action: '새로고침', onAction: () => location.reload() });
          }
        });
      });
    }).catch(() => {});
  }
}

start();
