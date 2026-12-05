/* netplay.js — shared online/local-2P utilities for arcade games
   Depends on: Supabase REST API (rooms table)
   Exports: window.NETPLAY = {
     createRoom(game,state) -> {id,tok}         joinRoom(code,game) -> {room,tok} (atomic seat claim)
     pushState(roomId,state)                    getRoom(roomId) -> row|null
     deleteRoom(roomId) -> Promise<bool>        (best effort; also clears room_messages for that room)
     startPoll(roomId,ms,cb) / stopPoll()       (skips while the tab is hidden, polls at once when it
                                                 becomes visible again)
     showLobby(opts) showHandoff(name,lang,cb) playerCountPicker(opts) statusBar(lang)
     genCode() genTok() npErr(err,T)
     staleMs      (number, default 45000) / staleNotice (bool, default true):
       while polling, if the room's updated_at has not changed for > staleMs AND the latest write
       was this client's own pushState (i.e. we are waiting on the opponent) AND the game is not
       over (state.gameOver/over/finished), a small non-blocking "opponent may be disconnected"
       notice (#np-stale) is shown; it hides as soon as the room changes or polling stops.
   }

   Additions in 1.1 (all backward compatible; old call shapes behave as before):
     pushState(roomId,state,opts?) -> Promise<bool>
       Writes from one client are sent IN ORDER per room (a write starts only after the previous
       one settled, or after 10s at most), so two quick pushes can no longer land out of order.
       The state is snapshotted (deep-copied) at call time. Resolves true when written.
       opts.match = {key:value,...}: conditional write (compare-and-swap) — only applied while
       rooms.state->>key equals value for every key (e.g. {seq:prevSeq}). Resolves false (no
       throw) when the condition did not match, so the caller can re-read and retry.
     startPoll(roomId,ms,cb,opts?)   opts = function onGone | {onGone}
       When the room row disappears (2 polls in a row return no row) onGone() is called once and
       polling stops. Without onGone a localized "room closed" notice (#np-stale) is shown instead
       (unless staleNotice is false). cb is still never called with null.
     showHandoff(name,lang,onReady,opts?) -> overlay Element
       opts: string | {ja,en} | {hint:string|{ja,en}} — replaces the default hint line
       ("Tap to continue"). name may also be {ja,en}. The backdrop is opaque so nothing private
       underneath shows through. The returned element can be removed by the page.
     showLobby(opts) -> {el, close(), setLang(l)}
     statusBar(lang) -> {set(msg), online(role), remove(), setLang(l)}
     NETPLAY.setLang(l?) re-localizes every open lobby / handoff / status bar / notice.
       This also happens automatically whenever <html lang> changes (GAMEKIT.setLang, the
       GAMEKIT lang button and GAMEKIT.refreshLang all set it) or a GAMEKIT onLangChange fires.
     NETPLAY.version -> '1.1.1'

   Additions in 1.1.1:
     NETPLAY.sweepStale(serverNow?) -> void   best-effort, fire-and-forget clean-up of orphan rooms:
       deletes rooms whose updated_at AND server-set created_at are both older than 6 h, and
       room_messages older than 6 h. Throttled to once per 10 min per browser (localStorage
       'np_sweep_at'). Called automatically by createRoom right after the insert, with the new row's
       server-side created_at as the clock. updated_at is written from client clocks, so the extra
       created_at condition (always set by the DB) guarantees a room younger than 6 h is never
       swept, whatever any client's clock says. (supabase_migrate_v9_room_ttl.sql does the same
       server-side, hourly, if pg_cron is available.)
     joinRoom(code,game,opts?) opts.abort() -> true cancels the join before the seat is claimed
       (throws Error('ABORTED')).
     showLobby: a guest that leaves (← ARCADE) while its join is still in flight waits for the join
       to settle (max ~3 s) and, if the seat was claimed, deletes the room so the host's lobby resets
       instead of waiting for nobody.
     Browser Back: while a lobby or a poll is active, nav.js (ARCADE_NAV.guardBack) turns the
       browser's Back into the same cancelable 'arcade:leave' event as "← ARCADE", so the page can
       tell its opponent before leaving (pagehide keepalive writes are often dropped).

   Notes for game pages
     - showHandoff(name,...): a plain-string name is shown in the language it was written in and is
       NOT re-localized (avoids mixed text like "プレイヤー2's turn"); pass name as {ja,en} if the page
       has a live language toggle. The hint line always follows the language unless the page
       overwrote its text itself.
     - startPoll skips ticks while the tab is hidden (it polls once as soon as the tab is visible
       again). A page that overwrites a finished game's state (e.g. a host-driven rematch) should
       carry the previous result in the new state, because a backgrounded opponent can miss the
       intermediate gameOver state entirely.
     - The stale notice only covers "my write handed the turn over and nothing came back". A peer
       that leaves should either deleteRoom() (the other side then gets onGone / "room closed") or
       push an explicit flag the game understands. nav.js fires a cancelable 'arcade:leave' event
       on window when its "← ARCADE" link is clicked, and 'pagehide' fires on any navigation, so a
       page can notify its opponent from either.
*/
(function(w){'use strict';

const SB_URL=ARCADE_SB.url;
const SB_KEY=ARCADE_SB.key;

async function sb(path,opts={}){
  let r;
  try{
    // opts first, then the merged headers — spreading opts last would replace the
    // whole headers object (dropping apikey) whenever a caller passed opts.headers.
    r=await fetch(SB_URL+path,{
      ...opts,
      headers:{'apikey':SB_KEY,'Authorization':'Bearer '+SB_KEY,
        'Content-Type':'application/json','Prefer':'return=representation',...(opts.headers||{})}});
  }catch(netErr){ throw new Error('NETWORK'); }   // DNS/CORS/offline
  if(!r.ok&&r.status!==201){
    let body=''; try{ body=await r.text(); }catch(_){}
    if(r.status===404 || /relation [^ ]*rooms[^ ]* does not exist|42P01|Could not find the table|PGRST205/i.test(body)) throw new Error('NO_TABLE');
    if(r.status===401 || r.status===403) throw new Error('FORBIDDEN');
    throw new Error('HTTP '+r.status+(body?(': '+body.slice(0,160)):''));
  }
  const txt=await r.text();return txt?JSON.parse(txt):null;
}

// Map a low-level error to a clear, user-facing message.
function npErr(e,T){
  switch(e&&e.message){
    case 'NO_TABLE':  return T('オンライン対戦用テーブル(rooms)が未作成です。Supabaseで supabase_migrate_v4.sql を実行してください。',
                              'The online "rooms" table is missing — run supabase_migrate_v4.sql in Supabase.');
    case 'NETWORK':   return T('サーバーに接続できません。通信環境をご確認ください。',
                              'Cannot reach the server. Check your connection.');
    case 'FORBIDDEN': return T('アクセスが拒否されました（RLS設定をご確認ください）。',
                              'Access denied (check the table RLS policy).');
    case 'ROOM_NOT_FOUND': return T('ルームが見つかりません','Room not found');
    case 'ROOM_STARTED':   return T('ルームは満員です','Room is full');
    default: return (e&&e.message)||T('エラーが発生しました','An error occurred');
  }
}

function genCode(){
  const ch='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({length:6},()=>ch[Math.floor(Math.random()*ch.length)]).join('');
}
function genTok(){return Math.random().toString(36).slice(2)+Date.now().toString(36);}

// ── Language helpers (live re-localization of NETPLAY widgets) ─────────────
function _curLang(){try{return localStorage.getItem('lang')==='en'?'en':'ja';}catch(_){return 'ja';}}
const _relabelers=[];
function _fireLang(l){
  l=(l==='en'||l==='ja')?l:_curLang();
  _relabelers.slice().forEach(fn=>{try{fn(l);}catch(e){console.error('np-relabel',e);}});
}
let _langWatch=false,_gkHooked=false;
function _hookGK(){
  if(!_gkHooked&&w.GAMEKIT&&typeof w.GAMEKIT.onLangChange==='function'){_gkHooked=true;w.GAMEKIT.onLangChange(_fireLang);}
}
function _watchLang(){
  _hookGK();
  if(_langWatch)return;_langWatch=true;
  try{new MutationObserver(()=>_fireLang()).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});}catch(_){}
}
// fn(l) is called on every language change until it returns false (widget gone).
function _onLang(fn){
  _watchLang();
  const wrap=l=>{if(fn(l)===false){const i=_relabelers.indexOf(wrap);if(i>=0)_relabelers.splice(i,1);}};
  _relabelers.push(wrap);
  return()=>{const i=_relabelers.indexOf(wrap);if(i>=0)_relabelers.splice(i,1);};
}
const _pick=(o,l)=>o==null?'':(typeof o==='string'?o:(l==='en'?(o.en!=null?o.en:o.ja):(o.ja!=null?o.ja:o.en))||'');

