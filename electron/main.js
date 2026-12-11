// 리드노트 맥 앱 (Electron)
// - 화면(ui 폴더)은 app:// 주소로 띄움
// - 구글 로그인: 시스템 브라우저 + 127.0.0.1 루프백 (PKCE), 토큰은 macOS 키체인으로 암호화 보관
// - 자동 업데이트: GitHub Releases 의 update.json 을 보고 화면 파일 묶음(ui-x.y.z.json)을 받아 교체
const { app, BrowserWindow, protocol, ipcMain, shell, safeStorage, Menu, net, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const GOOGLE = readJson(path.join(__dirname, 'google-desktop.json'), {});
const UPDATE = readJson(path.join(__dirname, 'update-config.json'), {});
const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email profile';

let win = null;
let pendingFiles = [];
let rendererReady = false;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// ─── 화면 파일 위치 (내장 vs 업데이트로 받은 것) ─────────────────
const bundledUi = path.join(__dirname, 'ui');
const updatesDir = () => path.join(app.getPath('userData'), 'ui-updates');

function versionOf(dir) {
  try {
    const src = fs.readFileSync(path.join(dir, 'js', 'config.js'), 'utf8');
    return (src.match(/version:\s*'([^']+)'/) || [])[1] || '0.0.0';
  } catch { return '0.0.0'; }
}

function cmpVer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}

function uiRoot() {
  const cur = readJson(path.join(updatesDir(), 'current.json'), null);
  if (cur?.dir && fs.existsSync(path.join(cur.dir, 'index.html')) && cmpVer(versionOf(cur.dir), versionOf(bundledUi)) > 0) return cur.dir;
  return bundledUi;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf' };

function serveApp() {
  const root = uiRoot();
  protocol.handle('app', async req => {
    const u = new URL(req.url);
    let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root)) return new Response('forbidden', { status: 403 });
    try {
      const data = await fs.promises.readFile(file);
      return new Response(data, { headers: { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

// ─── 창 ─────────────────────────────────────────────────
function createWindow() {
  const state = readJson(path.join(app.getPath('userData'), 'window.json'), { width: 1280, height: 860 });
  win = new BrowserWindow({
    ...state,
    minWidth: 420,
    minHeight: 500,
    title: '리드노트',
    backgroundColor: '#F6F2EA',
    titleBarStyle: 'default',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.loadURL('app://local/index.html');
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); shell.openExternal(url); } });
  win.on('close', () => {
    try { fs.writeFileSync(path.join(app.getPath('userData'), 'window.json'), JSON.stringify(win.getBounds())); } catch {}
  });
  win.on('closed', () => { win = null; rendererReady = false; });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ label: '리드노트', submenu: [{ role: 'about', label: '리드노트 정보' }, { type: 'separator' }, { role: 'hide', label: '리드노트 가리기' }, { role: 'hideOthers', label: '기타 가리기' }, { type: 'separator' }, { role: 'quit', label: '리드노트 종료' }] }] : []),
    { label: '파일', submenu: [{ label: 'PDF 열기…', accelerator: 'CmdOrCtrl+O', click: openDialog }, { type: 'separator' }, isMac ? { role: 'close', label: '창 닫기' } : { role: 'quit', label: '종료' }] },
    { label: '편집', submenu: [{ role: 'undo', label: '실행 취소' }, { role: 'redo', label: '다시 실행' }, { type: 'separator' }, { role: 'cut', label: '잘라내기' }, { role: 'copy', label: '복사' }, { role: 'paste', label: '붙여넣기' }, { role: 'selectAll', label: '모두 선택' }] },
    { label: '보기', submenu: [{ role: 'reload', label: '새로고침' }, { role: 'togglefullscreen', label: '전체 화면' }, { type: 'separator' }, { role: 'toggleDevTools', label: '개발자 도구' }] },
    { label: '윈도우', submenu: [{ role: 'minimize', label: '최소화' }, { role: 'zoom', label: '확대/축소' }] },
  ]));
}

async function openDialog() {
  if (!win) return;
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'PDF', extensions: ['pdf'] }] });
  if (!r.canceled) sendFiles(r.filePaths);
}

function sendFiles(paths) {
  const list = paths.filter(p => /\.pdf$/i.test(p)).map(p => {
    try { return { name: path.basename(p), data: fs.readFileSync(p) }; } catch { return null; }
  }).filter(Boolean);
  if (!list.length) return;
  if (win && rendererReady) win.webContents.send('open-files', list);
  else pendingFiles.push(...list);
}

// 파인더에서 PDF를 리드노트로 열기
app.on('open-file', (e, p) => { e.preventDefault(); sendFiles([p]); });

ipcMain.on('renderer-ready', () => {
  rendererReady = true;
  if (pendingFiles.length) { win.webContents.send('open-files', pendingFiles); pendingFiles = []; }
});

// ─── 구글 로그인 ─────────────────────────────────────────
const tokenFile = () => path.join(app.getPath('userData'), 'auth.bin');
let session = null; // { refreshToken, accessToken, expiresAt, email, name }

function loadSession() {
  if (session) return session;
  try {
    const buf = fs.readFileSync(tokenFile());
    const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    session = JSON.parse(json);
  } catch { session = null; }
  return session;
}
function saveSession(s) {
  session = s;
  if (!s) { try { fs.unlinkSync(tokenFile()); } catch {} return; }
  const json = JSON.stringify(s);
  fs.writeFileSync(tokenFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : Buffer.from(json));
}

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function postForm(url, params) {
  const res = await net.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error_description || j.error || '토큰 요청 실패');
  return j;
}

