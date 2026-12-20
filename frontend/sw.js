/**
 * SunoPDF Service Worker — Network-First for app files, offline fallback for shell.
 * Never caches TTS MP3 streams blindly so audio stays fresh and low-memory.
 */
const CACHE_NAME = 'sunopdf-v2.20';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './storage.js',
  './pdf-engine.js',
  './tts.js',
  './app.js',
  './pdfjs-loader.mjs',
  './manifest.json',
  './privacy.html',
  './vendor/pdfjs/pdf.min.mjs',
  './vendor/pdfjs/pdf.worker.min.mjs',
  './vendor/tesseract/tesseract.min.js',
  './vendor/tesseract/worker.min.js',
  './vendor/tesseract/tesseract-core-lstm.wasm.js',
  './vendor/tesseract/tesseract-core-lstm.wasm',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Skip TTS audio endpoints
  if (url.pathname.includes('/tts')) {
    return;
  }

  // Only handle same-origin app assets with Network-First
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});