// ── Turn bookkeeping for the stale notice ──────────────────────────────────
let _turn={room:null,known:false,v:undefined};
function _setTurn(roomId,st){
  if(st&&typeof st==='object'&&('turn' in st))_turn={room:roomId,known:true,v:st.turn};
}

// ── Stale-room TTL sweep ───────────────────────────────────────────────────
// Rooms orphaned by crashes / both players leaving at once are removed once they have been
// idle for 6 h. Fire-and-forget; failures are ignored.
const _SWEEP_AGE=6*3600*1000,_SWEEP_EVERY=10*60*1000,_SWEEP_KEY='np_sweep_at';
function sweepStale(serverNow){
  try{
    const now=Date.now(),ref=serverNow!=null?_ts(serverNow):now;
    if(ref==null)return;
    let last=0;try{last=+localStorage.getItem(_SWEEP_KEY)||0;}catch(_){}
    if(last&&now-last<_SWEEP_EVERY&&last<=now)return;
    try{localStorage.setItem(_SWEEP_KEY,String(now));}catch(_){}
    const cut=encodeURIComponent(new Date(ref-_SWEEP_AGE).toISOString());
    const min={headers:{'Prefer':'return=minimal'},method:'DELETE'};
    // created_at comes from the DB default (never from a client), so even a client whose clock
    // is hours behind (its updated_at looks old) cannot get a fresh room swept.
    sb(`/rest/v1/rooms?updated_at=lt.${cut}&created_at=lt.${cut}`,min).catch(()=>{});
    sb(`/rest/v1/room_messages?created_at=lt.${cut}`,min).catch(()=>{});
  }catch(_){}
}

