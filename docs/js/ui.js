// 작은 UI 도우미: 요소 만들기, 알림, 대화상자, 팝오버
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
export function toast(msg, { action, onAction, ms = 2600 } = {}) {
  let el = document.getElementById('toast');
  if (!el) { el = h('div', { id: 'toast', role: 'status' }); document.body.append(el); }
  el.innerHTML = '';
  el.append(h('span', {}, msg));
  if (action) el.append(h('button', { onclick: () => { el.classList.remove('show'); onAction?.(); } }, action));
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? Math.max(ms, 6000) : ms);
}

// 모달 대화상자. buttons: [{label, value, kind}]
export function modal({ title, body, buttons = [{ label: '확인', value: true, kind: 'primary' }], onOpen, dismissValue = null }) {
  return new Promise(resolve => {
    const back = h('div', { class: 'modal-back' });
    const box = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
    if (title) box.append(h('h3', {}, title));
    if (body) box.append(typeof body === 'string' ? h('p', {}, body) : body);
    const row = h('div', { class: 'modal-btns' });
    const close = v => { back.classList.remove('show'); setTimeout(() => back.remove(), 160); document.removeEventListener('keydown', onKey); resolve(v); };
    for (const b of buttons) {
      row.append(h('button', { class: 'btn ' + (b.kind || ''), onclick: () => close(typeof b.value === 'function' ? b.value() : b.value) }, b.label));
    }
    box.append(row);
    back.append(box);
    back.addEventListener('pointerdown', e => { if (e.target === back) close(dismissValue); });
    const onKey = e => {
      if (e.key === 'Escape') close(dismissValue);
      if (e.key === 'Enter' && !e.shiftKey && e.target.tagName !== 'TEXTAREA') {
        const primary = buttons.find(b => b.kind === 'primary');
        if (primary) { e.preventDefault(); close(typeof primary.value === 'function' ? primary.value() : primary.value); }
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.append(back);
    requestAnimationFrame(() => back.classList.add('show'));
    onOpen?.(box, close);
  });
}

export async function confirmBox(title, body, okLabel = '확인', danger = false) {
  return modal({ title, body, buttons: [{ label: '취소', value: false }, { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }], dismissValue: false });
}

export async function promptBox(title, value = '', { placeholder = '', multiline = false, okLabel = '저장', extra } = {}) {
  const input = multiline
    ? h('textarea', { rows: 5, placeholder })
    : h('input', { type: 'text', placeholder });
  input.value = value;
  const body = h('div', { class: 'prompt-body' }, input);
  const buttons = [];
  if (extra) buttons.push({ label: extra.label, value: extra.value, kind: extra.kind });
  buttons.push({ label: '취소', value: null }, { label: okLabel, value: () => input.value, kind: 'primary' });
  return modal({
    title, body, buttons,
    onOpen: () => setTimeout(() => { input.focus(); if (!multiline) input.select(); }, 50),
  });
}

// 기준 요소/좌표 근처에 뜨는 팝오버
let openPop = null;
export function popover(content, anchor, { place = 'below', className = '' } = {}) {
  closePopover();
  const el = h('div', { class: 'popover ' + className }, content);
  document.body.append(el);
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
  const pw = el.offsetWidth, ph = el.offsetHeight;
  let x = r.left + (r.width || 0) / 2 - pw / 2;
  let y = place === 'above' ? r.top - ph - 10 : r.bottom + 8;
  if (place === 'above' && y < 8) y = r.bottom + 10;
  if (y + ph > innerHeight - 8) y = Math.max(8, r.top - ph - 10);
  x = Math.max(8, Math.min(innerWidth - pw - 8, x));
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  const off = e => { if (!el.contains(e.target) && !(anchor.contains && anchor.contains(e.target))) closePopover(); };
  setTimeout(() => document.addEventListener('pointerdown', off, true), 0);
  openPop = { el, off };
  return el;
}
export function closePopover() {
  if (!openPop) return;
  document.removeEventListener('pointerdown', openPop.off, true);
  openPop.el.remove();
  openPop = null;
}

export function fmtDate(t) {
  if (!t) return '';
  const d = new Date(t);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const pad = n => String(n).padStart(2, '0');
  if (sameDay) return `오늘 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '.'}${d.getMonth() + 1}.${d.getDate()}`;
}
