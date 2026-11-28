/*
 * Room: shared two-player framework for the couple games.
 *
 * A game page includes ../common/ui.css, ../common/mqtt.min.js, ../common/room.js and calls Room.mount(game).
 * Room handles: names, creating/joining a room by 5-letter code, sharing the link, the lobby with setup
 * choices, the live connection (MQTT relay + ntfy.sh fallback), reconnecting, emojis, end-of-game overlay and
 * rematch. The HOST's page owns the shared game state; the guest mirrors it.
 *
 * game = {
 *   id: "xox",                      // folder name, also used in topics/storage
 *   title: "XOX", icon: "❌", tagline: "short line",
 *   rules: ["...", "..."],         // shown on the join screen
 *   setup: [{ key:"size", label:"Tahta", choices:[[3,"3×3"],[4,"4×4"]], def:3 }],   // host picks in lobby
 *   init(R)            -> initial game state (host only). R.settings, R.starter ("host"|"guest"), R.round are set.
 *   onAction(R, by, a) -> host only. Validate action `a` from player `by`, then R.setState(newState) and maybe R.end(...)
 *   onMessage(R, from, d) (optional) -> free-form private messages sent with R.send (both sides)
 *   render(R, el)      -> draw the game into `el` (both sides). Called after every change.
 *   turnOf(g)          (optional) -> "host"|"guest"|null; used to buzz/notify when it becomes your turn
 *   onRound(R)         (optional) -> both sides, when a new round (rematch) begins: reset local UI state
 *   bot(R)             (optional) -> ROBOT OPPONENT. If present, the join screen shows "🤖 Bot ile oyna".
 *                        The robot is a hidden copy of this page that joins as the GUEST over a local channel,
 *                        so all normal hooks (onAction on the host, onMessage, R.store, R.send) work unchanged.
 *                        bot(R) is called on the robot's page (R.role==="guest", R.isBot===true) after every state
 *                        change (with a short "thinking" delay) and every 1.5 s; return ONE action object to
 *                        R.act on its behalf, or null when it has nothing to do (not its turn, waiting…).
 *                        Do private setup the same way (e.g. pick a secret into R.store, then return {ready…}).
 *                        R.botLevel is "kolay" | "orta" | "zor" (lobby choice); play noticeably weaker on kolay
 *                        (random/mistakes) and as strong as is cheap on zor. Keep each call fast (< 50 ms).
 *   botRealtime        (optional) -> true for real-time games: bot(R) is then polled every 0.4 s
 * }
 *
 * R (passed to every hook):
 *   R.role "host"|"guest", R.other, R.isHost, R.code, R.connected (opponent present),
 *   R.state (shared game state), R.settings, R.round, R.starter, R.ended (end info or null)
 *   R.nameOf(role), R.myName, R.oppName, R.gen(name) "Elif'in", R.loc(name) "Elif'te"
 *   R.setState(g)  host only: store + broadcast
 *   R.act(a)       send an action; host applies it locally via game.onAction(R,"host",a)
 *   R.send(d)      private message to the other player (game.onMessage). Reliable.
 *   R.lossy(d)     like send but may drop (cheap; for frequent live updates such as scores)
 *   R.end({ winner:"host"|"guest"|null, text:"optional line" })  host only: shows end overlay on both phones
 *   R.store.get(k,def) / R.store.set(k,v)   this player's local storage for this room+round (keep secrets here)
 *   R.toast(text), R.buzz(pattern), R.render()
 *   R.vsBot (this match is against the robot), R.isBot (code is running as the robot), R.botLevel
 */