async function createRoom(game,state){
  const id=genCode(),tok=genTok();
  const ins=await sb('/rest/v1/rooms',{method:'POST',
    body:JSON.stringify({id,game,state,player1_token:tok,status:'waiting',updated_at:new Date().toISOString()})});
  // created_at is filled in by the server, so it is a trustworthy "now" for the TTL sweep.
  const srvNow=ins&&ins[0]&&ins[0].created_at;
  if(srvNow)sweepStale(srvNow);
  _setTurn(id,state);
  return{id,tok};
}
function normCode(code){return String(code||'').toUpperCase().replace(/[^A-Z0-9]/g,'');}
async function joinRoom(code,game,opts){
  code=normCode(code);
  if(code.length!==6)throw new Error('ROOM_NOT_FOUND');
  const rows=await sb(`/rest/v1/rooms?id=eq.${code}&game=eq.${encodeURIComponent(game)}`);
  if(!rows||!rows.length)throw new Error('ROOM_NOT_FOUND');
  const room=rows[0];
  if(room.status!=='waiting')throw new Error('ROOM_STARTED');
  // The caller is leaving the page: do not take the seat at all.
  if(opts&&typeof opts.abort==='function'&&opts.abort())throw new Error('ABORTED');
  const tok=genTok();
  // Atomic claim: filter on status=waiting so two simultaneous joiners can't
  // both take the guest seat — the loser's PATCH matches 0 rows.
  const claimed=await sb(`/rest/v1/rooms?id=eq.${room.id}&status=eq.waiting`,{method:'PATCH',
    body:JSON.stringify({player2_token:tok,status:'playing',updated_at:new Date().toISOString()})});
  if(!claimed||!claimed.length)throw new Error('ROOM_STARTED');
  _noteWrite(room.id,claimed[0]);
  const merged=Object.assign({},room,claimed[0]);
  _setTurn(room.id,merged.state);
  return{room:merged,tok};
}
// Writes are chained per room so they reach the server in call order.
const _chains={};
function pushState(roomId,state,opts){
  // Snapshot now: the caller may mutate its state object right after calling us.
  const snap=state===undefined?null:JSON.parse(JSON.stringify(state));
  const prev=_chains[roomId]||Promise.resolve();
  const run=()=>_doPush(roomId,snap,opts||{});
  // Wait for the previous write to settle, but never more than 10s (a hung request
  // must not block every later move).
  const p=Promise.race([prev,new Promise(r=>setTimeout(r,10000))]).then(run,run);
  const tail=p.catch(()=>{});
  _chains[roomId]=tail;
  tail.then(()=>{if(_chains[roomId]===tail)delete _chains[roomId];});
  return p;
}
async function _doPush(roomId,state,opts){
  let q=`/rest/v1/rooms?id=eq.${roomId}`;
  const m=opts.match&&typeof opts.match==='object'?opts.match:null;
  if(m)Object.keys(m).forEach(k=>{q+=`&state->>${encodeURIComponent(k)}=eq.${encodeURIComponent(String(m[k]))}`;});
  const rows=await sb(q,{method:'PATCH',body:JSON.stringify({state,updated_at:new Date().toISOString()})});
  if(m&&(!rows||!rows.length))return false;      // condition did not match: nothing written
  // Did this write hand the move to someone else? (Same-player follow-ups such as a
  // dice roll or a second card flip keep `turn` unchanged and must not count as waiting.)
  // When we have never seen this room's turn yet we cannot tell, so count it as a handoff.
  const hasTurn=state&&typeof state==='object'&&('turn' in state);
  const known=_turn.room===roomId&&_turn.known;
  const handoff=!hasTurn||!known||JSON.stringify(state.turn)!==JSON.stringify(_turn.v);
  if(hasTurn)_turn={room:roomId,known:true,v:state.turn};
  _noteWrite(roomId,rows&&rows[0],handoff);
  return true;
}
async function getRoom(roomId){
  const rows=await sb(`/rest/v1/rooms?id=eq.${roomId}`);
  return(rows&&rows[0])||null;
}
// Remove a room (e.g. host cancelled before anyone joined, or a finished game).
// Best effort: resolves true when the rooms row was deleted, false on any error.
async function deleteRoom(roomId){
  const id=normCode(roomId);
  if(!id)return false;
  let ok=false;
  try{await sb(`/rest/v1/rooms?id=eq.${id}`,{method:'DELETE'});ok=true;}catch(e){}
  try{await sb(`/rest/v1/room_messages?room=eq.${id}`,{method:'DELETE',headers:{'Prefer':'return=minimal'}});}catch(e){}
  return ok;
}

