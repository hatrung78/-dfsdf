// Cất các file của app vào máy để mở được khi mạng chậm hoặc mất mạng.
// Sửa file nào thì tăng số phiên bản ở đây và BUILD trong app.js, nếu không máy vẫn dùng bản cũ.
const CACHE = 'chat-claude-3';
const FILES = ['./', 'styles.css', 'store.js', 'files.js', 'memory.js', 'compact.js', 'claude.js', 'app.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('chat-claude-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Chỉ đụng tới file của chính app. Yêu cầu gửi tới Claude (khác địa chỉ, và là POST) đi thẳng, không qua đây.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const scope = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scope)) return;
  const isApp = url.pathname === scope || url.pathname === scope + 'index.html';
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = e.request.mode === 'navigate' && isApp ? await cache.match('./') : await cache.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(e.request); } catch (err) {
      return (e.request.mode === 'navigate' && await cache.match('./')) || Response.error();
    }
  })());
});
