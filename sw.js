/* 차계부 서비스 워커 — 앱 파일을 캐시해서 인터넷 없이도 열리게 합니다.
   기록 데이터는 IndexedDB에 있으므로 여기서는 다루지 않습니다.
   앱 파일을 고친 뒤에는 VERSION 숫자를 올려야 사용자 기기에 새 버전이 적용됩니다. */
const VERSION = 'v11';
const CACHE = `garage-log-${VERSION}`;
const FILES = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './config.js',
  './localpay.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))) // 브라우저 캐시를 거치지 않고 새로 받음
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('garage-log-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 동기화(Supabase)·주유소 검색 등 외부 요청은 그대로 통과

  // 페이지 이동: ?tab=fuel 같은 주소도 캐시된 index.html로
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((hit) => hit || fetch(req))
    );
    return;
  }

  // 앱 파일: 캐시 우선, 없으면 네트워크
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