// ── Opponent-disconnected detection ────────────────────────────────────────
// We remember the updated_at of our own last write. While polling, if the newest
// write is still ours and nothing changed for staleMs, we are waiting on an
// opponent who is not answering -> show a light, non-blocking notice.
const _ts=v=>{const n=Date.parse(v);return isNaN(n)?null:n;};
let _myWrite={room:null,at:null,handoff:false},_seen={at:null,since:0};
function _noteWrite(roomId,row,handoff){
  const at=row?_ts(row.updated_at):null;
  if(at!=null){_myWrite={room:roomId,at,handoff:handoff!==false};_seen={at,since:Date.now()};}
}
function _isOver(st){
  if(!st||typeof st!=='object')return false;
  if(st.gameOver||st.over||st.finished||st.ended)return true;
  if(st.phase==='over'||st.phase==='end'||st.phase==='gameover')return true;
  if(Array.isArray(st.matched)&&st.matched.length&&st.matched.every(Boolean))return true;
  return false;
}
let _staleEl=null,_staleMode=null;
const _STALE_TXT={
  stale:{ja:'⚠ 相手の接続が切れているようです — 応答を待っています…',en:'⚠ Opponent seems disconnected — waiting for a reply…'},
  gone:{ja:'⚠ ルームが閉じられました（相手が退出した可能性があります）',en:'⚠ The room was closed (your opponent may have left)'}
};
let _staleRelabel=false;
function _staleShow(on){
  if(!on){if(_staleEl)_staleEl.style.display='none';_staleMode=null;return;}
  const mode=on==='gone'?'gone':'stale';
  if(!document.body)return;
  if(!_staleRelabel){_staleRelabel=true;_onLang(l=>{if(_staleEl&&_staleMode)_staleEl.textContent=_pick(_STALE_TXT[_staleMode],l);});}
  if(!_staleEl||!_staleEl.parentNode){
    _staleEl=document.createElement('div');_staleEl.id='np-stale';_staleEl.setAttribute('role','status');
    _staleEl.style.cssText='position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:450;'+
      'max-width:calc(100vw - 32px);box-sizing:border-box;background:rgba(40,30,0,.92);border:1px solid #b8860b;'+
      'color:#ffd27a;border-radius:8px;padding:7px 14px;font-size:.78rem;letter-spacing:.5px;text-align:center;'+
      "pointer-events:none;font-family:'Hiragino Sans','Meiryo','Segoe UI',sans-serif;";
    document.body.appendChild(_staleEl);
  }
  _staleMode=mode;
  _staleEl.textContent=_pick(_STALE_TXT[mode],_curLang());
  _staleEl.style.display='';
}
function _staleCheck(roomId,room){
  const at=_ts(room.updated_at);
  _setTurn(roomId,room.state);
  if(at!==_seen.at){_seen={at,since:Date.now()};_staleShow(false);return;}
  const waiting=NETPLAY.staleNotice!==false&&room.status==='playing'&&_myWrite.room===roomId&&
    _myWrite.handoff&&_myWrite.at!=null&&at===_myWrite.at&&!_isOver(room.state);
  const lim=+NETPLAY.staleMs>0?+NETPLAY.staleMs:45000;
  _staleShow(waiting&&Date.now()-_seen.since>lim);
}