function login() {
  if (!GOOGLE.clientId || GOOGLE.clientId.startsWith('YOUR_')) {
    return Promise.reject(new Error('구글 로그인 설정이 아직 안 됐어요 (google-desktop.json)'));
  }
  return new Promise((resolve, reject) => {
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const page = msg => `<!doctype html><meta charset="utf-8"><title>리드노트</title><body style="font-family:-apple-system,sans-serif;display:grid;place-items:center;height:90vh;background:#F6F2EA;color:#2A2723"><div style="text-align:center"><h2>${msg}</h2><p>이 창을 닫고 리드노트로 돌아가세요.</p></div>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const code = u.searchParams.get('code');
      if (u.searchParams.get('state') !== state || !code) {
        res.end(page('로그인이 취소됐어요'));
        server.close();
        return reject(new Error('로그인이 취소됐어요'));
      }
      res.end(page('로그인 완료!'));
      server.close();
      try {
        const redirect = `http://127.0.0.1:${server.address()?.port || port}/callback`;
        const tok = await postForm('https://oauth2.googleapis.com/token', {
          code, client_id: GOOGLE.clientId, client_secret: GOOGLE.clientSecret, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect,
        });
        const s = { refreshToken: tok.refresh_token, accessToken: tok.access_token, expiresAt: Date.now() + (tok.expires_in - 120) * 1000 };
        const ui = await (await net.fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + s.accessToken } })).json();
        s.email = ui.email; s.name = ui.name || '';
        saveSession(s);
        if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
        resolve({ email: s.email, name: s.name });
      } catch (e) { reject(e); }
    });
    let port;
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      const params = new URLSearchParams({
        client_id: GOOGLE.clientId, redirect_uri: `http://127.0.0.1:${port}/callback`, response_type: 'code', scope: SCOPE,
        code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent',
      });
      shell.openExternal('https://accounts.google.com/o/oauth2/v2/auth?' + params);
    });
    setTimeout(() => { try { server.close(); } catch {} reject(new Error('로그인 시간이 지났어요. 다시 시도해 주세요.')); }, 5 * 60 * 1000);
  });
}

async function getToken(force) {
  const s = loadSession();
  if (!s?.refreshToken) return null;
  if (!force && s.accessToken && s.expiresAt > Date.now()) return s.accessToken;
  try {
    const tok = await postForm('https://oauth2.googleapis.com/token', { client_id: GOOGLE.clientId, client_secret: GOOGLE.clientSecret, refresh_token: s.refreshToken, grant_type: 'refresh_token' });
    saveSession({ ...s, accessToken: tok.access_token, expiresAt: Date.now() + (tok.expires_in - 120) * 1000 });
    return tok.access_token;
  } catch (e) {
    if (/invalid_grant/i.test(e.message)) saveSession(null);
    return null;
  }
}

ipcMain.handle('auth:account', () => { const s = loadSession(); return s?.email ? { email: s.email, name: s.name } : null; });
ipcMain.handle('auth:login', () => login());
ipcMain.handle('auth:logout', async () => {
  const s = loadSession();
  if (s?.refreshToken) net.fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(s.refreshToken), { method: 'POST' }).catch(() => {});
  saveSession(null);
});
ipcMain.handle('auth:token', (_e, force) => getToken(force));

// ─── 자동 업데이트 (화면 파일) ────────────────────────────
async function checkUpdate() {
  if (!UPDATE.repo) return { message: '업데이트 저장소가 설정되지 않았어요' };
  try {
    const base = `https://github.com/${UPDATE.repo}/releases/latest/download/`;
    const res = await net.fetch(base + 'update.json', { cache: 'no-store' });
    if (!res.ok) return { message: '업데이트 정보를 찾지 못했어요' };
    const info = await res.json();
    const current = versionOf(uiRoot());
    if (cmpVer(info.version, current) <= 0) return { message: `최신 버전이에요 (${current})` };
    if (info.minShell && cmpVer(info.minShell, app.getVersion()) > 0) {
      return { message: `새 버전 ${info.version}은 앱을 새로 설치해야 해요. GitHub에서 내려받아 주세요.` };
    }
    const bundle = await (await net.fetch(base + info.bundle, { cache: 'no-store' })).json();
    const dir = path.join(updatesDir(), info.version);
    for (const [rel, b64] of Object.entries(bundle.files)) {
      const out = path.normalize(path.join(dir, rel));
      if (!out.startsWith(dir)) continue;
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(b64, 'base64'));
    }
    if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error('업데이트 파일이 올바르지 않아요');
    fs.writeFileSync(path.join(updatesDir(), 'current.json'), JSON.stringify({ version: info.version, dir }));
    // 이전 업데이트 폴더 정리
    for (const d of fs.readdirSync(updatesDir())) {
      const full = path.join(updatesDir(), d);
      if (full !== dir && fs.statSync(full).isDirectory()) fs.rmSync(full, { recursive: true, force: true });
    }
    win?.webContents.send('update:ready', { version: info.version });
    return { message: `새 버전 ${info.version}을 받았어요. 다시 시작하면 적용돼요.` };
  } catch (e) {
    return { message: '업데이트 확인 실패: ' + e.message };
  }
}
ipcMain.handle('update:check', () => checkUpdate());
ipcMain.handle('app:restart', () => { app.relaunch(); app.exit(0); });

// ─── 시작 ───────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    sendFiles(argv.filter(a => /\.pdf$/i.test(a)));
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    serveApp();
    buildMenu();
    createWindow();
    sendFiles(process.argv.slice(1).filter(a => /\.pdf$/i.test(a)));
    setTimeout(checkUpdate, 8000);
    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
