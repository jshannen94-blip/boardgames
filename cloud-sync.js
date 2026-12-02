/*!
 * cloud-sync.js: quiet cloud backup for Shannen's apps.
 * ------------------------------------------------------------------
 * Put this BEFORE the app's own script:
 *
 *   <script>
 *     window.CLOUD_SYNC = {
 *       app:  'basketlist',                 // tab name in the Google Sheet
 *       url:  'https://script.google.com/macros/s/…/exec',
 *       keys: ['basket-list-']              // localStorage keys starting with these sync
 *     };
 *   </script>
 *   <script src="cloud-sync.js"></script>
 *
 * How it works
 *   • The app keeps saving to this device exactly like before (instant, works offline).
 *   • Saves are copied to the cloud a moment later, silently.
 *   • On open (and when you come back to the tab) it checks the cloud.
 *     Newer data from another device is pulled in. The app gets a
 *     "cloudsync:changed" event; if nothing handles it, the page reloads once.
 *   • The first time a device syncs, the cloud copy wins (so a new phone
 *     never overwrites your real list with an empty one).
 *   • The sync key is typed once per device and never lives in the page's code.
 */
(function () {
  var cfg = window.CLOUD_SYNC || {};
  if (!cfg.app || !cfg.url || !cfg.keys) { console.warn('[cloud-sync] missing CLOUD_SYNC config'); return; }

  var NS = 'cloudsync:' + cfg.app + ':';
  var META = NS + 'meta';      // { key: { t: lastChange, dirty: bool } }
  var FIRST = NS + 'firstDone';
  var SECRET = 'cloudsync:secret'; // shared by every app on this site
  var ls = window.localStorage;
  var rawSet = Storage.prototype.setItem;
  var rawRemove = Storage.prototype.removeItem;
  var pushTimer = null, busy = false, pulledOnce = false;

  function watched(k) {
    if (typeof k !== 'string' || k.indexOf('cloudsync:') === 0) return false;
    for (var i = 0; i < cfg.keys.length; i++) if (k.indexOf(cfg.keys[i]) === 0) return true;
    return false;
  }
  function getMeta() { try { return JSON.parse(ls.getItem(META)) || {}; } catch (e) { return {}; } }
  function setMeta(m) { try { rawSet.call(ls, META, JSON.stringify(m)); } catch (e) {} }
  function secret() { try { return ls.getItem(SECRET) || ''; } catch (e) { return ''; } }

  // ── Watch the app's own saves ─────────────────────────────────────
  function markDirty(k) {
    var m = getMeta();
    m[k] = { t: Date.now(), dirty: true };
    setMeta(m);
    schedulePush();
  }
  Storage.prototype.setItem = function (k, v) {
    var same = this === ls && watched(k) && this.getItem(k) === String(v);
    rawSet.call(this, k, v);
    if (this === ls && watched(k) && !same) markDirty(k);
  };
  Storage.prototype.removeItem = function (k) {
    rawRemove.call(this, k);
    if (this === ls && watched(k)) markDirty(k);
  };

  // ── Talk to the Apps Script backend ───────────────────────────────
  function call(body) {
    body.secret = secret();
    body.app = cfg.app;
    return fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // keeps it a "simple" request (no CORS preflight)
      body: JSON.stringify(body),
      redirect: 'follow'
    }).then(function (r) { return r.json(); }).then(function (res) {
      if (!res || !res.ok) throw new Error(res && res.error || 'sync failed');
      return res;
    });
  }

  function localItems(onlyDirty) {
    var m = getMeta(), items = [];
    for (var i = 0; i < ls.length; i++) {
      var k = ls.key(i);
      if (!watched(k)) continue;
      if (onlyDirty && !(m[k] && m[k].dirty)) continue;
      items.push({ k: k, v: ls.getItem(k), t: (m[k] && m[k].t) || Date.now() });
    }
    // removed keys: send as empty string so other devices clear them
    Object.keys(m).forEach(function (k) {
      if (m[k].dirty && ls.getItem(k) === null && watched(k)) items.push({ k: k, v: '', t: m[k].t });
    });
    return items;
  }

  // Apply cloud data to this device; returns list of keys that changed
  function applyRemote(remote, firstTime) {
    var m = getMeta(), changed = [];
    Object.keys(remote || {}).forEach(function (k) {
      if (!watched(k)) return;
      var r = remote[k], mine = m[k];
      var cloudWins = firstTime || !mine || (!mine.dirty && r.t > (mine.t || 0)) || (mine.dirty && r.t > mine.t);
      if (!cloudWins) return;
      var cur = ls.getItem(k);
      if (r.v === '') { if (cur !== null) { rawRemove.call(ls, k); changed.push(k); } }
      else if (cur !== r.v) { rawSet.call(ls, k, r.v); changed.push(k); }
      m[k] = { t: r.t, dirty: false };
    });
    setMeta(m);
    return changed;
  }

  function announce(changed) {
    if (!changed.length) return;
    var ev = new CustomEvent('cloudsync:changed', { detail: { keys: changed }, cancelable: true });
    window.dispatchEvent(ev);
    if (!ev.defaultPrevented) location.reload(); // app didn't handle it itself
  }

  function pull() {
    if (!secret() || busy) return Promise.resolve();
    busy = true;
    var firstTime = !ls.getItem(FIRST);
    return call({ action: 'get' }).then(function (res) {
      var changed = applyRemote(res.items, firstTime);
      if (firstTime) rawSet.call(ls, FIRST, '1');
      pulledOnce = true;
      status('ok');
      // anything local the cloud doesn't have yet (or that's newer) goes up
      var m = getMeta(), needPush = false;
      localItems(false).forEach(function (it) {
        if (!res.items[it.k]) { m[it.k] = { t: it.t, dirty: true }; needPush = true; }
        else if (m[it.k] && m[it.k].dirty) needPush = true;
      });
      setMeta(m);
      busy = false;
      if (needPush) push();
      announce(changed);
    }).catch(function (e) { busy = false; status(e.message); });
  }

  function push() {
    if (!secret() || !pulledOnce) return;
    if (busy) { schedulePush(2000); return; }
    var items = localItems(true);
    if (!items.length) return;
    busy = true;
    call({ action: 'put', items: items }).then(function (res) {
      var m = getMeta();
      items.forEach(function (it) {
        if (m[it.k] && m[it.k].t === it.t) m[it.k].dirty = false; // unchanged since we sent it
      });
      setMeta(m);
      busy = false;
      status('ok');
      if (localItems(true).length) schedulePush();
    }).catch(function (e) { busy = false; status(e.message); schedulePush(15000); });
  }

  function schedulePush(ms) {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(push, ms || 1500);
  }

  // ── Tiny setup pill (only shows when sync isn't set up / broken) ───
  var pill;
  function status(s) {
    if (s === 'ok' && secret()) { if (pill) pill.style.display = 'none'; return; }
    if (!document.body) return;
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:99999;border:none;border-radius:999px;' +
        'padding:8px 14px;font:600 13px system-ui,sans-serif;background:#fff;color:#55524c;' +
        'box-shadow:0 2px 10px rgba(0,0,0,.15);cursor:pointer;';
      pill.onclick = askKey;
      document.body.appendChild(pill);
    }
    pill.textContent = !secret() ? '☁︎ Set up sync' : (s === 'auth' ? '☁︎ Sync key didn’t work' : '☁︎ Sync paused, tap to retry');
    pill.style.display = 'block';
  }
  function askKey() {
    if (secret() && pill && pill.textContent.indexOf('retry') > -1) { pull(); return; }
    var k = window.prompt('Sync key (from your Google Apps Script log):', '');
    if (k === null) return;
    rawSet.call(ls, SECRET, k.trim());
    pull();
  }

  // ── Kick things off ───────────────────────────────────────────────
  function start() {
    if (!secret()) { status('setup'); return; }
    pull();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') pull();
    else push(); // flush before the phone puts the tab to sleep
  });
  window.addEventListener('online', function () { pulledOnce ? push() : pull(); });

  window.CloudSync = { pull: pull, push: push, setKey: function (k) { rawSet.call(ls, SECRET, k); return pull(); } };
})();