let _pollTid=null,_pollNow=null;
function startPoll(roomId,ms,cb,opts){
  stopPoll();
  let busy=false,missing=0;
  const onGone=typeof opts==='function'?opts:(opts&&typeof opts.onGone==='function'?opts.onGone:null);
  _seen={at:null,since:Date.now()};
  if(_turn.room!==roomId)_turn={room:roomId,known:false,v:undefined};
  const tick=async()=>{
    if(busy||document.hidden)return;   // skip while a poll is in flight or tab is hidden
    busy=true;
    try{
      const r=await getRoom(roomId);
      if(_pollNow!==tick){busy=false;return;}
      if(r){
        if(missing>=2)_staleShow(false);
        missing=0;
        try{_staleCheck(roomId,r);}catch(_){}
        cb(r);
      }else if(++missing===2){
        // The room row is gone (deleted by the opponent or expired).
        if(onGone){stopPoll();try{onGone();}catch(e){console.error('np-onGone',e);}}
        else if(NETPLAY.staleNotice!==false)_staleShow('gone');
      }
    }catch(e){console.error('np-poll',e);}
    busy=false;
  };
  _pollNow=tick;
  _pollTid=setInterval(tick,ms||1500);
  _guardBack();
}
function stopPoll(){if(_pollTid){clearInterval(_pollTid);_pollTid=null;}_pollNow=null;_staleShow(false);}
// Coming back to a hidden tab: poll immediately instead of waiting for the next tick.
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&_pollNow)_pollNow();});

// Browser Back -> 'arcade:leave' (nav.js), so online pages can notify the opponent first.
function _guardBack(){try{if(w.ARCADE_NAV&&typeof w.ARCADE_NAV.guardBack==='function')w.ARCADE_NAV.guardBack();}catch(_){}}

// ── Shared styles ──────────────────────────────────────────────────────────
function injectStyles(){
  if(document.getElementById('np-css'))return;
  const s=document.createElement('style');s.id='np-css';
  s.textContent=`
  .np-ov{position:fixed;inset:0;background:rgba(0,0,0,.9);display:flex;flex-direction:column;
    align-items:center;justify-content:center;z-index:400;gap:14px;padding:24px;
    font-family:'Hiragino Sans','Meiryo','Segoe UI',sans-serif;color:#eee;}
  .np-title{font-size:1.2rem;font-weight:bold;letter-spacing:3px;color:#ffe27a;}
  .np-btn{border:none;border-radius:10px;padding:12px 28px;font-size:.95rem;font-weight:bold;cursor:pointer;letter-spacing:1px;}
  .np-btn:disabled{opacity:.4;cursor:default;}
  .np-btn-green{background:#10b981;color:#fff;}
  .np-btn-blue{background:#3b82f6;color:#fff;}
  .np-btn-purple{background:#7c3aed;color:#fff;}
  .np-btn-gray{background:#374151;color:#aaa;}
  .np-input{background:#1e1e2e;border:1px solid #444;border-radius:8px;color:#fff;font-size:1.1rem;
    padding:10px 14px;width:150px;letter-spacing:4px;text-transform:uppercase;text-align:center;
    font-family:monospace;}
  .np-code{font-size:2.2rem;font-weight:bold;letter-spacing:8px;color:#ffe27a;
    background:rgba(0,0,0,.4);padding:14px 28px;border-radius:12px;cursor:pointer;
    border:2px dashed rgba(255,226,122,.4);}
  .np-code:hover{background:rgba(255,226,122,.07);}
  .np-row{display:flex;gap:10px;align-items:center;}
  .np-status{color:#aaa;font-size:.88rem;min-height:22px;text-align:center;max-width:280px;}
  .np-hint{color:#666;font-size:.72rem;text-align:center;}
  .np-sep{color:#444;font-size:.8rem;letter-spacing:2px;}
  .np-handoff-name{font-size:1.4rem;font-weight:bold;color:#ffe27a;letter-spacing:2px;}
  .np-handoff-hint{color:#888;font-size:.82rem;}
  .np-players-row{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;}
  .np-pcount{border:1px solid #444;border-radius:8px;background:#1e1e2e;color:#888;
    padding:8px 16px;font-size:.9rem;cursor:pointer;font-weight:bold;}
  .np-pcount.sel{border-color:#ffe27a;color:#ffe27a;background:rgba(255,226,122,.08);}
  .np-badge{display:inline-block;background:#374151;color:#aaa;border-radius:6px;
    padding:2px 8px;font-size:.7rem;margin-left:4px;}
  `;
  document.head.appendChild(s);
}

