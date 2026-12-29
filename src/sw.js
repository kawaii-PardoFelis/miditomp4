// ---------------------------------------------------------------
// Service Worker（PWA・自動アプデ・オフライン対応）
// ---------------------------------------------------------------
// .github/scripts/build_pages.py が GitHub Pages 配信時に SW_VERSION と PRECACHE_FILES を自動更新する。
// ブランチ直置き配信や localhost でもそのまま動く（Network-First + cache: 'no-cache'）。

const SW_VERSION = 'dev';
const APP_CACHE = `miditomp4-app-${SW_VERSION}`;
const CDN_CACHE = 'miditomp4-cdn-v1';
const CDN_ORIGINS = new Set(['https://esm.sh', 'https://cdn.jsdelivr.net']);

const PRECACHE_FILES = [
  './',
  './index.html',
  './miditomp4.html',
  './style.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/audio.js',
  './js/ease-editor.js',
  './js/ease-graph.js',
  './js/easing.js',
  './js/effects.js',
  './js/encode-recorder.js',
  './js/encode-webcodecs.js',
  './js/extract.js',
  './js/flow.js',
  './js/main.js',
  './js/mix.js',
  './js/modes.js',
  './js/notes.js',
  './js/pianoroll.js',
  './js/pwa.js',
  './js/range.js',
  './js/rife.js',
  './js/scrub.js',
  './js/settings.js',
  './js/state.js',
  './js/tabs.js',
  './js/util.js',
  './js/vendor.js',
];

function absUrl(path) {
  return new URL(path, self.registration.scope).href;
}

// Safari はリダイレクト済みの Response を navigate にそのまま返すと失敗するため包み直す
async function cleanResponse(res) {
  if (!res.redirected) return res;
  const buf = await res.arrayBuffer();
  return new Response(buf, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.all(PRECACHE_FILES.map(async (path) => {
      try {
        const url = absUrl(path);
        const res = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' });
        if (res.ok) {
          const clean = await cleanResponse(res);
          await cache.put(url, clean);
        }
      } catch (_) {
        // 個別ファイルの先読み失敗でインストール全体を止めない
      }
    }));
    // 初回インストール時は即座に有効化する（更新時はページ側の判断で SKIP_WAITING を送る）
    if (!self.registration.active) {
      await self.skipWaiting();
    }
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('miditomp4-app-') && k !== APP_CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  const reply = (msg) => event.ports?.[0]?.postMessage(msg);

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'GET_VERSION') {
    reply({ version: SW_VERSION });
  } else if (data.type === 'CLEAR_APP_CACHE') {
    event.waitUntil(
      caches.delete(APP_CACHE).then(() => reply({ ok: true })).catch(() => reply({ ok: false }))
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;

  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // 同一オリジンのアプリ本体: Network-First（常に最新を確認し、オフライン時はキャッシュ）
  if (url.origin === self.location.origin) {
    // sw.js 自体はキャッシュせずブラウザの更新確認に任せる
    if (url.pathname.endsWith('/sw.js')) return;

    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE);
      try {
        const net = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
        if (net.ok) {
          const clean = await cleanResponse(net);
          cache.put(req.url, clean.clone()).catch(() => {});
          return clean;
        }
        return net;
      } catch (_) {
        const cached = await cache.match(req.url)
          || await caches.match(req, { ignoreSearch: true })
          || (req.mode === 'navigate' ? await caches.match(absUrl('./miditomp4.html')) : null);
        if (cached) return cached;
        return new Response('オフラインのため読み込めませんでした。', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }

  // 外部 CDN（esm.sh / jsDelivr）: Cache-First（オフライン動作と起動高速化）
  if (CDN_ORIGINS.has(url.origin)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const cached = await cache.match(req);
      if (cached) return cached;
      const net = await fetch(req);
      if (net.ok || net.type === 'opaque') {
        cache.put(req, net.clone()).catch(() => {});
      }
      return net;
    })());
  }
});
