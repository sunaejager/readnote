// 오프라인용 캐시. 앱을 고칠 때마다 VERSION 숫자를 올려 주세요 (tools/build.mjs가 자동으로 바꿔요)
const VERSION = 'readnote-1.0.0-mxigtxd9';
const CORE = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/auth.js', 'js/config.js', 'js/db.js', 'js/icons.js', 'js/ink.js', 'js/pdf.js', 'js/reader.js', 'js/sync.js', 'js/ui.js',
  'lib/pdfjs/pdf.min.mjs', 'lib/pdfjs/pdf.worker.min.mjs',
  'icons/icon-192.png', 'icons/icon-180.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // 앱 파일: 캐시 우선, cMap·폰트 등은 처음 쓸 때 캐시에 저장
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok && url.pathname.includes('/lib/pdfjs/')) {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(e.request, copy));
      }
      return res;
    }))
  );
});