// ── Lobby overlay ───────────────────────────────────────────────────────────
// opts: { game, lang, initState:fn, onHost(id,room), onJoin(room,tok), onCancel }
// Returns {el, close(), setLang(l)}. Labels follow language changes while it is open.
function showLobby(opts){
  injectStyles();
  let cur=opts.lang==='en'?'en':(opts.lang==='ja'?'ja':_curLang());
  const T=(ja,en)=>cur==='en'?en:ja;
  const P=(ja,en)=>({ja,en});
  const ov=document.createElement('div');ov.className='np-ov';ov.id='np-lobby';

  const title=el('div','np-title','');
  const createBtn=el('button','np-btn np-btn-green','');
  const sep=el('div','np-sep','');
  const joinRow=document.createElement('div');joinRow.className='np-row';
  const codeInput=document.createElement('input');
  codeInput.className='np-input';codeInput.maxLength=6;
  codeInput.autocomplete='off';codeInput.autocapitalize='characters';codeInput.spellcheck=false;
  codeInput.setAttribute('enterkeyhint','go');
  const joinBtn=el('button','np-btn np-btn-blue','');
  joinRow.appendChild(codeInput);joinRow.appendChild(joinBtn);
  const status=el('div','np-status','');
  const codeRow=el('div','');codeRow.style.display='none';
  const codeDisp=el('div','np-code','');
  const copyHint=el('div','np-hint','');
  codeRow.appendChild(codeDisp);codeRow.appendChild(copyHint);
  const cancelBtn=el('button','np-btn np-btn-gray','');

  // Dynamic texts are kept as {ja,en} pairs so they can be re-rendered on a language change.
  let statusTxt='',hintTxt=P('コードをタップしてコピー・相手に伝えてください','Tap code to copy & share with opponent');
  const setStatus=v=>{statusTxt=v||'';status.textContent=_pick(statusTxt,cur);};
  const setHint=v=>{hintTxt=v;copyHint.textContent=_pick(hintTxt,cur);};
  const errPair=e=>({ja:npErr(e,(j)=>j),en:npErr(e,(j,en)=>en)});
  function relabel(l){
    if(l)cur=l==='en'?'en':'ja';
    title.textContent=T('オンライン対戦','Online Play');
    createBtn.textContent=T('ルームを作る','Create Room');
    sep.textContent=T('または','or');
    codeInput.placeholder=T('ルームコード','Room code');
    joinBtn.textContent=T('参加','Join');
    cancelBtn.textContent=T('キャンセル','Cancel');
    status.textContent=_pick(statusTxt,cur);
    copyHint.textContent=_pick(hintTxt,cur);
  }
  relabel();
  const unLang=_onLang(l=>{if(!ov.parentNode)return false;relabel(l);});

  [title,createBtn,sep,joinRow,codeRow,status,cancelBtn].forEach(e=>ov.appendChild(e));
  document.body.appendChild(ov);

  let waitTid=null,hostedId=null,joining=null,leaving=false;
  _guardBack();
  codeDisp.style.userSelect='all';codeDisp.style.webkitUserSelect='all';
  codeDisp.setAttribute('role','button');codeDisp.tabIndex=0;
  const copied=()=>{setHint(P('コピーしました！','Copied!'));};
  const copyFallback=code=>{
    // Older browsers / insecure contexts: copy via a temporary textarea.
    let done=false;
    try{
      const ta=document.createElement('textarea');ta.value=code;ta.setAttribute('readonly','');
      ta.style.cssText='position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(ta);ta.select();done=document.execCommand('copy');document.body.removeChild(ta);
    }catch(_){}
    if(done)copied();
    else{
      try{const rg=document.createRange();rg.selectNodeContents(codeDisp);const s=getSelection();s.removeAllRanges();s.addRange(rg);}catch(_){}
      setHint(P('コピーできませんでした。コード「'+code+'」を相手に伝えてください','Copy failed — tell your opponent the code "'+code+'"'));
    }
  };
  codeDisp.onclick=()=>{
    const code=codeDisp.textContent;
    if(!code)return;
    try{
      if(navigator.clipboard&&navigator.clipboard.writeText)
        navigator.clipboard.writeText(code).then(copied,()=>copyFallback(code));
      else copyFallback(code);
    }catch(_){copyFallback(code);}
  };
  codeDisp.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();codeDisp.onclick();}});
  codeInput.addEventListener('input',()=>{
    const v=normCode(codeInput.value).slice(0,6);
    if(v!==codeInput.value)codeInput.value=v;
  });
  codeInput.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();joinBtn.click();}});

  createBtn.onclick=async()=>{
    createBtn.disabled=true;setStatus(P('作成中…','Creating…'));
    try{
      const initSt=typeof opts.initState==='function'?opts.initState():opts.initState||{};
      const{id}=await createRoom(opts.game,initSt);
      if(!ov.parentNode){deleteRoom(id);return;}   // lobby was closed while creating
      hostedId=id;
      codeDisp.textContent=id;
      codeRow.style.display='flex';codeRow.style.flexDirection='column';codeRow.style.gap='6px';codeRow.style.alignItems='center';
      createBtn.style.display='none';sep.style.display='none';joinRow.style.display='none';
      setStatus(P('相手の接続を待っています…','Waiting for opponent…'));
      let goneN=0;
      waitTid=setInterval(async()=>{
        try{const room=await getRoom(id);
          if(!waitTid)return;
          if(room&&room.status==='playing'){clearInterval(waitTid);waitTid=null;hostedId=null;closeLobby();opts.onHost&&opts.onHost(id,room);return;}
          // The guest joined and left again before we saw 'playing' (status 'closed'),
          // or the row vanished: this room is dead — reset the lobby so the host can retry.
          if((room&&room.status!=='waiting')||(!room&&++goneN>=2)){
            clearInterval(waitTid);waitTid=null;hostedId=null;
            if(room)deleteRoom(id);
            codeRow.style.display='none';createBtn.style.display='';createBtn.disabled=false;
            sep.style.display='';joinRow.style.display='';
            setStatus(P('相手が退出しました。もう一度部屋を作成してください','Your opponent left. Create a new room to try again'));
          }else if(room)goneN=0;
        }catch(_){}
      },1500);
    }catch(e){createBtn.disabled=false;setStatus(errPair(e));}
  };

  joinBtn.onclick=async()=>{
    if(joinBtn.disabled)return;
    const code=normCode(codeInput.value);
    if(code.length!==6){setStatus(P('6文字のコードを入力','Enter a 6-char code'));return;}
    joinBtn.disabled=true;setStatus(P('参加中…','Joining…'));
    const p=joinRoom(code,opts.game,{abort:()=>leaving});
    joining=p;
    try{
      const{room,tok}=await p;
      if(joining===p)joining=null;
      if(leaving)return;                 // page is leaving: onArcLeave/onHide clean the room up
      closeLobby();opts.onJoin&&opts.onJoin(room,tok);
    }catch(e){
      if(joining===p)joining=null;
      if(leaving)return;
      joinBtn.disabled=false;
      setStatus(errPair(e));
    }
  };

  function cancel(){
    if(waitTid){clearInterval(waitTid);waitTid=null;}
    // Nobody joined yet: remove the orphan 'waiting' room (only if still waiting, so a
    // guest who joined in the same instant is not yanked out from under them).
    if(hostedId){const id=hostedId;hostedId=null;
      sb(`/rest/v1/rooms?id=eq.${id}&status=eq.waiting`,{method:'DELETE'}).catch(()=>{});}
    closeLobby();
  }
  cancelBtn.onclick=()=>{cancel();opts.onCancel&&opts.onCancel();};
  // Host leaves the page while still waiting (← ARCADE link or tab close): delete the
  // orphan 'waiting' room so no later guest joins a dead room.
  const delWaiting=(id,keepalive)=>fetch(SB_URL+`/rest/v1/rooms?id=eq.${id}&status=eq.waiting`,
    {method:'DELETE',keepalive:!!keepalive,headers:{'apikey':SB_KEY,'Authorization':'Bearer '+SB_KEY}}).catch(()=>{});
  // Guest leaves while its join is still in flight: the seat claim may still land on the server
  // (host then enters a game with nobody). Wait for it (max 3s) and delete the room if it did.
  const leaveJoining=(href,cancelable)=>{
    const p=joining;joining=null;leaving=true;
    let gone=false;const go=()=>{if(!gone){gone=true;if(href)location.href=href;}};
    const timer=new Promise(r=>setTimeout(r,3000));
    Promise.race([p.then(r=>r&&r.room&&r.room.id?deleteRoom(r.room.id):null,()=>null),timer]).then(go,go);
  };
  const onArcLeave=e=>{
    if(joining){
      const href=e.detail&&e.detail.href;
      if(href&&e.cancelable){e.preventDefault();leaveJoining(href,true);}
      else leaving=true;
      return;
    }
    if(!hostedId)return;
    const id=hostedId;hostedId=null;
    if(waitTid){clearInterval(waitTid);waitTid=null;}
    const href=e.detail&&e.detail.href;
    if(href&&e.cancelable){
      e.preventDefault();
      let gone=false;const go=()=>{if(!gone){gone=true;location.href=href;}};
      delWaiting(id,true).then(go);setTimeout(go,1500);
    }else delWaiting(id,true);
  };
  const onHide=()=>{
    if(joining){leaving=true;joining=null;}   // a seat claim not yet sent is skipped (abort)
    if(hostedId){const id=hostedId;hostedId=null;delWaiting(id,true);}
  };
  window.addEventListener('arcade:leave',onArcLeave);
  window.addEventListener('pagehide',onHide);
  function closeLobby(){unLang();window.removeEventListener('arcade:leave',onArcLeave);window.removeEventListener('pagehide',onHide);
    if(ov.parentNode)ov.parentNode.removeChild(ov);}
  return{el:ov,close:cancel,setLang:l=>relabel(l)};
}

