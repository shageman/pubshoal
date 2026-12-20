// The private app's client: tabs, "new since your last visit" per tab, the webmentions
// badge, push notifications and the service worker. The badge and notifications
// are for webmentions only; every tab shows its unread count in the tab bar.
(function () {
  'use strict';
  var TABS = ['timeline', 'webmentions', 'following', 'followers', 'posts'];

  function tabFromHash(hash) {
    var name = String(hash || '').replace(/^#/, '');
    return TABS.indexOf(name) >= 0 ? name : 'timeline';
  }

  // How many received times are after the last visit. No last visit: none are new.
  function countNewer(times, lastSeen) {
    if (lastSeen == null) return 0;
    return times.filter(function (t) { return t && t > lastSeen; }).length;
  }

  function newEntries(feed, lastSeen) {
    if (lastSeen == null) return [];
    return (feed.entries || []).filter(function (e) { return e.received && e.received > lastSeen; });
  }

  // Follows that are new, or whose status differs from when they were last marked read.
  // seen maps handle to status; no snapshot yet: none are changed.
  function changedFollows(follows, seen) {
    if (seen == null) return [];
    return follows.filter(function (f) { return seen[f.handle] !== f.status; });
  }

  // The starred ids with one entry starred or not.
  function toggleStar(ids, id, on) {
    var rest = ids.filter(function (other) { return other !== id; });
    return on ? rest.concat([id]) : rest;
  }

  // One tab's read state from the service and from this device. A time (timeline, webmentions,
  // followers) takes the later of the two; a Following snapshot takes the service's. push: this
  // device knows something the service doesn't (marked read offline, or from before the service
  // kept read state), so it should be sent.
  function pickRead(tab, server, local) {
    if (server == null) return { value: local == null ? null : local, push: local != null };
    if (tab !== 'following' && local != null && local > server) return { value: local, push: true };
    return { value: server, push: false };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { tabFromHash: tabFromHash, countNewer: countNewer, newEntries: newEntries, changedFollows: changedFollows, toggleStar: toggleStar, pickRead: pickRead };
    return;
  }

  var ROOT = document.body.getAttribute('data-app-root') || '/';
  var FEED = ROOT + 'feed.json';
  // The webmentions service that sends push notifications; none configured: no push.
  var PUSH_BASE = document.body.getAttribute('data-push-url') || '';

  // --- tiny IndexedDB key/value store, shared with the service worker ---
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open('wm', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('meta'); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idb(method, key, value) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var store = db.transaction('meta', method === 'get' ? 'readonly' : 'readwrite').objectStore('meta');
        var req = method === 'get' ? store.get(key) : store.put(value, key);
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  // --- read state: kept by the service, like the stars, so "Mark read" on one device counts on all
  // of them. IndexedDB keeps a copy, for offline and for the service worker's badge (it reads
  // 'lastSeen'). The requests carry the login session cookie; when they fail there is only the copy.
  var READ = ROOT + 'api/read';
  var READ_KEYS = { timeline: 'timelineLastSeen', webmentions: 'lastSeen', followers: 'followersLastSeen', following: 'followingSeen' };
  var serverRead = null; // the service's state, fetched once per page view (again when the app comes back)

  function readRequest(body) {
    return fetch(READ, {
      method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined,
      headers: { 'Content-Type': 'application/json' }
    }).then(function (r) { if (!r.ok) throw new Error('read ' + r.status); return r.json(); });
  }
  function fetchServerRead() {
    if (!serverRead) serverRead = readRequest().catch(function () { serverRead = null; return null; });
    return serverRead;
  }
  // Sends one tab's state and keeps the service's merged answer, here and in the copy.
  function pushRead(tab, value) {
    var body = {}; body[tab] = value;
    return readRequest(body).then(function (state) {
      serverRead = Promise.resolve(state);
      return idb('put', READ_KEYS[tab], state[tab]).then(function () { return state[tab]; });
    }).catch(function () { return value; });
  }
  // The tab's read state; null when nothing was ever marked read anywhere.
  function loadRead(tab) {
    return Promise.all([fetchServerRead(), idb('get', READ_KEYS[tab]).catch(function () { return undefined; })])
      .then(function (both) {
        if (!both[0]) return both[1] == null ? null : both[1]; // unreachable (or signed out): this device's copy
        var server = both[0][tab];
        var picked = pickRead(tab, server, both[1]);
        if (picked.push) return pushRead(tab, picked.value);
        if (picked.value != null && server != null) return idb('put', READ_KEYS[tab], picked.value).then(function () { return picked.value; });
        return picked.value;
      });
  }
  function saveRead(tab, value) {
    return idb('put', READ_KEYS[tab], value).then(function () { return pushRead(tab, value); });
  }

  // --- tabs ---
  var activityScroll = 0;
  function showTab(name) {
    var leaving = document.querySelector('#webmentions.active');
    if (leaving && name !== 'webmentions') activityScroll = window.scrollY;
    var panels = document.querySelectorAll('section[data-panel]');
    for (var i = 0; i < panels.length; i++) panels[i].classList.toggle('active', panels[i].id === name);
    var links = document.querySelectorAll('nav.tabs a[data-tab]');
    for (var j = 0; j < links.length; j++) {
      if (links[j].getAttribute('data-tab') === name) links[j].setAttribute('aria-current', 'page');
      else links[j].removeAttribute('aria-current');
    }
    if (name === 'webmentions' && !leaving) window.scrollTo({ top: activityScroll, behavior: 'instant' });
    fitTabLabels(); // the open tab's name is bold, so wider
  }

  function fade(scope, lastSeen) {
    var items = scope.querySelectorAll('[data-received]');
    for (var i = 0; i < items.length; i++) {
      if (items[i].tagName === 'A') continue;
      items[i].classList.toggle('seen', lastSeen != null && items[i].getAttribute('data-received') <= lastSeen);
    }
  }

  // --- timeline: lift entries newer than the last visit into Unread ---
  function initTimeline(tl) {
    return loadRead('timeline').then(function (lastSeen) {
      var latest = tl.getAttribute('data-latest') || '';
      if (lastSeen == null) return saveRead('timeline', latest);
      var list = document.getElementById('tl-unread-list');
      var entries = tl.querySelectorAll('article.timeline-entry[data-received]');
      var lifted = 0;
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].getAttribute('data-received') > lastSeen) { list.appendChild(entries[i]); lifted++; }
      }
      var older = 0;
      var weeks = tl.querySelectorAll('a.week-link[data-received]');
      for (var w = 0; w < weeks.length; w++) {
        try { older += countNewer(JSON.parse(weeks[w].getAttribute('data-received')), lastSeen); } catch (_) {}
      }
      var total = lifted + older;
      document.getElementById('tl-unread').hidden = total === 0;
      document.getElementById('tl-mark-read').hidden = total === 0;
      var note = document.getElementById('tl-unread-older');
      note.hidden = older === 0;
      note.textContent = older ? 'and ' + older + ' more unread in older weeks' : '';
      setTabCount('timeline', total);
      fade(tl, lastSeen);
    });
  }

  function markTimelineRead() {
    var tl = document.getElementById('timeline');
    return saveRead('timeline', (tl && tl.getAttribute('data-latest')) || new Date().toISOString())
      .then(function () { window.location.reload(); });
  }

  function setTabCount(tab, n) {
    var count = document.querySelector('nav.tabs a[data-tab="' + tab + '"] .count');
    if (count) count.textContent = n ? String(n) : '';
  }

  // A tab name wider than its box is squeezed horizontally to fit rather than cut off.
  // Also tells the CSS how tall the tabs are, so the Social toolbar sticks just below them.
  function fitTabLabels() {
    var nav = document.querySelector('nav.tabs');
    if (nav) document.documentElement.style.setProperty('--tabs-height', nav.offsetHeight + 'px');
    var labels = document.querySelectorAll('nav.tabs .label');
    for (var i = 0; i < labels.length; i++) {
      var label = labels[i];
      var box = label.parentNode;
      var style = getComputedStyle(box);
      label.style.transform = '';
      var room = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      var width = label.scrollWidth;
      if (width > room && room > 0) label.style.transform = 'scaleX(' + (room / width).toFixed(3) + ')';
    }
  }

  // --- stars: kept by the activitypub service, so they sync across devices and outlive pruning ---
  var STARS = ROOT + 'api/stars';

  function starRequest(body) {
    var headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(STARS, { method: body ? 'POST' : 'GET', headers: headers, credentials: 'same-origin', cache: 'no-store', body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }

  function showStarIds(ids) {
    var entries = document.querySelectorAll('article.timeline-entry[data-id]');
    for (var i = 0; i < entries.length; i++) {
      var on = ids.indexOf(entries[i].getAttribute('data-id')) >= 0;
      entries[i].classList.toggle('starred', on);
      var button = entries[i].querySelector('button.star');
      if (!button) continue;
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      button.title = on ? 'Unstar' : 'Star';
      button.textContent = on ? '★' : '☆';
    }
  }
  function pageStarIds() {
    var entries = document.querySelectorAll('article.timeline-entry.starred[data-id]');
    var ids = [];
    for (var i = 0; i < entries.length; i++) ids.push(entries[i].getAttribute('data-id'));
    return ids;
  }

  // The page shows the stars as of when it was rendered; this brings in what was starred since, anywhere.
  function initStars() {
    starRequest().then(function (res) { showStarIds(res.ids || []); }).catch(function () {});
    document.addEventListener('click', function (e) {
      var button = e.target.closest('button.star[data-star]');
      if (!button) return;
      var id = button.getAttribute('data-star');
      var was = button.getAttribute('aria-pressed') === 'true';
      var before = pageStarIds();
      showStarIds(toggleStar(before, id, !was)); // at once; undone if the service refuses
      starRequest({ id: id, starred: !was })
        .then(function (res) { showStarIds(res.ids || []); })
        .catch(function () {
          showStarIds(before);
          button.title = 'Could not ' + (was ? 'unstar' : 'star') + ' this post';
        });
    });
  }

  // "Starred only" hides everything else on the Social tab (app.css); remembered per device.
  function initStarredFilter(tl, box) {
    function apply() { tl.classList.toggle('starred-only', box.checked); }
    box.addEventListener('change', function () {
      apply();
      idb('put', 'timelineStarredOnly', box.checked).catch(function () {});
    });
    return idb('get', 'timelineStarredOnly').then(function (on) { box.checked = on === true; apply(); });
  }

  // --- webmentions: banner, fading, the tab count and the badge ---
  function setBadge(n) {
    try {
      if (n > 0 && navigator.setAppBadge) navigator.setAppBadge(n);
      else if (navigator.clearAppBadge) navigator.clearAppBadge();
    } catch (_) {}
  }

  function initActivity() {
    var pages = document.getElementById('wm-pages');
    if (!pages) return;
    var more = document.getElementById('wm-more');
    var status = document.getElementById('wm-status');
    var latest = document.getElementById('wm-latest');
    latest.addEventListener('click', function () { window.location.reload(); });
    var seen = new Set();
    var observer;
    var virtual;
    async function request(cursor) {
      var response = await fetch(ROOT + 'api/activity?cursor=' + encodeURIComponent(cursor), { cache: 'no-store', redirect: 'error' });
      if (!response.ok) throw new Error('activity');
      return response.json();
    }
    function render(page, html) {
      // Only the authenticated server's escaped ActivityItems fragment goes here.
      page.innerHTML = html;
      page.style.height = '';
      loadRead('webmentions').then(function (read) { fade(page, read); }).catch(function () {});
    }
    async function restore(page) {
      if (page.dataset.loading) return;
      page.dataset.loading = 'true';
      try {
        render(page, (await request(page.dataset.cursor)).html);
        delete page.dataset.empty;
      } catch (_) {
        var retry = document.createElement('button');
        retry.className = 'btn';
        retry.textContent = 'Retry loading activity';
        retry.onclick = function () { restore(page); };
        page.replaceChildren(retry);
      } finally { delete page.dataset.loading; }
    }
    async function load() {
      var cursor = more.dataset.cursor;
      if (!cursor || more.disabled || seen.has(cursor)) return;
      more.disabled = true;
      if (observer) observer.unobserve(more);
      status.textContent = 'Loading activity…';
      try {
        var result = await request(cursor);
        if (result.next && (result.next === cursor || seen.has(result.next))) throw new Error('cursor');
        var page = document.createElement('div');
        page.className = 'wm-page';
        page.dataset.cursor = cursor;
        render(page, result.html);
        seen.add(cursor);
        if (page.childElementCount) {
          pages.appendChild(page);
          if (virtual) virtual.observe(page);
        }
        more.dataset.cursor = result.next || '';
        more.hidden = !result.next;
        more.textContent = 'Load more';
        status.textContent = result.next ? '' : 'End of activity';
        if (observer && result.next) observer.observe(more);
      } catch (_) {
        status.textContent = 'Could not load activity.';
        more.textContent = 'Retry';
      } finally { more.disabled = false; }
    }
    more.addEventListener('click', load);
    if ('IntersectionObserver' in window) {
      // Keep a measured spacer outside the viewport and refetch on return.
      // The first page stays mounted so refreshes never move the starting point.
      virtual = new IntersectionObserver(function (changes) {
        changes.forEach(function (change) {
          var page = change.target;
          if (change.isIntersecting && page.dataset.empty) restore(page);
          else if (!change.isIntersecting && !page.dataset.empty && !page.contains(document.activeElement)
              && change.boundingClientRect.height > 0) {
            page.style.height = change.boundingClientRect.height + 'px';
            page.dataset.empty = 'true';
            page.replaceChildren();
          }
        });
      }, { rootMargin: '1200px 0px' });
      observer = new IntersectionObserver(function (changes) {
        if (changes.some(function (c) { return c.isIntersecting; })) load();
      }, { rootMargin: '500px 0px' });
      if (!more.hidden) observer.observe(more);
    }
    setInterval(function () {
      if (!document.hidden && document.querySelector('#webmentions.active')) refreshWebmentions();
    }, 60000);
  }

  function refreshWebmentions() {
    var panel = document.getElementById('webmentions');
    if (!panel) return Promise.resolve();
    return fetch(FEED, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('feed'); return r.json(); })
      .then(function (feed) {
        return loadRead('webmentions').then(function (lastSeen) {
          var banner = document.getElementById('wm-new-banner');
          var pages = document.getElementById('wm-pages');
          if (!banner || !pages) return;
          var latest = document.getElementById('wm-latest');
          var added = newEntries(feed, pages.dataset.latest).length;
          latest.hidden = !added;
          latest.textContent = 'Show ' + added + ' new interaction' + (added === 1 ? '' : 's');
          if (lastSeen == null) {
            return saveRead('webmentions', feed.latest || '').then(function () { fade(panel, feed.latest || ''); setBadge(0); setTabCount('webmentions', 0); });
          }
          var fresh = newEntries(feed, lastSeen).length;
          banner.setAttribute('data-latest', feed.latest || '');
          document.getElementById('wm-new-text').textContent = fresh + ' new since your last visit';
          banner.hidden = fresh === 0;
          fade(panel, lastSeen);
          setBadge(fresh);
          setTabCount('webmentions', fresh);
        });
      })
      .catch(function () {});
  }

  function markWebmentionsRead() {
    var banner = document.getElementById('wm-new-banner');
    var latest = (banner && banner.getAttribute('data-latest')) || new Date().toISOString();
    return saveRead('webmentions', latest).then(function (read) {
      if (banner) banner.hidden = true;
      fade(document.getElementById('webmentions'), read);
      setBadge(0);
      setTabCount('webmentions', 0);
    });
  }

  // --- following: follows that are new or changed status since the last "Mark read" ---
  function currentFollows(panel) {
    var rows = panel.querySelectorAll('tr[data-follow]');
    var out = [];
    for (var i = 0; i < rows.length; i++) out.push({ handle: rows[i].getAttribute('data-follow'), status: rows[i].getAttribute('data-status'), row: rows[i] });
    return out;
  }
  function snapshot(follows) {
    var seen = {};
    follows.forEach(function (f) { seen[f.handle] = f.status; });
    return seen;
  }
  function showFollowing(panel, seen) {
    var follows = currentFollows(panel);
    var changed = changedFollows(follows, seen);
    follows.forEach(function (f) { f.row.classList.toggle('seen', changed.indexOf(f) < 0); });
    var banner = document.getElementById('fo-new-banner');
    if (banner) {
      document.getElementById('fo-new-text').textContent = changed.length + (changed.length === 1 ? ' follow' : ' follows') + ' new or changed since your last visit';
      banner.hidden = changed.length === 0;
    }
    setTabCount('following', changed.length);
  }
  function initFollowing(panel) {
    return loadRead('following').then(function (seen) {
      if (seen == null) return saveRead('following', snapshot(currentFollows(panel)));
      showFollowing(panel, seen);
    });
  }
  function markFollowingRead() {
    var panel = document.getElementById('following');
    if (!panel) return Promise.resolve();
    var seen = snapshot(currentFollows(panel));
    return saveRead('following', seen).then(function (read) { showFollowing(panel, read); });
  }

  // --- followers: who followed since the last "Mark read" ---
  function initFollowers(panel) {
    return loadRead('followers').then(function (lastSeen) {
      var latest = panel.getAttribute('data-latest') || '';
      if (lastSeen == null) return saveRead('followers', latest);
      var rows = panel.querySelectorAll('[data-received]');
      var times = [];
      for (var i = 0; i < rows.length; i++) times.push(rows[i].getAttribute('data-received'));
      var fresh = countNewer(times, lastSeen);
      var banner = document.getElementById('fl-new-banner');
      if (banner) {
        document.getElementById('fl-new-text').textContent = fresh + (fresh === 1 ? ' new follower' : ' new followers') + ' since your last visit';
        banner.hidden = fresh === 0;
      }
      setTabCount('followers', fresh);
      fade(panel, lastSeen);
    });
  }

  function markFollowersRead() {
    var panel = document.getElementById('followers');
    var latest = (panel && panel.getAttribute('data-latest')) || new Date().toISOString();
    return saveRead('followers', latest).then(function (read) {
      var banner = document.getElementById('fl-new-banner');
      if (banner) banner.hidden = true;
      if (panel) fade(panel, read);
      setTabCount('followers', 0);
    });
  }

  // --- push notifications (webmentions only) ---
  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - base64String.length % 4) % 4);
    var raw = atob((base64String + padding).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function reflectPushState(btn, reg) {
    reg.pushManager.getSubscription().then(function (sub) {
      btn.hidden = false;
      btn.textContent = sub ? 'Disable notifications' : 'Enable notifications';
      btn.setAttribute('data-subscribed', sub ? '1' : '');
    });
  }
  function enablePush(reg) {
    return Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') return null;
      return fetch(PUSH_BASE + '/vapid-public-key').then(function (r) { return r.text(); })
        .then(function (key) { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) }); })
        .then(function (sub) {
          return fetch(ROOT + 'api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) })
            .then(function (r) {
              if (!r.ok) throw new Error('Registration failed');
              return sub;
            });
        });
    });
  }
  function disablePush(reg) {
    return reg.pushManager.getSubscription().then(function (sub) {
      if (!sub) return null;
      return fetch(ROOT + 'api/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) })
        .then(function (r) {
          if (!r.ok) throw new Error('Removal failed');
          return sub.unsubscribe();
        });
    });
  }

  // --- pull to refresh: the home-screen app has no browser reload ---
  function initPullToRefresh() {
    var indicator = document.getElementById('ptr-indicator');
    if (!indicator) return;
    var startY = null, ready = false;
    function show(text) { indicator.textContent = text; indicator.hidden = false; }
    function reset() { startY = null; ready = false; indicator.hidden = true; }
    document.addEventListener('touchstart', function (e) { if (window.scrollY <= 0) startY = e.touches[0].clientY; }, { passive: true });
    document.addEventListener('touchmove', function (e) {
      if (startY === null) return;
      var dy = e.touches[0].clientY - startY;
      ready = dy >= 80;
      if (dy <= 0) indicator.hidden = true; else show(ready ? '↑ Release to refresh' : '↓ Pull to refresh');
    }, { passive: true });
    document.addEventListener('touchend', function () {
      if (startY === null) return;
      if (ready) { show('Refreshing…'); startY = null; window.location.reload(); } else reset();
    });
    document.addEventListener('touchcancel', reset);
  }

  // Posts tab: copy a post's public URL, for pasting into a message or another post.
  function copyPostLink(e) {
    var button = e.target.closest('button[data-copy]');
    if (!button || !navigator.clipboard) return;
    navigator.clipboard.writeText(button.getAttribute('data-copy')).then(function () {
      button.textContent = 'Copied';
      setTimeout(function () { button.textContent = 'Copy link'; }, 1500);
    }).catch(function () {});
  }

  function init() {
    document.documentElement.classList.add('js');
    if (document.querySelector('nav.tabs')) {
      showTab(tabFromHash(window.location.hash));
      window.addEventListener('resize', fitTabLabels);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitTabLabels);
      window.addEventListener('hashchange', function () { showTab(tabFromHash(window.location.hash)); });
      // A switched-to tab starts at its top. pushState instead of following the link, because the
      // browser would otherwise scroll to the section's anchor after the tab is shown.
      document.querySelector('nav.tabs').addEventListener('click', function (e) {
        var link = e.target.closest('a[data-tab]');
        if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        var name = link.getAttribute('data-tab');
        if ('#' + name !== window.location.hash) history.pushState(null, '', '#' + name);
        showTab(name);
        if (name !== 'webmentions') window.scrollTo({ top: 0, behavior: 'instant' }); // the site's smooth scrolling would crawl back up
      });
    }
    var tl = document.getElementById('timeline');
    if (tl) initTimeline(tl).catch(function () {});
    var week = document.getElementById('timeline-week');
    if (week) loadRead('timeline').then(function (s) { fade(week, s); }).catch(function () {});
    var tlMark = document.getElementById('tl-mark-read');
    if (tlMark) tlMark.addEventListener('click', markTimelineRead);
    initStars();
    var starredOnly = document.getElementById('tl-starred-only');
    if (tl && starredOnly) initStarredFilter(tl, starredOnly).catch(function () {});
    var following = document.getElementById('following');
    if (following) initFollowing(following).catch(function () {});
    var foMark = document.getElementById('fo-mark-read');
    if (foMark) foMark.addEventListener('click', markFollowingRead);
    var followers = document.getElementById('followers');
    if (followers) initFollowers(followers).catch(function () {});
    var flMark = document.getElementById('fl-mark-read');
    if (flMark) flMark.addEventListener('click', markFollowersRead);
    var posts = document.getElementById('posts');
    if (posts) posts.addEventListener('click', copyPostLink);
    initActivity();
    var wmMark = document.getElementById('wm-mark-read');
    if (wmMark) wmMark.addEventListener('click', markWebmentionsRead);
    refreshWebmentions();
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      serverRead = null; // another device may have marked something read meanwhile
      refreshWebmentions();
    });
    initPullToRefresh();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register(ROOT + 'sw.js', { scope: ROOT }).then(function (reg) {
        // Progressive enhancement: ~6h background refresh on supporting browsers.
        if ('periodicSync' in reg && navigator.permissions) {
          navigator.permissions.query({ name: 'periodic-background-sync' }).then(function (status) {
            if (status.state === 'granted') reg.periodicSync.register('wm-refresh', { minInterval: 6 * 60 * 60 * 1000 }).catch(function () {});
          }).catch(function () {});
        }
        var pushBtn = document.getElementById('wm-enable-push');
        if (PUSH_BASE && pushBtn && 'PushManager' in window && 'Notification' in window) {
          reflectPushState(pushBtn, reg);
          pushBtn.addEventListener('click', function () {
            var action = pushBtn.getAttribute('data-subscribed') ? disablePush(reg) : enablePush(reg);
            action.then(function () { reflectPushState(pushBtn, reg); }).catch(function () {
              pushBtn.textContent = 'Notification update failed — retry';
            });
          });
        }
      }).catch(function () {});
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
