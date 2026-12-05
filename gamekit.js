/* gamekit.js — ARCADE shared UI kit (language toggle, rules/help panel, star ratings, toast).
   Dependency-free, self-styling (injects one <style id="gk-css">), dark theme, ja/en, mobile-friendly.
   Include once per page, AFTER sbauth.js (it reads window.ARCADE_SB if present; falls back to the
   built-in Supabase URL/key), e.g. from ARCADES/ARCADE/*.html:
       <script src="../../gamekit.js"></script>
   Safe to include before or after sound.js / nav.js / netplay.js. Exports window.GAMEKIT.

   LAYOUT
   All GAMEKIT buttons live in ONE fixed bar, #gk-bar, at the bottom-right corner, stacked just ABOVE
   SND's BGM/SE buttons (#snd-btns, bottom-right) and far from nav.js's "← ARCADE" link (#arc-back,
   top-right). The bar re-measures #snd-btns automatically (on load, resize and when body children
   change). Button order inside the bar is fixed: [★ rating] [? rules] [EN/JA].
   If a page prefers to place a control itself, pass opts.mount (Element or CSS selector): the button
   is then appended there as a normal inline element instead of the fixed bar.
   Everything GAMEKIT creates uses ids/classes prefixed "gk-"; styles are scoped so page-wide
   `button{...}` rules do not leak in.

   API (all functions are safe to call before DOMContentLoaded; DOM work is deferred until body exists)
   GAMEKIT.lang() -> 'ja'|'en'
       Current language: localStorage 'lang' ('en' -> 'en', anything else -> 'ja').
   GAMEKIT.t(ja, en) -> string
       Returns ja or en for the current language.
   GAMEKIT.setLang(l)
       l = 'ja'|'en'. Writes localStorage 'lang', sets <html lang>, re-localizes all GAMEKIT widgets
       (refreshLang) and then calls every onChange callback registered via langButton/onLangChange
       with the new language. No-op (no callbacks) if l is already the current language.
   GAMEKIT.onLangChange(cb) -> cb
       Registers cb(newLang) to run after setLang / the lang button. Same function is registered once.
   GAMEKIT.langButton(onChange?, opts?) -> HTMLButtonElement
       Creates (once) the language toggle #gk-lang. Label shows the language you will switch TO
       ("EN" while Japanese is active, "JA" while English is active). Click -> flips localStorage
       'lang', sets document.documentElement.lang, re-localizes GAMEKIT widgets, calls onChange(newLang).
       Calling it again returns the same button and just adds onChange (deduped by identity).
       opts.mount: Element|selector to place the button inline instead of in #gk-bar.
       If you use this, REMOVE/hide the page's own #lang-btn so there are not two toggles.
   GAMEKIT.help(content, opts?) -> {button, open(), close(), toggle(), isOpen(), setContent(content)}
       content = {ja:'<html>', en:'<html>'} (trusted, author-written HTML; NOT user input).
       Creates (once) the button #gk-help-btn labelled "? ルール" / "? Rules" and a panel #gk-help.
       Desktop (>=600px wide): non-modal panel anchored above the bar (game stays clickable).
       Phone (<600px): modal sheet with dimmed backdrop (tap backdrop to close).
       Closes via the ✕ button, the toggle button, Esc, or (phone) the backdrop.
       Calling help() again replaces the content and returns the same controller.
       opts.title: {ja,en} panel heading (default "ルール"/"Rules").
       opts.mount: Element|selector for the button instead of #gk-bar.
       opts.open:  true to open immediately.
   GAMEKIT.rating(game, opts?) -> {el, reload(), open(), close()}
       game = the game id string used in the ratings table (normally the file name, e.g. 'connect4').
       Reads  GET  /rest/v1/ratings?game=eq.<game>&select=stars,comment,username,created_at
                   &order=created_at.desc&limit=20   (average + count are over these rows)
       Writes POST /rest/v1/ratings {game, stars:1..5, comment|null, user_id?, username?}
                   (user_id/username only when localStorage 'arcade_user' is a logged-in user;
                   the server re-stamps username). One rating per browser per game: after a
                   successful POST, localStorage 'gk_rated_<game>' = {"stars":n,"at":ISO} and the
                   widget shows an "already rated" state instead of the form (also when a logged-in
                   user's username already appears in the list). All user text is rendered with
                   textContent (XSS-safe). Comment is limited to 300 chars.
       Modes:
         opts.mount given -> an inline collapsible section (.gk-rate, collapsed by default, click the
                             header to expand) appended to that Element/selector. Use for scrolling
                             DOM pages (put it under the game area).
         no opts.mount     -> a "★" button (#gk-rate-btn) in #gk-bar that opens the same widget in a
                             panel (desktop) / modal (phone). Use for full-screen canvas games.
       opts.open: true to start expanded (inline) / opened (button mode).
       Calling rating() again for the same game+mode returns the existing controller.
   GAMEKIT.refreshLang()
       Re-reads localStorage 'lang', sets <html lang> and re-localizes every GAMEKIT widget.
       Does NOT call onChange callbacks. Call this from a page's OWN language toggle if it keeps one.
   GAMEKIT.toast(msg, ms=2200)
       Small transient message, top-center (below the top-right nav). msg is plain text.
   GAMEKIT.esc(s) -> HTML-escaped string (for pages that must build HTML from user text).
   GAMEKIT.version -> string
*/
(function (w) {
  'use strict';
  if (w.GAMEKIT) return;

  var DEFAULT_SB = { url: 'https://qveznkwqfjjtjxqxdyls.supabase.co', key: 'sb_publishable_Eu8ppaJ-BxQvwGyj1UlNjw_vyywq8ge' };
  function sbConf() { return (w.ARCADE_SB && w.ARCADE_SB.url) ? w.ARCADE_SB : DEFAULT_SB; }
  function hdrs(extra) {
    var k = sbConf().key, h = { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' };
    for (var p in extra || {}) h[p] = extra[p];
    return h;
  }

  // ── storage / language helpers ─────────────────────────────────────────
  function lsGet(k) { try { return w.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { w.localStorage.setItem(k, v); } catch (e) {} }
  function lang() { return lsGet('lang') === 'en' ? 'en' : 'ja'; }
  function t(ja, en) { return lang() === 'en' ? en : ja; }
  function L(o) { return o ? (lang() === 'en' ? (o.en != null ? o.en : o.ja) : (o.ja != null ? o.ja : o.en)) : ''; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function me() {
    try { var u = JSON.parse(lsGet('arcade_user') || 'null'); return u && u.id ? u : null; } catch (e) { return null; }
  }
  function mk(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }
  function resolve(m) {
    if (!m) return null;
    if (typeof m === 'string') return document.querySelector(m);
    return m.nodeType === 1 ? m : null;
  }
  var readyQ = [];
  function whenBody(fn) {
    if (document.body) fn();
    else { readyQ.push(fn); }
  }
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', function () {
      var q = readyQ; readyQ = [];
      q.forEach(function (f) { try { f(); } catch (e) { console.error('GAMEKIT', e); } });
    });
  }

  var S = {
    rules:     { ja: '? ルール', en: '? Rules' },
    rulesT:    { ja: 'ルール', en: 'Rules' },
    close:     { ja: '閉じる', en: 'Close' },
    rateBtn:   { ja: '★ 評価', en: '★ Rate' },
    rateT:     { ja: 'このゲームを評価する', en: 'Rate this game' },
    rateTDone: { ja: 'このゲームの評価', en: 'Ratings' },
    loading:   { ja: '読み込み中…', en: 'Loading…' },
    loadErr:   { ja: '評価を読み込めませんでした', en: 'Could not load ratings' },
    none:      { ja: 'まだ評価がありません', en: 'No ratings yet' },
    cmtPh:     { ja: 'コメント（任意・300文字まで）', en: 'Comment (optional, max 300 chars)' },
    submit:    { ja: '送信', en: 'Submit' },
    sending:   { ja: '送信中…', en: 'Sending…' },
    pickStar:  { ja: '星を選んでください', en: 'Please choose 1-5 stars' },
    sendErr:   { ja: '送信できませんでした。時間をおいて再度お試しください', en: 'Could not submit. Please try again later.' },
    thanks:    { ja: '評価ありがとうございました！', en: 'Thanks for rating!' },
    rated:     { ja: '評価済み', en: 'You rated' },
    recent:    { ja: '最近の評価', en: 'Recent ratings' },
    count:     { ja: '件', en: '' },
    langTo:    { ja: 'Switch to English', en: '日本語に切り替え' },
    star:      { ja: '星', en: 'star' }
  };

  // ── styles ─────────────────────────────────────────────────────────────
  var CSS =
    '#gk-bar{position:fixed;right:14px;bottom:14px;z-index:99990;display:flex;gap:6px;align-items:center;' +
      'flex-direction:row;margin:0;padding:0;pointer-events:none;}' +
    '#gk-bar>*{pointer-events:auto;}' +
    '.gk-btn,#gk-bar .gk-btn{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;' +
      'background:#1e1e2e;border:1px solid #444;border-radius:6px;color:#888;font-family:"Courier New",monospace;' +
      'font-size:0.72rem;font-weight:normal;letter-spacing:1px;line-height:1;padding:6px 10px;min-height:28px;min-width:34px;' +
      'cursor:pointer;pointer-events:auto;white-space:nowrap;transition:color .15s,border-color .15s;-webkit-tap-highlight-color:transparent;}' +
    '.gk-btn:hover,.gk-btn:focus-visible,.gk-btn.gk-on{color:#00d4aa;border-color:#00d4aa;}' +
    '.gk-btn:focus-visible{outline:2px solid #00d4aa;outline-offset:2px;}' +
    '#gk-rate-btn{order:1;}#gk-help-btn{order:2;}#gk-lang{order:3;}' +
    /* panels */
    '.gk-ov{position:fixed;inset:0;z-index:100000;display:none;pointer-events:none;background:transparent;}' +
    '.gk-ov.gk-open{display:block;}' +
    '.gk-panel{position:fixed;right:14px;bottom:60px;width:min(380px,calc(100vw - 28px));max-height:min(70vh,560px);' +
      'display:flex;flex-direction:column;background:#13131f;border:1px solid #2a2a3e;border-radius:10px;' +
      'box-shadow:0 10px 40px rgba(0,0,0,.6);color:#ccc;font-family:"Courier New",monospace;font-size:0.8rem;' +
      'line-height:1.6;pointer-events:auto;text-align:left;box-sizing:border-box;}' +
    '.gk-phead{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px 8px 14px;' +
      'border-bottom:1px solid #22223a;flex:0 0 auto;}' +
    '.gk-ptitle{color:#00d4aa;letter-spacing:2px;font-size:0.82rem;font-weight:bold;margin:0;}' +
    '.gk-x{all:unset;cursor:pointer;color:#888;font-size:1rem;line-height:1;padding:4px 8px;border-radius:6px;}' +
    '.gk-x:hover,.gk-x:focus-visible{color:#eee;background:#1e1e2e;}' +
    '.gk-pbody{padding:12px 14px 14px;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;flex:1 1 auto;}' +
    '.gk-pbody h1,.gk-pbody h2,.gk-pbody h3,.gk-pbody h4{color:#00d4aa;font-size:0.84rem;letter-spacing:1px;margin:10px 0 4px;}' +
    '.gk-pbody p{margin:0 0 8px;}.gk-pbody ul,.gk-pbody ol{margin:0 0 8px;padding-left:1.3em;}' +
    '.gk-pbody li{margin:2px 0;}.gk-pbody b,.gk-pbody strong{color:#eee;}' +
    '.gk-pbody table{border-collapse:collapse;margin:4px 0 8px;width:100%;}' +
    '.gk-pbody td,.gk-pbody th{border:1px solid #2a2a3e;padding:3px 6px;text-align:left;}' +
    '.gk-pbody code,.gk-pbody kbd{background:#1e1e2e;border-radius:4px;padding:0 4px;}' +
    '@media (max-width:599px){' +
      '.gk-ov.gk-open{pointer-events:auto;background:rgba(0,0,0,.6);}' +
      '.gk-panel{left:12px;right:12px;width:auto;top:50%;bottom:auto;transform:translateY(-50%);max-height:80vh;}' +
    '}' +
    /* rating widget */
    '.gk-rate{width:100%;max-width:480px;margin:16px auto 0;border-top:1px solid #222;padding-top:10px;box-sizing:border-box;' +
      'font-family:"Courier New",monospace;color:#ccc;font-size:0.8rem;text-align:left;}' +
    '.gk-rhead{all:unset;box-sizing:border-box;display:flex;width:100%;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap;' +
      'cursor:pointer;color:#666;letter-spacing:2px;font-size:0.8rem;padding:6px;font-family:"Courier New",monospace;}' +
    '.gk-rhead:hover,.gk-rhead:focus-visible{color:#00d4aa;}' +
    '.gk-rhead .gk-ravg{letter-spacing:0;}' +
    '.gk-rbody{margin-top:8px;}.gk-rate.gk-collapsed .gk-rbody{display:none;}' +
    '.gk-ravg{color:#ffd700;font-size:0.78rem;}.gk-ravg .gk-rn{color:#888;margin-left:4px;}' +
    '.gk-stars{display:flex;gap:4px;justify-content:center;margin:6px 0 8px;}' +
    '.gk-star{all:unset;cursor:pointer;font-size:1.6rem;line-height:1;color:#333;padding:2px 3px;border-radius:4px;transition:color .1s,transform .1s;}' +
    '.gk-star.gk-on{color:#ffd700;}.gk-star:hover{transform:scale(1.12);}' +
    '.gk-star:focus-visible{outline:2px solid #00d4aa;}' +
    '.gk-cmt{all:unset;box-sizing:border-box;display:block;width:100%;min-height:56px;background:#1e1e2e;border:1px solid #333;' +
      'border-radius:6px;color:#ddd;font-family:"Courier New",monospace;font-size:0.8rem;padding:8px;white-space:pre-wrap;}' +
    '.gk-cmt:focus{border-color:#00d4aa;}' +
    '.gk-rrow{display:flex;justify-content:flex-end;gap:8px;align-items:center;margin-top:8px;}' +
    '.gk-submit{all:unset;box-sizing:border-box;cursor:pointer;background:#00d4aa;color:#0d0d1a;font-weight:bold;' +
      'font-family:"Courier New",monospace;font-size:0.78rem;letter-spacing:1px;border-radius:6px;padding:8px 16px;}' +
    '.gk-submit[disabled]{opacity:.45;cursor:default;}' +
    '.gk-rmsg{min-height:1.2em;font-size:0.74rem;color:#ff8080;margin-top:4px;text-align:center;}' +
    '.gk-rmsg.gk-ok{color:#00d4aa;}' +
    '.gk-done{text-align:center;color:#00d4aa;padding:6px 0;}' +
    '.gk-done .gk-ds{color:#ffd700;margin-left:6px;}' +
    '.gk-rlist{margin-top:10px;border-top:1px solid #1c1c2c;padding-top:6px;}' +
    '.gk-rlh{color:#555;font-size:0.7rem;letter-spacing:2px;margin-bottom:4px;}' +
    '.gk-ri{padding:6px 0;border-bottom:1px solid #1a1a28;}' +
    '.gk-ri .gk-rs{color:#ffd700;font-size:0.78rem;}' +
    '.gk-ri .gk-ru{color:#00d4aa;font-size:0.7rem;margin-left:8px;}' +
    '.gk-ri .gk-rd{color:#555;font-size:0.68rem;margin-left:8px;}' +
    '.gk-ri .gk-rc{margin:3px 0 0;color:#aaa;font-size:0.76rem;word-break:break-word;white-space:pre-wrap;}' +
    '.gk-rempty{color:#555;text-align:center;font-size:0.74rem;padding:8px;}' +
    /* toast */
    '#gk-toast{position:fixed;left:50%;top:56px;transform:translateX(-50%);z-index:100001;max-width:calc(100vw - 32px);' +
      'background:#13131f;border:1px solid #00d4aa;color:#ddd;border-radius:8px;padding:8px 14px;font-family:"Courier New",monospace;' +
      'font-size:0.78rem;box-shadow:0 6px 24px rgba(0,0,0,.5);opacity:0;transition:opacity .2s;pointer-events:none;text-align:center;box-sizing:border-box;}' +
    '#gk-toast.gk-show{opacity:1;}';

  function injectCSS() {
    if (document.getElementById('gk-css')) return;
    var s = document.createElement('style');
    s.id = 'gk-css';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // ── fixed bar (bottom-right, stacked above #snd-btns) ──────────────────
  var bar = null, barObs = null;
  function placeBar() {
    if (!bar) return;
    var snd = document.getElementById('snd-btns'), off = 0;
    // (#snd-btns is position:fixed, so offsetParent is always null — measure the box instead)
    if (snd && snd.getClientRects().length) {
      var r = snd.getBoundingClientRect();
      // only stack when SND sits in the bottom-right area we share
      if (r.height > 0 && r.bottom > w.innerHeight * 0.6 && r.right > w.innerWidth * 0.5) off = Math.max(0, w.innerHeight - r.top) + 8;
    }
    bar.style.bottom = off ? off + 'px' : 'calc(14px + env(safe-area-inset-bottom, 0px))';
    // keep anchored panels just above the bar
    var br = bar.getBoundingClientRect();
    var pb = Math.max(14, w.innerHeight - br.top + 8);
    var ps = document.querySelectorAll('.gk-panel');
    for (var i = 0; i < ps.length; i++) ps[i].style.setProperty('--gk-pb', pb + 'px');
  }
  function getBar() {
    injectCSS();
    if (bar && bar.parentNode) return bar;
    bar = document.getElementById('gk-bar');
    if (!bar) {
      bar = mk('div');
      bar.id = 'gk-bar';
      document.body.appendChild(bar);
    }
    placeBar();
    if (!barObs) {
      w.addEventListener('resize', placeBar);
      if (w.MutationObserver) {
        barObs = new MutationObserver(function () { placeBar(); });
        barObs.observe(document.body, { childList: true });
      }
      setTimeout(placeBar, 0); setTimeout(placeBar, 600); setTimeout(placeBar, 1600);
    }
    return bar;
  }
  function mountBtn(btn, mount) {
    var m = resolve(mount);
    if (m) m.appendChild(btn); else getBar().appendChild(btn);
    placeBar();
  }

  // ── panel factory (help + rating-in-button-mode) ───────────────────────
  var panels = [];
  function makePanel(id, titleObj, onClose) {
    injectCSS();
    var ov = mk('div', 'gk-ov'); ov.id = id;
    var p = mk('div', 'gk-panel');
    p.setAttribute('role', 'dialog');
    p.setAttribute('aria-modal', 'false');
    var head = mk('div', 'gk-phead');
    var ttl = mk('h2', 'gk-ptitle');
    var x = mk('button', 'gk-x', '✕'); x.type = 'button';
    var body = mk('div', 'gk-pbody');
    head.appendChild(ttl); head.appendChild(x); p.appendChild(head); p.appendChild(body); ov.appendChild(p);
    document.body.appendChild(ov);
    var api = {
      ov: ov, panel: p, body: body, title: titleObj,
      isOpen: function () { return ov.classList.contains('gk-open'); },
      open: function () {
        panels.forEach(function (o) { if (o !== api && o.isOpen()) o.close(); });
        ov.classList.add('gk-open'); placeBar(); applyPanelPos(p);
        if (api.onOpen) api.onOpen();
      },
      close: function () { if (!api.isOpen()) return; ov.classList.remove('gk-open'); if (onClose) onClose(); },
      relabel: function () { ttl.textContent = L(api.title); x.setAttribute('aria-label', L(S.close)); x.title = L(S.close); }
    };
    x.addEventListener('click', function () { api.close(); });
    ov.addEventListener('click', function (e) { if (e.target === ov) api.close(); });
    api.relabel();
    panels.push(api);
    return api;
  }
  function applyPanelPos(p) {
    // Desktop: anchor above the bar. (Phone layout is handled by the media query.)
    if (w.innerWidth >= 600) {
      var pb = p.style.getPropertyValue('--gk-pb');
      p.style.bottom = pb || '60px';
      p.style.maxHeight = 'min(70vh,' + Math.max(160, w.innerHeight - (parseInt(pb, 10) || 60) - 64) + 'px)';
    } else { p.style.bottom = ''; p.style.maxHeight = ''; }
  }
  w.addEventListener('resize', function () { panels.forEach(function (o) { if (o.isOpen()) applyPanelPos(o.panel); }); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    panels.forEach(function (o) { if (o.isOpen()) o.close(); });
  });

  // ── language ───────────────────────────────────────────────────────────
  var langCbs = [], langBtn = null;
  function onLangChange(cb) { if (typeof cb === 'function' && langCbs.indexOf(cb) < 0) langCbs.push(cb); return cb; }
  function relabelLangBtn() {
    if (!langBtn) return;
    langBtn.textContent = lang() === 'ja' ? 'EN' : 'JA';
    langBtn.title = L(S.langTo);
    langBtn.setAttribute('aria-label', L(S.langTo));
  }
  function setLang(l) {
    l = l === 'en' ? 'en' : 'ja';
    if (l === lang()) { refreshLang(); return; }
    lsSet('lang', l);
    refreshLang();
    langCbs.slice().forEach(function (cb) { try { cb(l); } catch (e) { console.error('GAMEKIT lang cb', e); } });
  }
  function langButton(onChange, opts) {
    onLangChange(onChange);
    opts = opts || {};
    if (langBtn) return langBtn;
    injectCSS();
    langBtn = mk('button', 'gk-btn'); langBtn.id = 'gk-lang'; langBtn.type = 'button';
    relabelLangBtn();
    langBtn.addEventListener('click', function () { setLang(lang() === 'ja' ? 'en' : 'ja'); });
    whenBody(function () { mountBtn(langBtn, opts.mount); });
    return langBtn;
  }

  // ── help ───────────────────────────────────────────────────────────────
  var help_ = null;
  function help(content, opts) {
    opts = opts || {};
    if (help_) {
      help_.setContent(content);
      if (opts.title) { help_._panelTitle(opts.title); }
      if (opts.open) help_.open();
      return help_;
    }
    injectCSS();
    var cur = content || { ja: '', en: '' }, panel = null;
    var btn = mk('button', 'gk-btn'); btn.id = 'gk-help-btn'; btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    var titleObj = opts.title || S.rulesT;
    function render() { if (panel) panel.body.innerHTML = L(cur) || ''; }
    function relabel() { btn.textContent = L(S.rules); if (panel) { panel.relabel(); render(); } }
    var ctl = {
      button: btn,
      open: function () { whenBody(function () { ensure(); panel.open(); }); },
      close: function () { if (panel) panel.close(); },
      toggle: function () { if (panel && panel.isOpen()) ctl.close(); else ctl.open(); },
      isOpen: function () { return !!(panel && panel.isOpen()); },
      setContent: function (c) { cur = c || { ja: '', en: '' }; render(); },
      _relabel: relabel,
      _panelTitle: function (tobj) { titleObj = tobj; if (panel) { panel.title = tobj; panel.relabel(); } }
    };
    function ensure() {
      if (panel) return;
      panel = makePanel('gk-help', titleObj, function () { btn.classList.remove('gk-on'); btn.setAttribute('aria-expanded', 'false'); });
      panel.onOpen = function () { btn.classList.add('gk-on'); btn.setAttribute('aria-expanded', 'true'); };
      render();
    }
    btn.addEventListener('click', function (e) { e.stopPropagation(); ctl.toggle(); });
    relabel();
    whenBody(function () { ensure(); mountBtn(btn, opts.mount); if (opts.open) ctl.open(); });
    help_ = ctl;
    return ctl;
  }

  // ── ratings ────────────────────────────────────────────────────────────
  var rateWidgets = {};
  function starsStr(n) { n = Math.max(0, Math.min(5, Math.round(+n || 0))); return '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n); }
  function ratedKey(game) { return 'gk_rated_' + game; }
  function getRated(game) {
    try { var v = JSON.parse(lsGet(ratedKey(game)) || 'null'); return v && v.stars ? v : null; } catch (e) { return null; }
  }

  function buildRatingWidget(game) {
    var st = { rows: null, err: false, loading: false, sel: 0, draft: '', sending: false, msg: null, msgOk: false };
    var root = mk('div', 'gk-rwrap');
    var refs = {};

    function ownRating() {
      var r = getRated(game);
      if (r) return r;
      var u = me();
      if (u && u.username && st.rows) {
        for (var i = 0; i < st.rows.length; i++) if (st.rows[i].username === u.username) return { stars: st.rows[i].stars };
      }
      return null;
    }
    function avgInfo() {
      if (!st.rows || !st.rows.length) return null;
      var s = 0, n = 0;
      st.rows.forEach(function (r) { var v = +r.stars; if (v >= 1 && v <= 5) { s += v; n++; } });
      return n ? { avg: s / n, n: n } : null;
    }
    function fillAvg(el) {
      el.textContent = '';
      var a = avgInfo();
      if (!a) return;
      el.appendChild(document.createTextNode(starsStr(a.avg) + ' ' + a.avg.toFixed(1)));
      el.appendChild(mk('span', 'gk-rn', '(' + a.n + L(S.count) + ')'));
    }
    function paintStars() {
      if (!refs.stars) return;
      refs.stars.forEach(function (b, i) { b.classList.toggle('gk-on', i < (refs.hover || st.sel)); });
    }
    function render() {
      root.textContent = '';
      refs = {};
      var avg = mk('div', 'gk-ravg'); avg.style.textAlign = 'center'; fillAvg(avg);
      root.appendChild(avg);
      var own = ownRating();
      if (own) {
        var d = mk('div', 'gk-done', st.msgOk ? L(S.thanks) : L(S.rated));
        d.appendChild(mk('span', 'gk-ds', starsStr(own.stars)));
        root.appendChild(d);
      } else {
        var stars = mk('div', 'gk-stars');
        stars.setAttribute('role', 'radiogroup');
        stars.setAttribute('aria-label', L(S.rateT));
        refs.stars = [];
        for (var i = 1; i <= 5; i++) (function (v) {
          var b = mk('button', 'gk-star', '★'); b.type = 'button';
          b.setAttribute('role', 'radio');
          b.setAttribute('aria-checked', String(st.sel === v));
          b.setAttribute('aria-label', v + ' ' + L(S.star));
          b.addEventListener('click', function () {
            st.sel = v; st.msg = null; refs.msg.textContent = '';
            refs.stars.forEach(function (x, j) { x.setAttribute('aria-checked', String(j + 1 === v)); });
            paintStars();
          });
          b.addEventListener('mouseenter', function () { refs.hover = v; paintStars(); });
          b.addEventListener('mouseleave', function () { refs.hover = 0; paintStars(); });
          refs.stars.push(b); stars.appendChild(b);
        })(i);
        root.appendChild(stars);
        var ta = mk('textarea', 'gk-cmt'); ta.maxLength = 300; ta.rows = 2;
        ta.placeholder = L(S.cmtPh); ta.value = st.draft;
        ta.addEventListener('input', function () { st.draft = ta.value; });
        // keep game keyboard handlers from reacting while typing
        ta.addEventListener('keydown', function (e) { e.stopPropagation(); });
        root.appendChild(ta);
        var row = mk('div', 'gk-rrow');
        var sb = mk('button', 'gk-submit', st.sending ? L(S.sending) : L(S.submit)); sb.type = 'button';
        sb.disabled = st.sending;
        sb.addEventListener('click', submit);
        row.appendChild(sb); root.appendChild(row);
        refs.msg = mk('div', 'gk-rmsg' + (st.msgOk ? ' gk-ok' : ''), st.msg ? L(st.msg) : '');
        root.appendChild(refs.msg);
        paintStars();
      }
      var list = mk('div', 'gk-rlist');
      if (st.loading && !st.rows) list.appendChild(mk('div', 'gk-rempty', L(S.loading)));
      else if (st.err && !st.rows) list.appendChild(mk('div', 'gk-rempty', L(S.loadErr)));
      else if (!st.rows || !st.rows.length) list.appendChild(mk('div', 'gk-rempty', L(S.none)));
      else {
        list.appendChild(mk('div', 'gk-rlh', L(S.recent)));
        st.rows.forEach(function (r) {
          var it = mk('div', 'gk-ri');
          it.appendChild(mk('span', 'gk-rs', starsStr(r.stars)));
          if (r.username) it.appendChild(mk('span', 'gk-ru', '@' + String(r.username)));
          if (r.created_at) {
            var dt = new Date(r.created_at);
            if (!isNaN(dt)) it.appendChild(mk('span', 'gk-rd', dt.toLocaleDateString(lang() === 'ja' ? 'ja-JP' : 'en-US')));
          }
          if (r.comment) it.appendChild(mk('p', 'gk-rc', String(r.comment)));
          list.appendChild(it);
        });
      }
      root.appendChild(list);
      if (api.onRender) api.onRender();
    }
    function load() {
      st.loading = true; st.err = false;
      if (!st.rows) render();
      var u = sbConf().url + '/rest/v1/ratings?game=eq.' + encodeURIComponent(game) +
        '&select=stars,comment,username,created_at&order=created_at.desc&limit=20';
      return fetch(u, { headers: hdrs() }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (rows) {
        st.rows = Array.isArray(rows) ? rows : []; st.loading = false; render();
      }).catch(function () {
        st.loading = false; st.err = true; render();
      });
    }
    function submit() {
      if (st.sending || ownRating()) return;
      if (!(st.sel >= 1 && st.sel <= 5)) { st.msg = S.pickStar; st.msgOk = false; refs.msg.className = 'gk-rmsg'; refs.msg.textContent = L(S.pickStar); return; }
      var body = { game: game, stars: st.sel, comment: (st.draft || '').trim().slice(0, 300) || null };
      var u = me();
      if (u) { body.user_id = u.id; if (u.username) body.username = u.username; }
      st.sending = true; st.msg = null; render();
      fetch(sbConf().url + '/rest/v1/ratings', {
        method: 'POST', headers: hdrs({ Prefer: 'return=minimal' }), body: JSON.stringify(body)
      }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        lsSet(ratedKey(game), JSON.stringify({ stars: body.stars, at: new Date().toISOString() }));
        st.sending = false; st.msgOk = true; st.draft = ''; st.sel = 0;
        // show own rating immediately, then refresh from the server
        var mine = { stars: body.stars, comment: body.comment, username: u && u.username ? u.username : null, created_at: new Date().toISOString() };
        st.rows = [mine].concat(st.rows || []).slice(0, 20);
        render();
        setTimeout(load, 800);
      }).catch(function () {
        st.sending = false; st.msg = S.sendErr; st.msgOk = false; render();
      });
    }
    var api = { el: root, render: render, load: load, avgInto: fillAvg, isRated: function () { return !!ownRating(); } };
    return api;
  }

  function rating(game, opts) {
    opts = opts || {};
    game = String(game || '');
    if (!game) throw new Error('GAMEKIT.rating(game): game id required');
    var mode = opts.mount ? 'inline' : 'button';
    var key = game + '|' + mode;
    if (rateWidgets[key]) return rateWidgets[key].ctl;
    injectCSS();
    var wdg = buildRatingWidget(game), loaded = false;
    function loadOnce() { if (!loaded) { loaded = true; wdg.load(); } }
    var ctl, entry;
    if (mode === 'inline') {
      var sec = mk('section', 'gk-rate gk-collapsed');
      var head = mk('button', 'gk-rhead'); head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      var lbl = mk('span'), hav = mk('span', 'gk-ravg');
      head.appendChild(lbl); head.appendChild(hav);
      var bodyEl = mk('div', 'gk-rbody'); bodyEl.appendChild(wdg.el);
      sec.appendChild(head); sec.appendChild(bodyEl);
      var relabel = function () {
        var open = !sec.classList.contains('gk-collapsed');
        lbl.textContent = '★ ' + L(wdg.isRated() ? S.rateTDone : S.rateT) + (open ? ' ▴' : ' ▾');
        wdg.avgInto(hav);
      };
      wdg.onRender = relabel;
      var setOpen = function (o) {
        sec.classList.toggle('gk-collapsed', !o);
        head.setAttribute('aria-expanded', String(!!o));
        relabel();
      };
      head.addEventListener('click', function () { setOpen(sec.classList.contains('gk-collapsed')); });
      ctl = { el: sec, reload: function () { loaded = true; return wdg.load(); }, open: function () { setOpen(true); }, close: function () { setOpen(false); } };
      entry = { ctl: ctl, relabel: function () { wdg.render(); relabel(); } };
      whenBody(function () {
        var m = resolve(opts.mount) || document.body;
        m.appendChild(sec);
        relabel();
        loadOnce();             // inline: load right away so the header can show the average
        if (opts.open) setOpen(true);
      });
    } else {
      var btn = mk('button', 'gk-btn'); btn.id = 'gk-rate-btn'; btn.type = 'button';
      var panel = null;
      var relabelBtn = function () { btn.textContent = L(S.rateBtn); btn.title = L(S.rateT); };
      var ensure = function () {
        if (panel) return;
        panel = makePanel('gk-rate-' + game.replace(/[^A-Za-z0-9_-]/g, '_'), S.rateT, function () { btn.classList.remove('gk-on'); });
        panel.onOpen = function () { btn.classList.add('gk-on'); loadOnce(); };
        panel.body.appendChild(wdg.el);
        wdg.render();
      };
      ctl = {
        el: btn,
        reload: function () { loaded = true; return wdg.load(); },
        open: function () { whenBody(function () { ensure(); panel.open(); }); },
        close: function () { if (panel) panel.close(); }
      };
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (panel && panel.isOpen()) ctl.close(); else ctl.open();
      });
      relabelBtn();
      entry = { ctl: ctl, relabel: function () { relabelBtn(); if (panel) { panel.relabel(); wdg.render(); } } };
      whenBody(function () { mountBtn(btn, null); if (opts.open) ctl.open(); });
    }
    rateWidgets[key] = entry;
    return ctl;
  }

  // ── toast ──────────────────────────────────────────────────────────────
  var toastTid = null;
  function toast(msg, ms) {
    whenBody(function () {
      injectCSS();
      var el = document.getElementById('gk-toast');
      if (!el) { el = mk('div'); el.id = 'gk-toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
      el.textContent = String(msg == null ? '' : msg);
      el.classList.add('gk-show');
      clearTimeout(toastTid);
      toastTid = setTimeout(function () { el.classList.remove('gk-show'); }, ms || 2200);
    });
  }

  // ── refresh ────────────────────────────────────────────────────────────
  function refreshLang() {
    try { document.documentElement.lang = lang(); } catch (e) {}
    relabelLangBtn();
    if (help_) help_._relabel();
    for (var k in rateWidgets) { try { rateWidgets[k].relabel(); } catch (e) { console.error('GAMEKIT', e); } }
    placeBar();
  }

  w.GAMEKIT = {
    version: '1.0.0',
    lang: lang, t: t, setLang: setLang, onLangChange: onLangChange,
    langButton: langButton, help: help, rating: rating,
    refreshLang: refreshLang, toast: toast, esc: esc
  };
})(window);