// ── Handoff overlay (local 2P pass-and-play) ───────────────────────────────
// name: player name (string or {ja,en}); lang; onReady: callback;
// opts (optional): hint text — string | {ja,en} | {hint:string|{ja,en}}.
// Returns the overlay element (the page may remove it, e.g. when a new game starts).
function showHandoff(name,lang,onReady,opts){
  injectStyles();
  let cur=lang==='en'?'en':(lang==='ja'?'ja':_curLang());
  const hintSrc=opts==null?null:(typeof opts==='string'||opts.ja!=null||opts.en!=null)?opts:(opts.hint!=null?opts.hint:null);
  const hintTxt=hintSrc!=null?hintSrc:{ja:'準備ができたらタップ',en:'Tap when ready'};
  const ov=document.createElement('div');ov.className='np-ov np-handoff';
  // Opaque: in pass-and-play the previous player's private hand must not show through.
  ov.style.background='#0d0d1a';ov.style.cursor='pointer';
  const ic=el('div','','📱');ic.style.cssText='font-size:3rem;';
  const nm=el('div','np-handoff-name','');
  const hint=el('div','np-handoff-hint','');
  // Pages that rewrote a line themselves keep their text: only lines still showing what we
  // last wrote are re-localized.
  const wrote=new Map();
  const put=(e,txt)=>{if(!wrote.has(e)||e.textContent===wrote.get(e)){e.textContent=txt;wrote.set(e,txt);}};
  function relabel(l){
    if(l)cur=l==='en'?'en':'ja';
    // A plain-string name is in the language it was created in, so that line only follows
    // language changes when the page passed name as {ja,en} (avoids "プレイヤー2's turn").
    if(!wrote.has(nm)||(name&&typeof name==='object'))put(nm,_pick(name,cur)+(cur==='en'?'\'s turn':' の番です'));
    put(hint,_pick(hintTxt,cur));
  }
  relabel();
  const unLang=_onLang(l=>{if(!ov.parentNode)return false;relabel(l);});
  [ic,nm,hint].forEach(e=>ov.appendChild(e));
  document.body.appendChild(ov);
  ov.onclick=()=>{unLang();if(ov.parentNode)ov.parentNode.removeChild(ov);if(onReady)onReady();};
  return ov;
}

