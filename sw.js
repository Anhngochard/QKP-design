// Forces every same-origin request to always revalidate with the network instead of
// trusting the browser's HTTP cache. Without this, GitHub Pages' ~10 min CDN cache
// combined with normal browser caching means users can be stuck on stale JS/CSS for
// a while after every deploy, even with a normal refresh.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || event.request.method !== 'GET') return;
  // GitHub Pages' CDN also keeps its own copy for ~10 minutes, which `cache: 'reload'`
  // cannot bypass: right after a deploy a reload could still receive the old file.
  // A query string the CDN has not seen makes it fetch the current file. The value
  // changes once a minute, so requests within the same minute still share one copy.
  if (url.pathname.endsWith('/sw.js')) return;
  url.searchParams.set('_fresh', Math.floor(Date.now() / 60_000));
  event.respondWith(
    fetch(url.href, { cache: 'reload', credentials: 'same-origin' })
      .catch(() => fetch(event.request, { cache: 'reload' })),
  );
});
