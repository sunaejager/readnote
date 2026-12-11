// 구글 드라이브 동기화
// 드라이브 "리드노트" 폴더 안에
//   library.json            책 목록(제목, 표지, 삭제 여부)
//   <제목>.pdf              PDF 원본 (appProperties.bookId)
//   data-<bookId>.json      필기·책갈피·읽은 위치
import { CONFIG } from './config.js';
import { auth } from './auth.js';
import { db, loadData, mergeData, mergeMaps, sameData } from './db.js';

const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const listeners = new Set();
let state = { status: 'idle', message: '', lastSync: 0 };
let running = null;
let again = false;
let timer = null;
let debounce = null;

function setState(patch) {
  state = { ...state, ...patch };
  for (const fn of listeners) fn(state);
}

class AuthError extends Error {}

async function api(url, opts = {}, retry = true) {
  const token = await auth.getToken();
  if (!token) throw new AuthError('로그인이 만료됐어요');
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
  if (res.status === 401 && retry) {
    await auth.getToken({ forceRefresh: true });
    return api(url, opts, false);
  }
  if (res.status === 401) throw new AuthError('로그인이 만료됐어요');
  if (!res.ok) {
    let msg = res.status + '';
    try { const j = await res.json(); msg = j.error?.message || msg; } catch {}
    const e = new Error('드라이브 오류: ' + msg);
    e.status = res.status;
    throw e;
  }
  return res;
}

const q = s => encodeURIComponent(s);
const esc = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function ensureFolder() {
  let id = await db.get('driveFolderId');
  if (id) {
    try {
      const r = await api(`${API}/files/${id}?fields=id,trashed`);
      const j = await r.json();
      if (!j.trashed) return id;
    } catch (e) { if (e instanceof AuthError) throw e; }
  }
  const query = `mimeType='${FOLDER_MIME}' and trashed=false and appProperties has { key='readnoteRoot' and value='1' }`;
  const r = await api(`${API}/files?q=${q(query)}&fields=files(id,name)&spaces=drive`);
  const j = await r.json();
  if (j.files?.length) id = j.files[0].id;
  else {
    const c = await api(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: CONFIG.driveFolderName, mimeType: FOLDER_MIME, appProperties: { readnoteRoot: '1' } }),
    });
    id = (await c.json()).id;
  }
  await db.set('driveFolderId', id);
  return id;
}

