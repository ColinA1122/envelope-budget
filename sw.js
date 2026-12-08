// Envelope Budget service worker: lets the app open offline and install as an app.
const V = 'envelope-v10';
const SHELL = ['./', './index.html', './styles.css', './app.js', './engine.js', './categorize.js', './simplefin.js', './recurring.js', './plaid.js', './manifest.webmanifest', './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  const put = (req, res) => { const c = res.clone(); caches.open(V).then(x => x.put(req, c)); return res; };
  if (u.origin === location.origin) {
    // App files: always ask the server for the newest copy (no 10-minute browser cache), saved copy when offline.
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => put(e.request, r))
      .catch(() => caches.match(e.request).then(r => r || caches.match('./'))));
  } else if (u.hostname === 'www.gstatic.com' || u.hostname === 'fonts.gstatic.com' || u.hostname === 'fonts.googleapis.com') {
    // Firebase SDK and fonts: versioned, so cached copy first.
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => put(e.request, res))));
  }
});

// phone notifications sent by the Plaid helper (new transactions)
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json() } catch (x) { d = { body: e.data ? e.data.text() : '' } }
  e.waitUntil(self.registration.showNotification(d.title || 'OTTO', { body: d.body || '', tag: d.tag, renotify: !!d.tag, icon: './icon-192.png', badge: './icon-192.png', data: { url: d.url || './' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.startsWith(self.registration.scope) && 'focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
