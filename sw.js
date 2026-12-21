/**
 * 태안과 재고·유통기한 관리 PWA Service Worker (sw.js)
 * - 앱 셸 정적 자산 캐시 (Network-First: GitHub Pages 업데이트 즉시 반영 + 오프라인 폴백)
 * - Firestore / Gemini AI / 외부 API 요청은 간섭 없이 통과
 */
const CACHE_NAME = 'tae-eye-inv-v2.1-pwa1';

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './js/firebase-config.js',
  './js/seed-data.js',
  './js/gs1-parser.js',
  './js/db.js',
  './js/scanner.js',
  './js/ai-vision.js',
  './js/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 외부 도메인(Firestore, Gemini API, CDN)은 서비스 워커가 가로채지 않고 바로 통과
  if (url.origin !== self.location.origin) return;

  // 페이지 네비게이션 및 동일 출처 정적 파일: Network-First 전략
  event.respondWith(
    fetch(req)
      .then((networkResp) => {
        if (networkResp && networkResp.status === 200 && networkResp.type === 'basic') {
          const cloned = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, cloned)).catch(() => {});
        }
        return networkResp;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === 'navigate') return caches.match('./index.html');
          return new Response('오프라인 상태입니다.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        })
      )
  );
});