async function listFolder(folderId) {
  const out = [];
  let pageToken = '';
  do {
    const query = `'${folderId}' in parents and trashed=false`;
    const r = await api(`${API}/files?q=${q(query)}&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime,appProperties,size)${pageToken ? '&pageToken=' + pageToken : ''}`);
    const j = await r.json();
    out.push(...(j.files || []));
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

async function downloadJson(fileId) {
  const r = await api(`${API}/files/${fileId}?alt=media`);
  return r.json();
}

function multipartBody(meta, blob) {
  const boundary = 'rn' + Math.random().toString(36).slice(2);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(meta),
    `\r\n--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);
  return { body, type: `multipart/related; boundary=${boundary}` };
}

async function uploadFile({ fileId, meta, blob, onProgress }) {
  const fields = 'id,modifiedTime';
  if (fileId) {
    const r = await api(`${UP}/files/${fileId}?uploadType=media&fields=${fields}`, {
      method: 'PATCH', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob,
    });
    return r.json();
  }
  if (blob.size < 4.5 * 1024 * 1024) {
    const { body, type } = multipartBody(meta, blob);
    const r = await api(`${UP}/files?uploadType=multipart&fields=${fields}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    return r.json();
  }
  // 큰 파일: 이어 올리기(resumable) 방식
  const init = await api(`${UP}/files?uploadType=resumable&fields=${fields}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': blob.type, 'X-Upload-Content-Length': String(blob.size) },
    body: JSON.stringify(meta),
  });
  const loc = init.headers.get('Location');
  if (!loc) throw new Error('업로드 주소를 받지 못했어요');
  const CHUNK = 8 * 1024 * 1024; // 256KB 배수
  let offset = 0;
  while (true) {
    const end = Math.min(offset + CHUNK, blob.size);
    const token = await auth.getToken();
    const res = await fetch(loc, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Range': `bytes ${offset}-${end - 1}/${blob.size}` },
      body: blob.slice(offset, end),
    });
    if (res.status === 308) {
      const range = res.headers.get('Range');
      offset = range ? Number(range.split('-')[1]) + 1 : end;
      onProgress?.(offset / blob.size);
      continue;
    }
    if (!res.ok) throw new Error('PDF 업로드 실패 (' + res.status + ')');
    onProgress?.(1);
    return res.json();
  }
}

async function deleteRemote(fileId) {
  try { await api(`${API}/files/${fileId}`, { method: 'DELETE' }); } catch (e) { if (e.status !== 404) throw e; }
}

function safeName(s) {
  return (s || '책').replace(/[\\/:*?"<>|]/g, ' ').slice(0, 120);
}

// ─── 본 동기화 ───────────────────────────────────────────────
async function runSync() {
  const folderId = await ensureFolder();
  const files = await listFolder(folderId);
  const libFile = files.find(f => f.appProperties?.rn === 'library');
  const pdfs = new Map();
  const datas = new Map();
  for (const f of files) {
    if (f.appProperties?.rn === 'pdf') pdfs.set(f.appProperties.bookId, f);
    if (f.appProperties?.rn === 'data') datas.set(f.appProperties.bookId, f);
  }

  // 1) 책 목록 병합
  const localBooks = Object.fromEntries((await db.getAllBooks()).map(b => [b.id, b]));
  const remoteLib = libFile ? await downloadJson(libFile.id).catch(() => ({ books: {} })) : { books: {} };
  const merged = mergeMaps(localBooks, remoteLib.books || {});
  let libChanged = !libFile;
  let localChanged = false;
  for (const [id, b] of Object.entries(merged)) {
    const l = localBooks[id];
    const r = remoteLib.books?.[id];
    if (!r || (r.updatedAt || 0) !== (b.updatedAt || 0)) libChanged = true;
    if (!l || (l.updatedAt || 0) !== (b.updatedAt || 0)) {
      await db.putBook(b);
      localChanged = true;
      if (b.deleted) { await db.deleteFile(id); await db.deleteData(id); }
    }
  }
  if (libChanged) {
    const blob = new Blob([JSON.stringify({ v: 1, books: merged })], { type: 'application/json' });
    await uploadFile({ fileId: libFile?.id, meta: { name: 'library.json', parents: [folderId], appProperties: { rn: 'library' } }, blob });
  }
  if (localChanged) window.dispatchEvent(new CustomEvent('rn:library'));

  // 2) PDF 파일 / 3) 필기 데이터
  const syncTimes = (await db.get('dataSyncTimes')) || {};
  const books = Object.values(merged);
  for (const b of books) {
    if (b.deleted) {
      if (pdfs.has(b.id)) await deleteRemote(pdfs.get(b.id).id);
      if (datas.has(b.id)) await deleteRemote(datas.get(b.id).id);
      continue;
    }
    // PDF 올리기 (이 기기에만 있는 경우)
    if (!pdfs.has(b.id)) {
      const blob = await db.getFile(b.id);
      if (blob) {
        setState({ message: `‘${b.title}’ 올리는 중…` });
        await uploadFile({
          meta: { name: safeName(b.title) + '.pdf', parents: [folderId], mimeType: 'application/pdf', appProperties: { rn: 'pdf', bookId: b.id } },
          blob: blob.type ? blob : new Blob([blob], { type: 'application/pdf' }),
          onProgress: p => setState({ message: `‘${b.title}’ 올리는 중… ${Math.round(p * 100)}%` }),
        });
      }
    } else if (!b.remoteFileId || b.remoteFileId !== pdfs.get(b.id).id) {
      // 다른 기기에서 받을 수 있도록 로컬에 파일 위치 기록 (목록 동기화 대상 아님)
      await db.putBook({ ...b, remoteFileId: pdfs.get(b.id).id });
    }

    // 필기 데이터
    const remoteF = datas.get(b.id);
    const local = await loadData(b.id);
    const remoteChanged = remoteF && syncTimes[b.id] !== remoteF.modifiedTime;
    if (!local.dirty && !remoteChanged && remoteF) continue;
    let remote = null;
    if (remoteF && remoteChanged) remote = await downloadJson(remoteF.id).catch(() => null);
    const m = mergeData(local, remote);
    let newTime = remoteF?.modifiedTime;
    const needUpload = !remoteF || local.dirty || (remote && !sameData(m, remote));
    if (needUpload) {
      const blob = new Blob([JSON.stringify({ v: 1, bookId: b.id, progress: m.progress, bookmarks: m.bookmarks, annotations: m.annotations })], { type: 'application/json' });
      const res = await uploadFile({ fileId: remoteF?.id, meta: { name: `data-${b.id}.json`, parents: [folderId], appProperties: { rn: 'data', bookId: b.id } }, blob });
      newTime = res.modifiedTime;
    }
    // 동기화 중 생긴 새 변경을 잃지 않도록 다시 읽어서 합침
    const latest = await loadData(b.id);
    const final = mergeData(latest, m);
    final.dirty = !sameData(final, m) || (!needUpload && !!latest.dirty);
    if (!sameData(final, latest) || latest.dirty !== final.dirty) {
      await db.putData(final);
      if (remote) window.dispatchEvent(new CustomEvent('rn:data', { detail: { bookId: b.id } }));
    }
    if (newTime) syncTimes[b.id] = newTime;
  }
  await db.set('dataSyncTimes', syncTimes);
}

export const sync = {
  get state() { return state; },
  onChange(fn) { listeners.add(fn); fn(state); return () => listeners.delete(fn); },

  async now() {
    if (!auth.account()) { setState({ status: 'off', message: '' }); return; }
    if (!navigator.onLine) { setState({ status: 'offline', message: '오프라인' }); return; }
    if (running) { again = true; return running; }
    setState({ status: 'syncing', message: '동기화 중…' });
    running = (async () => {
      try {
        await runSync();
        setState({ status: 'ok', message: '', lastSync: Date.now() });
      } catch (e) {
        console.error(e);
        if (e instanceof AuthError) setState({ status: 'reconnect', message: '다시 연결 필요' });
        else setState({ status: 'error', message: e.message || '동기화 실패' });
      } finally {
        running = null;
        if (again) { again = false; setTimeout(() => sync.now(), 500); }
      }
    })();
    return running;
  },

  // 변경 직후 몇 초 뒤 동기화
  soon(ms = 4000) {
    clearTimeout(debounce);
    debounce = setTimeout(() => sync.now(), ms);
  },

  start() {
    clearInterval(timer);
    timer = setInterval(() => { if (document.visibilityState === 'visible') sync.now(); }, CONFIG.syncIntervalSec * 1000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync.now(); });
    window.addEventListener('online', () => sync.now());
    sync.now();
  },

  // 다른 기기에서 올린 PDF 내려받기
  async downloadPdf(book, onProgress) {
    let fileId = book.remoteFileId;
    if (!fileId) {
      const folderId = await ensureFolder();
      const query = `'${folderId}' in parents and trashed=false and appProperties has { key='bookId' and value='${esc(book.id)}' } and appProperties has { key='rn' and value='pdf' }`;
      const r = await api(`${API}/files?q=${q(query)}&fields=files(id,size)`);
      fileId = (await r.json()).files?.[0]?.id;
    }
    if (!fileId) throw new Error('드라이브에서 PDF를 찾지 못했어요. 처음 추가한 기기에서 동기화가 끝났는지 확인해 주세요.');
    const res = await api(`${API}/files/${fileId}?alt=media`);
    const total = Number(res.headers.get('Content-Length')) || book.size || 0;
    if (!res.body || !total) return new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress?.(got / total);
    }
    return new Blob(chunks, { type: 'application/pdf' });
  },

  async renameRemotePdf(book) {
    if (!auth.account() || !book.remoteFileId) return;
    try {
      await api(`${API}/files/${book.remoteFileId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: safeName(book.title) + '.pdf' }) });
    } catch {}
  },

  async resetLocalSyncInfo() {
    await db.del('driveFolderId');
    await db.del('dataSyncTimes');
  },
};
