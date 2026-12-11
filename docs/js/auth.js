// 구글 로그인
// - 맥 앱: 메인 프로세스(electron/main.js)가 시스템 브라우저로 로그인하고 토큰을 안전하게 보관
// - 웹(아이패드·휴대폰): Google Identity Services 토큰 방식
import { CONFIG } from './config.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email profile';
const desktop = window.readnoteDesktop || null;
const LS_KEY = 'readnote.auth';

let tokenClient = null;
let desktopAccount = null;
let gisLoading = null;
let pending = null;
const listeners = new Set();

function readLS() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { return null; }
}
function writeLS(v) {
  if (v) localStorage.setItem(LS_KEY, JSON.stringify(v));
  else localStorage.removeItem(LS_KEY);
}

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoading) return gisLoading;
  gisLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { gisLoading = null; reject(new Error('구글 로그인 스크립트를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.')); };
    document.head.appendChild(s);
  });
  return gisLoading;
}

async function ensureTokenClient() {
  await loadGis();
  if (tokenClient) return tokenClient;
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.googleWebClientId,
    scope: SCOPE,
    callback: () => {},
  });
  return tokenClient;
}

function requestWebToken(prompt) {
  return new Promise(async (resolve, reject) => {
    const tc = await ensureTokenClient().catch(reject);
    if (!tc) return;
    const saved = readLS();
    tc.callback = async resp => {
      if (resp.error) return reject(new Error(resp.error_description || resp.error));
      const auth = {
        token: resp.access_token,
        expiresAt: Date.now() + (Number(resp.expires_in || 3600) - 120) * 1000,
        email: saved?.email || '',
        name: saved?.name || '',
      };
      try {
        const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + auth.token } });
        if (r.ok) { const u = await r.json(); auth.email = u.email || auth.email; auth.name = u.name || auth.name; }
      } catch {}
      writeLS(auth);
      resolve(auth);
    };
    tc.error_callback = err => reject(new Error(err?.message || err?.type || '로그인이 취소됐어요.'));
    tc.requestAccessToken({ prompt, login_hint: saved?.email || undefined });
  });
}

function emit() { for (const fn of listeners) fn(auth.account()); }

export const auth = {
  isDesktop: !!desktop,
  configured: desktop ? true : !CONFIG.googleWebClientId.startsWith('YOUR_'),

  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  // 로그인된 계정 정보 (없으면 null)
  account() {
    if (desktop) return desktopAccount || null;
    const a = readLS();
    return a?.email ? { email: a.email, name: a.name } : null;
  },

  async init() {
    if (desktop) {
      desktopAccount = await desktop.getAccount();
      emit();
    }
  },

  async login() {
    if (desktop) {
      try { desktopAccount = await desktop.login(); }
      catch (e) { throw new Error(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
      emit();
      return desktopAccount;
    }
    const a = await requestWebToken(readLS()?.email ? '' : 'consent');
    emit();
    return { email: a.email, name: a.name };
  },

  async logout() {
    if (desktop) {
      await desktop.logout();
      desktopAccount = null;
    } else {
      const a = readLS();
      if (a?.token && window.google?.accounts?.oauth2) {
        try { window.google.accounts.oauth2.revoke(a.token, () => {}); } catch {}
      }
      writeLS(null);
    }
    emit();
  },

  // 유효한 액세스 토큰. interactive=false면 사용자 동작 없이 가능한 경우만 시도
  async getToken({ interactive = false, forceRefresh = false } = {}) {
    if (desktop) return desktop.getToken(forceRefresh);
    const a = readLS();
    if (!a?.email) return null;
    if (!forceRefresh && a.token && a.expiresAt > Date.now()) return a.token;
    if (pending) return pending;
    // 토큰 만료: 조용히 재발급 시도 (팝업이 막히면 실패 → '다시 연결' 버튼 표시)
    pending = requestWebToken(interactive ? '' : 'none')
      .then(r => r.token)
      .catch(() => null)
      .finally(() => { pending = null; });
    return pending;
  },

  needsReconnect() {
    if (desktop) return false;
    const a = readLS();
    return !!(a?.email && !(a.token && a.expiresAt > Date.now()));
  },
};
