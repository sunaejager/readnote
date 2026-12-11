// IndexedDB 저장소: 책 정보, PDF 파일, 책별 필기 데이터, 기타 값
const DB_NAME = 'readnote';
const DB_VERSION = 1;
let dbPromise = null;
let useMem = false;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      if (!db.objectStoreNames.contains('data')) db.createObjectStore('data', { keyPath: 'bookId' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// IndexedDB를 못 쓰는 환경(일부 미리보기 창 등)에서는 메모리에 임시 저장
const mem = { books: new Map(), files: new Map(), data: new Map(), kv: new Map() };
const KEYPATH = { books: 'id', data: 'bookId' };
function memTx(store, fn) {
  const m = mem[store];
  const s = {
    getAll: () => ({ result: [...m.values()] }),
    get: k => ({ result: m.get(k) }),
    put: (v, k) => { m.set(k ?? v[KEYPATH[store]], v); return {}; },
    delete: k => { m.delete(k); return {}; },
    count: k => ({ result: m.has(k) ? 1 : 0 }),
  };
  const r = fn(s);
  return Promise.resolve(r?.result);
}

function tx(store, mode, fn) {
  if (useMem) return memTx(store, fn);
  return open().catch(() => { useMem = true; return null; }).then(db => db ? new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    const r = fn(s);
    if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }) : memTx(store, fn));
}

export const db = {
  getAllBooks: () => tx('books', 'readonly', s => s.getAll()),
  getBook: id => tx('books', 'readonly', s => s.get(id)),
  putBook: book => tx('books', 'readwrite', s => s.put(book)),
  deleteBookRow: id => tx('books', 'readwrite', s => s.delete(id)),

  getFile: id => tx('files', 'readonly', s => s.get(id)),
  putFile: (id, blob) => tx('files', 'readwrite', s => s.put(blob, id)),
  deleteFile: id => tx('files', 'readwrite', s => s.delete(id)),
  hasFile: id => tx('files', 'readonly', s => s.count(id)).then(n => n > 0),

  getData: id => tx('data', 'readonly', s => s.get(id)),
  putData: d => tx('data', 'readwrite', s => s.put(d)),
  deleteData: id => tx('data', 'readwrite', s => s.delete(id)),

  get: key => tx('kv', 'readonly', s => s.get(key)),
  set: (key, val) => tx('kv', 'readwrite', s => s.put(val, key)),
  del: key => tx('kv', 'readwrite', s => s.delete(key)),
};

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function emptyData(bookId) {
  return {
    bookId,
    progress: { page: 1, updatedAt: 0 },
    bookmarks: {},
    annotations: {},
    dirty: false,
  };
}

export async function loadData(bookId) {
  return (await db.getData(bookId)) || emptyData(bookId);
}

// 항목별 병합: 같은 id면 updatedAt이 더 최근인 쪽, 삭제 표시(deleted)도 그대로 전파
export function mergeMaps(a = {}, b = {}) {
  const out = { ...a };
  for (const [id, item] of Object.entries(b)) {
    const cur = out[id];
    if (!cur || (item.updatedAt || 0) > (cur.updatedAt || 0)) out[id] = item;
  }
  return out;
}

export function mergeData(local, remote) {
  if (!remote) return local;
  return {
    bookId: local.bookId,
    progress: (remote.progress?.updatedAt || 0) > (local.progress?.updatedAt || 0) ? remote.progress : local.progress,
    bookmarks: mergeMaps(local.bookmarks, remote.bookmarks),
    annotations: mergeMaps(local.annotations, remote.annotations),
    dirty: local.dirty,
  };
}

export function sameData(a, b) {
  const strip = d => JSON.stringify({ p: d.progress, b: sortObj(d.bookmarks), a: sortObj(d.annotations) });
  return strip(a) === strip(b);
}

function sortObj(o = {}) {
  return Object.keys(o).sort().map(k => o[k]);
}