(() => {
"use strict";
const PARAMS = new URLSearchParams(location.search);
const TEST = PARAMS.has("test");
const BOTGUEST = (PARAMS.get("botguest")||"").toUpperCase();   // this page is the hidden robot opponent
const BOT_NAME = "Robot";
const ALPH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const EMOJIS = ["😘","❤️","🤣","😜","🙈","😤","🤔","😎","🔥","👏","😱","🥺"];
const LS = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v==null ? d : JSON.parse(v); }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} },
  del(k){ try{ localStorage.removeItem(k); }catch(e){} }
};
const memStore = {};
const store = TEST ? { get:(k,d)=> k in memStore ? memStore[k] : d, set:(k,v)=>{ memStore[k]=v; }, del:k=>{ delete memStore[k]; } } : LS;
const SS = {
  get(k){ if(TEST) return null; try{ return JSON.parse(sessionStorage.getItem(k)||"null"); }catch(e){ return null; } },
  set(k,v){ if(TEST) return; try{ sessionStorage.setItem(k, JSON.stringify(v)); }catch(e){} },
  del(k){ try{ sessionStorage.removeItem(k); }catch(e){} }
};

/* ---------- Turkish suffixes ---------- */
function lastVowel(w){ const v="aeıioöuüAEIİOÖUÜ"; for(let i=w.length-1;i>=0;i--) if(v.includes(w[i])) return w[i].toLocaleLowerCase("tr"); return "e"; }
function gen(w){ if(!w) return w; const v=lastVowel(w); const suf="aı".includes(v)?"ın":"ei".includes(v)?"in":"ou".includes(v)?"un":"ün"; const ev="aeıioöuü".includes(w[w.length-1].toLocaleLowerCase("tr")); return w+"'"+(ev?"n":"")+suf; }
function loc(w){ if(!w) return w; const v=lastVowel(w); const back="aıou".includes(v); const hard="fstkçşhp".includes(w[w.length-1].toLocaleLowerCase("tr")); return w+"'"+(hard?"t":"d")+(back?"a":"e"); }
function other(r){ return r==="host" ? "guest" : "host"; }
function genCode(){ let c=""; const a=new Uint32Array(5); crypto.getRandomValues(a); for(const x of a) c+=ALPH[x%ALPH.length]; return c; }
function rid(){ return Math.random().toString(36).slice(2,10); }
function el(tag, cls, text){ const e=document.createElement(tag); if(cls) e.className=cls; if(text!=null) e.textContent=text; return e; }

