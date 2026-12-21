// Service worker for the private app. It is served from the app's own root, so
// everything is derived from where it was loaded instead of written down here.
const ROOT = new URL('./', self.location).pathname;
// The Activity tab's feed of webmentions. Not part of the precached shell: until it exists the
// request just fails and the background refresh does nothing.
const FEED = ROOT + 'feed.json';
// A new name drops what older versions kept (activate deletes every other cache). app-v2 and before also
// kept the app's pages, with the owner's private data; renaming removes them from every device.
const CACHE = 'app-v3';
const ICON = ROOT + 'static/icons/icon-192.png';
const MANIFEST = ROOT + 'manifest.webmanifest';
// Only files that are the same for everyone: the app's code, style, icons and manifest. Never a page,
// the API or the feed, which hold the owner's private data and would outlive the session on the device.
const SHELL = [ROOT + 'static/pwa.js', ROOT + 'static/app.css', ICON, MANIFEST];
function isStatic(url) {
  return url.pathname.startsWith(ROOT + 'static/') || url.pathname === MANIFEST;
}

// Only a plain 200 for a static file from this origin is worth keeping: not a redirect (a signed-out
// visit lands on the login page), not an error.
function cacheable(url, res) {
  return isStatic(url) && res.status === 200 && !res.redirected && res.type === 'basic';
}
// Counts sign-outs. A response that began before one is not kept.
let signOuts = 0;
function remember(request, res, startedAt) {
  if (!cacheable(new URL(request.url), res)) return Promise.resolve();
  return caches.open(CACHE).then((cache) => (startedAt === signOuts ? cache.put(request, res.clone()) : undefined));
}

// What a page load gets when the network fails: built here, so it holds nothing of the owner's.
function offlinePage() {
  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Offline</title>'
    + '<link rel="stylesheet" href="' + ROOT + 'static/app.css"></head><body><div class="main"><div class="container">'
    + '<h1>Offline</h1><p class="meta">The app needs a connection. <a href="' + ROOT + '">Try again</a></p>'
    + '</div></div></body></html>';
  return new Response(html, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all(SHELL.map((u) => {
      const request = new Request(u, { cache: 'reload' });
      const startedAt = signOuts;
      return fetch(request).then((res) => remember(request, res, startedAt)).catch(() => {});
    })).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Signing out ends this device's notifications: the browser drops its subscription, so the push service
// refuses further pushes (and the webmentions service deletes the subscription when it gets that 404/410),
// and the service is told directly too, which succeeds whenever it gets there before the session cookie is
// gone. Neither waits for the other, and a failure of either changes nothing for the sign-out.
function unsubscribePush() {
  const push = self.registration.pushManager;
  if (!push) return Promise.resolve();
  return push.getSubscription().then((sub) => {
    if (!sub) return undefined;
    const tellService = fetch(ROOT + 'api/unsubscribe', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    });
    return Promise.allSettled([tellService, sub.unsubscribe()]);
  }).catch(() => {});
}

// Signing out forgets what this device kept of the app and stops its notifications. The form post itself
// goes through untouched.
// (Clear-Site-Data's "cache" would not reach the Cache Storage, and "storage" would wipe the whole origin.)
// Static files: network first, the cached copy offline. Page loads: the network only, and a page saying
// so when it fails. Everything else (the API, the feed) is never answered from here.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(ROOT)) return;
  if (event.request.method === 'POST' && url.pathname === ROOT + 'logout') {
    signOuts++;
    event.waitUntil(Promise.all([caches.delete(CACHE), unsubscribePush()]));
    return;
  }
  if (event.request.method !== 'GET') return;
  if (isStatic(url)) {
    const startedAt = signOuts;
    event.respondWith(
      fetch(event.request)
        .then((res) => { remember(event.request, res, startedAt).catch(() => {}); return res; })
        .catch(() => caches.match(event.request).then((m) => m || Response.error()))
    );
    return;
  }
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => offlinePage()));
  }
});

// Periodic background refresh (~6h) — Android/Chrome installed PWAs only.
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'wm-refresh') event.waitUntil(refreshAndNotify());
});

// Web push from the webmentions service: {title, body, url, tag}.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  if (data && (data.title || data.body)) {
    event.waitUntil(self.registration.showNotification(data.title || 'New activity', {
      body: data.body || '', icon: ICON, badge: ICON, tag: data.tag || 'wm-new', renotify: true,
      data: { url: data.url || ROOT + '#webmentions' },
    }));
  } else {
    event.waitUntil(refreshAndNotify());
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || ROOT + '#webmentions';
  event.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((list) => {
      for (const c of list) {
        if (new URL(c.url).pathname.startsWith(ROOT) && 'navigate' in c) return c.navigate(target).then((w) => w && w.focus());
      }
      return self.clients.openWindow(target);
    })
  );
});

// The badge counts new webmentions only; the timeline never notifies.
async function refreshAndNotify() {
  try {
    const res = await fetch(FEED, { cache: 'no-store' });
    // Unavailable (or signed out): leave the badge as it is rather than clearing it.
    if (!res.ok) return;
    const feed = await res.json();
    const lastSeen = (await idbGet('lastSeen')) || '';
    const fresh = (feed.entries || []).filter((e) => e.received && e.received > lastSeen);
    if (self.registration.setAppBadge) {
      if (fresh.length > 0) await self.registration.setAppBadge(fresh.length);
      else if (self.registration.clearAppBadge) await self.registration.clearAppBadge();
    }
    if (fresh.length > 0 && self.registration.showNotification) {
      const n = fresh.length;
      await self.registration.showNotification(`${n} new webmention${n > 1 ? 's' : ''}`, {
        body: fresh.slice(0, 3).map((e) => `${e.author} ${e.action} “${e.post}”`).join('\n'),
        icon: ICON, badge: ICON, tag: 'wm-new', renotify: true, data: { url: ROOT + '#webmentions' },
      });
    }
  } catch (_) {}
}

// The key/value store shared with the page (db: wm, store: meta).
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('wm', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('meta');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('meta', 'readonly').objectStore('meta').get(key);
    tx.onsuccess = () => resolve(tx.result);
    tx.onerror = () => reject(tx.error);
  });
}