// ── Player count picker ────────────────────────────────────────────────────
// opts: { min, max, current, lang, onChange(n) }
// Returns a DOM element
function playerCountPicker(opts){
  injectStyles();
  const L=opts.lang==='en';const T=(ja,en)=>L?en:ja;
  const wrap=document.createElement('div');wrap.className='np-players-row';
  for(let n=opts.min;n<=opts.max;n++){
    const b=el('button','np-pcount'+(n===opts.current?' sel':''),n+'P');
    b.onclick=()=>{
      wrap.querySelectorAll('.np-pcount').forEach(x=>x.classList.remove('sel'));
      b.classList.add('sel');opts.onChange(n);
    };
    wrap.appendChild(b);
  }
  return wrap;
}

// ── Online status bar ──────────────────────────────────────────────────────
// Follows language changes; online(role) text is re-rendered, set(msg) text is left as given.
function statusBar(lang){
  injectStyles();
  let cur=lang==='en'?'en':(lang==='ja'?'ja':_curLang());
  const T=(ja,en)=>cur==='en'?en:ja;
  const bar=document.createElement('div');
  bar.className='np-sbar';
  bar.style.cssText='position:fixed;top:44px;left:0;right:0;text-align:center;font-size:.75rem;color:#7dffb0;letter-spacing:1px;z-index:50;pointer-events:none;';
  document.body.appendChild(bar);
  let role=null;
  const render=()=>{if(role)bar.textContent=role==='host'?T('🌐 ホスト','🌐 Host'):T('🌐 ゲスト','🌐 Guest');};
  const setLang=l=>{cur=l==='en'?'en':'ja';render();};
  const unLang=_onLang(l=>{if(!bar.parentNode)return false;setLang(l);});
  return{
    set(msg){role=null;bar.textContent=msg;},
    online(r){role=r;render();},
    setLang,
    remove(){unLang();if(bar.parentNode)bar.parentNode.removeChild(bar);}
  };
}

function el(tag,cls,txt){
  const e=document.createElement(tag||'div');if(cls)e.className=cls;if(txt!=null)e.textContent=txt;return e;
}

const NETPLAY={createRoom,joinRoom,pushState,getRoom,deleteRoom,sweepStale,startPoll,stopPoll,
           showLobby,showHandoff,playerCountPicker,statusBar,genCode,genTok,npErr,
           setLang:l=>_fireLang(l),version:'1.1.1',
           staleMs:45000,staleNotice:true};
w.NETPLAY=NETPLAY;
})(window);