/* ---------- transport ---------- */
function makeNet(gameId, role, code, h, local){
  if(TEST || local){
    const bc = new BroadcastChannel((local ? "cg-loc-" : "cg-test-")+gameId+"-"+code);
    let up=false;
    const self = { send(m){ bc.postMessage({from:role, m}); }, lossy(m){ self.send(m); }, close(){ bc.close(); }, poke(){} };
    bc.onmessage = e => { if(e.data.from===role) return; if(!up){ up=true; h.up(true); } h.msg(e.data.m); };
    setTimeout(()=>{ h.status("Sunucuya bağlandı"); self.send({t:"hello", name:h.name()}); }, 30);
    return self;
  }
  const BROKER = "wss://broker.emqx.io:8084/mqtt";
  const oR = other(role);
  const mqIn = "cifto/v1/"+gameId+"/"+code+"/"+role, mqOut = "cifto/v1/"+gameId+"/"+code+"/"+oR;
  const ntIn = "cifto-v1-"+gameId+"-"+code+"-"+role, ntOut = "cifto-v1-"+gameId+"-"+code+"-"+oR;
  let client=null, es=null, closed=false, up=false, lastSeen=0, lastMq=0, mqOk=false, ntOk=false, ntRetry=null;
  const seen=new Set(), seenQ=[];
  function status(){ h.status(mqOk||ntOk ? "Sunucuya bağlandı"+(mqOk?"":" (yedek hat)") : "Sunucuya bağlanılıyor…"); }
  function peerOnMq(){ return Date.now()-lastMq < 15000; }
  const self = {
    send(m, both){
      m = Object.assign({ i: rid() }, m);
      const body = JSON.stringify(m);
      const viaMq = client && client.connected;
      if(viaMq) try{ client.publish(mqOut, body, { qos:1 }); }catch(e){}
      if(m.t!=="ping" && (!viaMq || !peerOnMq() || both)) fetch("https://ntfy.sh/"+ntOut, { method:"POST", body }).catch(()=>{});
    },
    lossy(m){ // MQTT only, or ntfy at most every 3 s when MQTT is unavailable
      m = Object.assign({ i: rid() }, m);
      if(client && client.connected && peerOnMq()){ try{ client.publish(mqOut, JSON.stringify(m), { qos:0 }); }catch(e){} return; }
      const now=Date.now(); if(now-(self._lt||0) < 3000) return; self._lt=now;
      fetch("https://ntfy.sh/"+ntOut, { method:"POST", body: JSON.stringify(m) }).catch(()=>{});
    },
    close(){ closed=true; clearInterval(hb); clearTimeout(ntRetry); try{ client && client.end(true); }catch(e){} try{ es && es.close(); }catch(e){} },
    poke(){ if(closed) return; if(client && !client.connected) try{ client.reconnect(); }catch(e){} if(!es || es.readyState===2) openNt(); self.send({t:"ping"}); }
  };
  function receive(raw, viaMq){
    let m; try{ m=JSON.parse(raw); }catch(e){ return; }
    if(!m || typeof m!=="object") return;
    lastSeen=Date.now(); if(viaMq) lastMq=lastSeen;
    if(m.i){ if(seen.has(m.i)) return; seen.add(m.i); seenQ.push(m.i); if(seenQ.length>400) seen.delete(seenQ.shift()); }
    if(!up) setUp(true);
    if(m.t==="ping"){ if(m.r!==1) self.send({t:"ping", r:1}); return; }
    h.msg(m);
  }
  function setUp(v){ if(v===up) return; up=v; h.up(v); }
  function hello(){ self.send({t:"hello", name:h.name()}, true); }
  try{
    client = mqtt.connect(BROKER, { clientId:"cg_"+role+"_"+rid(), keepalive:20, reconnectPeriod:3000, connectTimeout:8000, clean:true });
    client.on("connect", () => { mqOk=true; status(); client.subscribe(mqIn, { qos:1 }, () => { self.send({t:"ping"}); hello(); }); });
    client.on("close", () => { mqOk=false; status(); });
    client.on("error", () => {});
    client.on("message", (t, p) => receive(p.toString(), true));
  }catch(e){}
  function openNt(){
    if(closed) return;
    try{ es && es.close(); }catch(e){}
    es = new EventSource("https://ntfy.sh/"+ntIn+"/sse");
    es.onopen = () => { ntOk=true; status(); hello(); };
    es.onmessage = ev => { let d; try{ d=JSON.parse(ev.data); }catch(e){ return; } if(d.event==="message" && d.message) receive(d.message, false); };
    es.onerror = () => { ntOk=false; status(); if(es.readyState===2){ clearTimeout(ntRetry); ntRetry=setTimeout(openNt, 4000); } };
  }
  openNt(); status();
  const hb = setInterval(() => { if(closed) return;
    if(client && client.connected) self.send({t:"ping", r:1});
    if(up && mqOk && Date.now()-lastSeen > 15000 && Date.now()-lastMq < 60000) setUp(false);
  }, 4000);
  return self;
}

