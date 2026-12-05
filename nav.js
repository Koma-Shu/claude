/* nav.js — unified "back to ARCADE" button.
   Gives every game the SAME back control in the SAME place (fixed top-right),
   regardless of how that game laid out its own button. It hides each game's
   bespoke back control (anchor, #back-btn, #backbtn, .back button, or a
   dynamically-created "戻る" button) and injects one standardized button.
   Include this once, just before </body>, on every game page.
   Clicking the link dispatches a cancelable CustomEvent 'arcade:leave' on window first, so an
   online game can tell its opponent it left (the page's own hidden back handler no longer runs).
   If a listener calls preventDefault() the navigation is cancelled (e.g. to ask "leave the game?"
   first); the page then navigates itself with location.href = e.detail.href.
   When the page is restored from the back/forward cache (pageshow with e.persisted) it is
   reloaded, so a dead online session is never shown again.
   While netplay.js has a lobby / poll open, the browser's own Back button also fires
   'arcade:leave' (detail.via = 'back') before leaving — see section 5. */
(function () {
  'use strict';
  var TARGET = 'arcade.html', LABEL = '← ARCADE';

  // 1) Standard style + hide the common legacy back controls.
  var st = document.createElement('style');
  st.textContent =
    '#back-btn,#backbtn,a.back,button.back{display:none!important;}' +
    '#arc-back{position:fixed;top:14px;right:14px;z-index:99999;' +
      'background:#1e1e2e;border:1px solid #444;border-radius:6px;color:#888;' +
      'font-family:"Courier New",monospace;font-size:0.72rem;letter-spacing:1px;' +
      'padding:6px 11px;cursor:pointer;text-decoration:none;line-height:1;' +
      'transition:color .15s,border-color .15s;}' +
    '#arc-back:hover{color:#eee;border-color:#888;}';
  (document.head || document.documentElement).appendChild(st);

  // 2) Inject the one standardized button.
  function inject() {
    if (document.getElementById('arc-back')) return;
    var a = document.createElement('a');
    a.id = 'arc-back'; a.href = TARGET; a.textContent = LABEL;
    a.addEventListener('click', function (e) {
      var ev;
      try {
        ev = new CustomEvent('arcade:leave', { cancelable: true, detail: { href: a.href } });
      } catch (_) { return; }
      try { if (!window.dispatchEvent(ev)) e.preventDefault(); }
      catch (err) { if (window.console) console.error('arcade:leave', err); }
    });
    (document.body || document.documentElement).appendChild(a);
  }

  // 3) Hide dynamically-created back buttons (canvas games build them in JS,
  //    so they have no stable selector). Match by their unambiguous label.
  var BACK_LABELS = ['戻る', 'もどる', '← ARCADE',
                     'Back', 'BACK', '← HOME'];
  function sweep() {
    var els = document.querySelectorAll('a,button');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.id === 'arc-back') continue;
      var t = (el.textContent || '').trim();
      if (BACK_LABELS.indexOf(t) >= 0) el.style.display = 'none';
    }
  }

  function run() { inject(); sweep(); }
  if (document.body) run();
  else document.addEventListener('DOMContentLoaded', run);
  // Re-sweep to catch buttons created/relabelled after initial load (i18n, online UI).
  setTimeout(sweep, 400);
  setTimeout(sweep, 1200);

  // 4) Back/forward cache: a game page restored after the player left (browser Back) has dead
  //    online state (its room was closed / the opponent was told it left, polls stopped). Reload
  //    so it always starts fresh instead of showing a frozen session.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) { try { location.reload(); } catch (_) {} }
  });

  // 5) Browser Back during an online session. A pagehide keepalive PATCH/DELETE with custom
  //    headers is often dropped on navigation, so the opponent would never learn we left.
  //    ARCADE_NAV.guardBack() (called by netplay.js when a lobby opens or polling starts) adds
  //    one same-URL history entry; pressing Back then only pops that entry (page stays alive),
  //    we dispatch the same cancelable 'arcade:leave' as the "← ARCADE" link, and finish the
  //    Back ourselves (history.back()) unless a listener took over navigation (preventDefault ->
  //    it navigates to e.detail.href, the previous same-site page or arcade.html).
  var GUARD = 'arcNavGuard';
  function guarded() { try { return !!(history.state && history.state[GUARD]); } catch (_) { return false; } }
  function guardBack() {
    try {
      if (guarded() || !history.pushState) return;
      var st = {}; st[GUARD] = 1;
      history.pushState(st, '', location.href);
    } catch (_) {}
  }
  window.addEventListener('popstate', function (e) {
    if (e.state && e.state[GUARD]) return;          // moved forward onto the guard entry again
    var href = TARGET;
    try {
      var r = document.referrer;
      href = (r && new URL(r).origin === location.origin && r.split('#')[0] !== location.href.split('#')[0])
        ? r : new URL(TARGET, location.href).href;
    } catch (_) {}
    var ev, cancelled = false;
    try {
      ev = new CustomEvent('arcade:leave', { cancelable: true, detail: { href: href, via: 'back' } });
      cancelled = !window.dispatchEvent(ev);
    } catch (err) { if (window.console) console.error('arcade:leave', err); }
    if (!cancelled) { try { history.back(); } catch (_) {} }
  });
  window.ARCADE_NAV = { guardBack: guardBack };
})();