/* ---------- mount ---------- */
function mount(game){
  const ID = game.id;
  const K = { sess:"cg_"+ID+"_session", env:c=>"cg_"+ID+"_env_"+c };
  let me = { role:null, code:null, name: LS.get("cg_name", LS.get("sa_name","")) };
  let env = null, net = null, connected = false, netText = "", lastTurnMine = null, endHidden = false;
  const isBot = !!BOTGUEST;           // hidden robot page (guest)
  let botMode = false, botFrame = null; // host page playing against the robot
  const BOT_SETUP = { key:"botLevel", label:"Robot seviyesi", choices:[["kolay","Kolay"],["orta","Orta"],["zor","Zor"]], def:"orta" };
  if(isBot) me.name = BOT_NAME;

  document.title = game.title + " · Çift Oyunları";
  const root = document.getElementById("room") || document.body.appendChild(el("div"));
  const gameEl = document.getElementById("game") || document.body.appendChild(el("div"));
  const toastEl = document.body.appendChild(el("div","toast"));
  const emoBtn = document.body.appendChild(el("button","emobtn hidden","😊"));
  const tray = document.body.appendChild(el("div","tray hidden"));
  const endov = document.body.appendChild(el("div","endov hidden"));

  /* --- API object --- */
  const R = {
    get role(){ return me.role; }, get other(){ return other(me.role); }, get isHost(){ return me.role==="host"; },
    get code(){ return me.code; }, get connected(){ return connected; },
    get state(){ return env && env.g; }, get settings(){ return (env && env.settings) || {}; },
    get round(){ return env ? env.round : 1; }, get starter(){ return env ? env.starter : "host"; },
    get ended(){ return env && env.end || null; },
    get isBot(){ return isBot; },                 // true inside the robot's hidden page
    get vsBot(){ return botMode || isBot || !!(env && env.vsBot); },   // this match is against the robot
    get botLevel(){ return (env && env.settings && env.settings.botLevel) || "orta"; },
    nameOf(r){ return (env && env.names && env.names[r]) || (r===me.role ? me.name : "Rakip"); },
    get myName(){ return R.nameOf(me.role); }, get oppName(){ return R.nameOf(other(me.role)); },
    gen, loc,
    setState(g){ if(me.role!=="host") return; env.g = g; commit(); },
    act(a){
      if(me.role==="host"){ if(env.phase==="game" && !env.end) game.onAction(R, "host", a); }
      else { if(!connected){ toast("Bağlantı bekleniyor…"); net && net.poke(); return; } net.send({t:"act", a}); }
    },
    send(d){ net && net.send({t:"g", d}); },
    lossy(d){ net && net.lossy({t:"g", d}); },
    end(info){ if(me.role!=="host") return; env.end = Object.assign({ winner:null }, info||{}); env.rematch={host:false,guest:false}; commit(); },
    store: {
      get(k, d){ return store.get("cg_"+ID+"_"+me.code+"_"+me.role+"_"+R.round+"_"+k, d); },
      set(k, v){ store.set("cg_"+ID+"_"+me.code+"_"+me.role+"_"+R.round+"_"+k, v); }
    },
    toast, buzz, render: () => render()
  };

  function toast(t){ toastEl.textContent=t; toastEl.classList.add("show"); clearTimeout(toast._t); toast._t=setTimeout(()=>toastEl.classList.remove("show"),2600); }
  function buzz(p){ try{ navigator.vibrate && navigator.vibrate(p); }catch(e){} }
  function link(){ const u=new URL(location.href); u.search=""; u.hash=""; u.searchParams.set("oda", me.code); if(TEST) u.searchParams.set("test","1"); return u.toString(); }
  function saveSession(){ if(isBot || botMode) return; const s={role:me.role, code:me.code}; store.set(K.sess, s); SS.set(K.sess, s); if(me.role==="host" && env) store.set(K.env(me.code), env); }
  function commit(){ env.v=(env.v||0)+1; saveSession(); net && net.send({t:"env", env}); render(); }

  /* --- host side --- */
  function newEnv(){
    const settings = {}; (game.setup||[]).forEach(s=>settings[s.key]=s.def);
    if(botMode) settings.botLevel = BOT_SETUP.def;
    return { v:0, phase:"lobby", round:1, starter:"host", settings, names:{host:me.name, guest:""}, g:null, end:null, rematch:{host:false,guest:false}, vsBot:botMode };
  }
  function startGame(){
    env.phase="game"; env.end=null; env.rematch={host:false,guest:false};
    env.starter = Math.random()<.5 ? "host" : "guest";
    env.g = game.init(R);
    commit(); game.onRound && game.onRound(R);
  }
  function maybeRematch(){
    if(env.end && env.rematch.host && env.rematch.guest){
      env.round++; env.starter=other(env.starter); env.end=null; env.rematch={host:false,guest:false};
      env.g = game.init(R); endHidden=false;
      commit(); game.onRound && game.onRound(R);
    }
  }
  function hostMsg(m){
    if(m.t==="hello"){ const n=String(m.name||"Rakip").slice(0,16); if(n!==env.names.guest){ env.names.guest=n; commit(); } else net.send({t:"env", env}); }
    else if(m.t==="sync"){ commit(); }
    else if(m.t==="act"){ if(env.phase==="game" && !env.end) game.onAction(R, "guest", m.a); }
    else if(m.t==="rematch"){ if(env.end){ env.rematch.guest=true; maybeRematch(); commit(); } }
    else if(m.t==="g"){ game.onMessage && game.onMessage(R, "guest", m.d); }
    else if(m.t==="emoji"){ gotEmoji(m.e); }
  }
  /* --- guest side --- */
  function guestMsg(m){
    if(m.t==="env"){
      const prev=env; env=m.env;
      if(!prev || prev.round!==env.round || (prev.phase!=="game" && env.phase==="game")){ endHidden=false; game.onRound && game.onRound(R); }
      render();
      if(isBot) botSchedule();
    }
    else if(m.t==="g"){ game.onMessage && game.onMessage(R, "host", m.d); }
    else if(m.t==="emoji"){ if(isBot){ if(Math.random()<.6) setTimeout(()=>net.send({t:"emoji", e:["😘","😜","🤣","😎","🔥","👏","🙈","😤"][Math.floor(Math.random()*8)]}), 700+Math.random()*900); } else gotEmoji(m.e); }
  }

  /* --- emoji --- */
  let lastEmo=0;
  function gotEmoji(e){ if(!EMOJIS.includes(e)) return; buzz(40);
    const f=el("div","fly",e); document.body.appendChild(f); setTimeout(()=>f.remove(),2000);
    const n=el("div","from",R.oppName); document.body.appendChild(n); setTimeout(()=>n.remove(),2000); }
  EMOJIS.forEach(e=>{ const s=el("span",null,e); s.onclick=()=>{
    const now=Date.now(); if(now-lastEmo<600) return; lastEmo=now;
    if(!connected){ toast("Rakip bağlı değil"); return; }
    net.send({t:"emoji", e}); const m=el("div","mini",e); document.body.appendChild(m); setTimeout(()=>m.remove(),1200); tray.classList.add("hidden"); };
    tray.appendChild(s); });
  emoBtn.onclick=()=>tray.classList.toggle("hidden");

  /* --- robot (runs inside the hidden page) --- */
  let botTimer = null, lastActV = -1, lastActAt = 0;
  function botStep(){
    if(!env || env.phase!=="game") return;
    if(env.end){ if(env.rematch && env.rematch.host && !env.rematch.guest){ env.rematch.guest=true; net.send({t:"rematch"}); } return; }
    if(!game.bot) return;
    if(env.v===lastActV && !game.botRealtime && Date.now()-lastActAt < 3000) return;
    let a=null; try{ a = game.bot(R); }catch(e){ console.error(e); }
    if(a!=null){ lastActV=env.v; lastActAt=Date.now(); R.act(a); }
  }
  function botSchedule(){
    clearTimeout(botTimer);
    const lvl = R.botLevel, base = lvl==="kolay" ? 900 : lvl==="zor" ? 450 : 650;
    botTimer = setTimeout(botStep, base + Math.random()*700);
  }
  if(isBot) setInterval(botStep, game.botRealtime ? 400 : 1500);

  function startBotHost(){
    botMode = true;
    me.role="host"; me.code=genCode(); env=newEnv(); env.names.host = me.name || "Sen";
    net = makeNet(ID, "host", me.code, { name:()=>me.name, status:()=>{},
      up(ok){ connected=ok; if(ok) commit(); else render(); }, msg: hostMsg }, true);
    botFrame = document.createElement("iframe");
    botFrame.setAttribute("aria-hidden","true"); botFrame.tabIndex=-1;
    botFrame.style.cssText = "position:fixed;left:-20px;top:-20px;width:2px;height:2px;opacity:0;pointer-events:none;border:0";
    botFrame.src = location.pathname + "?botguest=" + me.code + (TEST ? "&test=1" : "");
    document.body.appendChild(botFrame);
    render();
  }

  /* --- start / join / leave --- */
  function startHost(code, restore){
    me.role="host"; me.code=code; env = restore || newEnv(); env.names.host = me.name || env.names.host;
    saveSession();
    net = makeNet(ID, "host", code, { name:()=>me.name, status:t=>{ if(t===netText) return; netText=t; document.querySelectorAll(".netinfo").forEach(e=>e.textContent=t); },
      up(ok){ connected=ok; if(env.names.guest) toast(ok ? R.oppName+" bağlandı" : R.oppName+" bağlantısı koptu"); if(ok) commit(); else render(); },
      msg: hostMsg });
    render();
  }
  function startGuest(code){
    me.role="guest"; me.code=code; env=null; saveSession();
    net = makeNet(ID, "guest", code, { name:()=>me.name, status:t=>{ if(t===netText) return; netText=t; document.querySelectorAll(".netinfo").forEach(e=>e.textContent=t); },
      up(ok){ connected=ok; if(ok){ net.send({t:"hello", name:me.name}); } render(); },
      msg: guestMsg }, isBot);
    render();
  }
  function leave(ask){
    if(ask!==false && me.role && !confirm("Oyundan çıkılsın mı?")) return;
    try{ net && net.close(); }catch(e){}
    store.del(K.sess); SS.del(K.sess);
    location.href = "../" + (TEST ? "?test=1" : "");
  }
  document.addEventListener("visibilitychange", ()=>{ if(!document.hidden && net){ net.poke(); if(me.role==="guest") net.send({t:"sync"}); } });
  window.addEventListener("online", ()=>{ net && net.poke(); });

  /* --- screens --- */
  function backLink(){ const a=el("a","back","← Oyunlar"); a.href="../"+(TEST?"?test=1":""); if(me.role) a.onclick=e=>{ e.preventDefault(); leave(); }; return a; }
  function header(){ const d=el("div"); d.appendChild(backLink()); const h=el("h1"); h.append(game.icon+" "+game.title); d.appendChild(h); if(game.tagline) d.appendChild(el("p","sub",game.tagline)); return d; }

  function welcome(){
    root.appendChild(header());
    const c1=el("div","card"); c1.appendChild(el("label","lbl","Adın"));
    const inN=el("input","txt"); inN.maxLength=16; inN.placeholder="Örn. Uğur"; inN.value=me.name; inN.oninput=()=>{ me.name=inN.value.trim(); LS.set("cg_name", me.name); };
    c1.appendChild(inN); root.appendChild(c1);
    const c2=el("div","card"); c2.appendChild(el("label","lbl","Oda kodu"));
    const inC=el("input","txt"); inC.maxLength=5; inC.placeholder="Örn. KX4TM"; inC.style.cssText="text-transform:uppercase;letter-spacing:4px;font-weight:700";
    const q=new URLSearchParams(location.search).get("oda"); if(q) inC.value=q.toUpperCase();
    const bJ=el("button","btn","Odaya katıl"); c2.append(inC,bJ); root.appendChild(c2);
    const bH=el("button","btn sec","Yeni oyun kur"); root.appendChild(bH);
    if(game.bot){ const bB=el("button","btn sec","🤖 Bot ile oyna"); bB.onclick=()=>startBotHost(); root.appendChild(bB); }
    const need=()=>{ if(!me.name){ toast("Önce adını yaz"); inN.focus(); return true; } return false; };
    bJ.onclick=()=>{ if(need()) return; const c=inC.value.trim().toUpperCase(); if(c.length!==5){ toast("Oda kodu 5 karakter"); return; } startGuest(c); };
    bH.onclick=()=>{ if(need()) return; startHost(genCode()); };
    if(game.rules && game.rules.length){
      const c3=el("div","card"); c3.style.marginTop="18px"; c3.appendChild(el("h2",null,"Nasıl oynanır?"));
      const ul=el("ul","rules"); game.rules.forEach(r=>ul.appendChild(el("li",null,r))); c3.appendChild(ul); root.appendChild(c3);
    }
  }
  function setupPills(editable){
    const box=el("div");
    (game.setup||[]).concat(botMode || (env && env.vsBot) ? [BOT_SETUP] : []).forEach(s=>{
      const c=el("div","card"); c.appendChild(el("label","lbl",s.label));
      const p=el("div","pills");
      s.choices.forEach(([val,lab])=>{ const b=el("div","pill"+(env.settings[s.key]===val?" on":""),lab);
        if(editable) b.onclick=()=>{ env.settings[s.key]=val; commit(); }; else b.style.cursor="default";
        p.appendChild(b); });
      c.appendChild(p); box.appendChild(c);
    });
    return box;
  }
  function lobbyHost(){
    root.appendChild(header());
    if(botMode){
      const c=el("div","card"); const st=el("div","status"); st.append(el("span","dot "+(connected?"on":"wait")), el("span",null, connected ? "🤖 Robot hazır, seni bekliyor" : "Robot hazırlanıyor…")); c.appendChild(st); root.appendChild(c);
      root.appendChild(setupPills(true));
      const b=el("button","btn","Başla"); b.disabled=!connected; b.onclick=startGame; root.appendChild(b);
      const bl=el("button","btn ghost","Çık"); bl.onclick=()=>leave(false); root.appendChild(bl);
      return;
    }
    const c=el("div","card"); c.appendChild(el("label","lbl","Oda kodu")); c.appendChild(el("div","code",me.code));
    const row=el("div","row"); const bS=el("button","btn","Linki gönder"), bC=el("button","btn sec","Kopyala"); row.append(bS,bC); c.appendChild(row); root.appendChild(c);
    bS.onclick=async()=>{ const text=game.icon+" "+game.title+" oynayalım mı? 💌 Oda kodu: "+me.code+"\n"+link();
      if(navigator.share){ try{ await navigator.share({title:game.title, text}); return; }catch(e){ if(e && e.name==="AbortError") return; } }
      location.href="https://wa.me/?text="+encodeURIComponent(text); };
    bC.onclick=async()=>{ try{ await navigator.clipboard.writeText(link()); toast("Link kopyalandı"); }catch(e){ toast(link()); } };
    root.appendChild(setupPills(true));
    const s=el("div","card"); const st=el("div","status"); st.append(el("span","dot "+(connected?"on":"wait")), el("span",null, connected ? R.oppName+" odada" : "Rakip bekleniyor…"));
    const b=el("button","btn","Başla"); b.disabled=!connected; b.onclick=startGame; s.append(st,b); root.appendChild(s);
    root.appendChild(el("p","netinfo",netText));
    const bl=el("button","btn ghost","Çık"); bl.onclick=()=>leave(); root.appendChild(bl);
  }
  function lobbyGuest(){
    root.appendChild(header());
    const s=el("div","card"); const st=el("div","status");
    if(!env){ st.append(el("span","dot "+(connected?"on":"wait")), el("span",null, connected ? "Bağlandı, oyun bekleniyor…" : "Odaya bağlanılıyor… ("+me.code+")")); s.appendChild(st);
      s.appendChild(el("p","sub", connected ? "" : "Oyunu kuran kişinin sayfası açık olmalı.")).style.margin="10px 0 0"; root.appendChild(s); }
    else { st.append(el("span","dot on"), el("span",null, R.nameOf("host")+" ile bağlandın")); s.appendChild(st);
      const p=el("p","sub", R.nameOf("host")+" başlatınca oyun açılacak."); p.style.margin="10px 0 0"; s.appendChild(p); root.appendChild(s);
      if((game.setup||[]).length) root.appendChild(setupPills(false)); }
    root.appendChild(el("p","netinfo",netText));
    const bl=el("button","btn ghost","Çık"); bl.onclick=()=>leave(); root.appendChild(bl);
  }
  function gameTop(){
    const t=el("div","topbar"); t.appendChild(backLink());
    const vs=el("div","vs"); const a=el("span","who "+me.role,R.myName), i=el("i",null,"vs"), b=el("span","who "+other(me.role),R.oppName); vs.append(a,i,b);
    const d=el("span","dot "+(connected?"on":"wait")); d.title=connected?"Bağlı":"Bağlantı bekleniyor";
    const right=el("div","status"); right.append(vs,d); t.appendChild(right); return t;
  }
  function renderEnd(){
    const e=env.end; endov.innerHTML="";
    if(!e || endHidden){ endov.classList.add("hidden"); return; }
    endov.classList.remove("hidden");
    const c=el("div","card pop");
    const won=e.winner===me.role, draw=!e.winner;
    c.appendChild(el("p","endbig", draw ? "🤝" : won ? "🏆" : "💫"));
    c.appendChild(el("h1",null, draw ? "Berabere" : won ? "Kazandın!" : R.nameOf(e.winner)+" kazandı"));
    if(e.text) c.appendChild(el("p","sub",e.text)).style.margin="8px 0 0";
    const iAsked=env.rematch && env.rematch[me.role], theyAsked=env.rematch && env.rematch[other(me.role)];
    if(theyAsked && !iAsked) c.appendChild(el("p","sub",R.oppName+" rövanş istiyor!")).style.margin="10px 0 0";
    const bR=el("button","btn", iAsked ? R.oppName+" bekleniyor…" : "Rövanş"); bR.disabled=!!iAsked;
    bR.onclick=()=>{ if(me.role==="host"){ env.rematch.host=true; maybeRematch(); commit(); } else { net.send({t:"rematch"}); env.rematch=Object.assign({},env.rematch,{guest:true}); render(); } };
    const bV=el("button","btn sec","Tahtaya bak"); bV.onclick=()=>{ endHidden=true; render(); };
    const bO=el("button","btn ghost","Oyunlara dön"); bO.onclick=()=>leave(false);
    c.append(bR,bV,bO); endov.appendChild(c);
  }
  function turnNotify(){
    if(!game.turnOf || !env || env.phase!=="game" || env.end) { lastTurnMine=null; document.title=game.title+" · Çift Oyunları"; return; }
    const mine = game.turnOf(env.g)===me.role;
    if(mine && lastTurnMine===false){ buzz([60,40,60]); }
    document.title = (mine ? "● Sıra sende - " : "") + game.title;
    lastTurnMine = mine;
  }

  function render(){
    if(isBot) return;
    root.innerHTML="";
    const inGame = !!(me.role && env && env.phase==="game");
    emoBtn.classList.toggle("hidden", !(me.role && env && env.phase!=="lobby") && !(me.role && connected));
    if(!me.role){ gameEl.classList.add("hidden"); endov.classList.add("hidden"); welcome(); return; }
    if(!inGame){ gameEl.classList.add("hidden"); endov.classList.add("hidden"); (me.role==="host" ? lobbyHost : lobbyGuest)(); return; }
    root.appendChild(gameTop());
    if(!connected){ const w=el("div","turn them","Bağlantı bekleniyor…"); root.appendChild(w); }
    gameEl.classList.remove("hidden");
    try{ game.render(R, gameEl); }catch(err){ console.error(err); }
    if(endHidden && env.end){ const b=el("button","btn","Sonuç ve rövanş"); b.onclick=()=>{ endHidden=false; render(); }; root.appendChild(b); }
    renderEnd(); turnNotify();
  }

  /* --- boot --- */
  if(isBot){ document.documentElement.style.display="none"; startGuest(BOTGUEST); window.__room = { get env(){ return env; }, get me(){ return me; }, R }; return R; }
  const q=(new URLSearchParams(location.search).get("oda")||"").toUpperCase();
  let sess = SS.get(K.sess);
  if(!sess){ const ls=store.get(K.sess,null); if(ls && ls.code && (!q || (ls.role==="guest" && ls.code===q))) sess=ls; }
  if(sess && sess.code){ if(sess.role==="host") startHost(sess.code, store.get(K.env(sess.code), null)); else startGuest(sess.code); }
  else render();
  window.__room = { get env(){ return env; }, get me(){ return me; }, R };
  return R;
}

window.Room = { mount, gen, loc, other };
})();
