(()=>{'use strict';
// Public read-only data coordination. No storage, private data or order methods.
function createHub(fetcher, clock = Date.now, coordination = null) {
  let pending = null, cached = null;
  const alive = entry => entry && clock() >= entry.started && clock() - entry.started < 14000 && good(entry.snapshot);
  const good = s => {const d=s?.body, stamp=Date.parse(d?.retrieved_at), server=Date.parse(s?.headers?.get('Date')||'');return s?.ok===true && d?.schema_version===1 && d.status==='ok' && d.source==='HYPERLIQUID_PERP_MID' && d.market==='hyperliquid_mainnet_perpetuals' && d.quote_type==='indicative_mid_usd' && d.prices && typeof d.prices==='object' && !Array.isArray(d.prices) && Object.entries(d.prices).every(([k,v])=>['BNB','SOL','APT'].includes(k)&&typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e9) && Number.isFinite(stamp)&&Number.isFinite(server)&&Math.abs(server-stamp)<=30000&&Math.abs(server+Math.max(0,clock()-s.receivedAt)-stamp)<=30000;};
  const accept = entry => {if (!alive(entry)||!good(entry.snapshot)||!Number.isFinite(entry.snapshot.receivedAt)||entry.snapshot.receivedAt<entry.started||entry.snapshot.receivedAt>clock()||clock()-entry.snapshot.receivedAt >=14000)return; if(!cached||entry.started>cached.started)cached=entry;};
  if(coordination)coordination.subscribe(accept);
  async function request(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetcher(path, {method: 'GET', cache: 'no-store',
        headers: {Accept: 'application/json'}, signal: controller.signal});
      const body = await response.json();
      return {ok: response.ok, status: response.status, headers: response.headers,
        receivedAt: clock(), body};
    } finally { clearTimeout(timeout); }
  }
  const copy = s => ({ok: s.ok, status: s.status, headers: s.headers,
    receivedAt: s.receivedAt, json: async () => structuredClone(s.body)});
  async function prices() {
    if (pending) return copy(await pending);
    if (alive(cached)) return copy(cached.snapshot);
    cached = null;
    async function load() {
      if (alive(cached)) return cached.snapshot;
      if (coordination) { await coordination.ask(); if(alive(cached))return cached.snapshot; }
      const started = clock();
      const snapshot = await request('/api/genesis/prices');
      if (good(snapshot)) {
        cached = {started, snapshot};
        if(coordination)coordination.publish(cached);
      }
      if(snapshot.ok&&!good(snapshot))throw Error('invalid or stale public quote');
      return snapshot;
    }
    pending = (coordination ? coordination.exclusive(load) : load()).finally(() => { pending = null; });
    return copy(await pending);
  }
  async function dashboard(view) {
    if (!['live','home','signals','results'].includes(view)) throw Error('invalid view');
    const s = await request('/api/genesis/dashboard?view=' + view);
    if (!s.ok || s.body?.schema_version !== 1 || s.body.status !== 'ok' ||
        s.body.view !== view || !s.body.parts || typeof s.body.parts !== 'object') throw Error('dashboard unavailable');
    return s.body.parts;
  }
  return {prices, dashboard};
}
let singleton;
function hub() {
  if (!singleton) singleton = createHub((...args) => fetch(...args), Date.now, browserCoordination());
  return singleton;
}
// Exactly one in-flight tick; stop when hidden, run once immediately on resume.
function visiblePoll(run, interval, doc = document, timers = globalThis, clock = Date.now) {
  let timer = null, busy = false, resume = false, stopped = false, failures = 0, retryAt = 0;
  async function tick() {
    if (stopped || doc.hidden || busy || clock()<retryAt) return;
    busy = true;
    try { if(await run()===false)throw Error('unavailable'); failures=0;retryAt=0; }
    catch { failures=Math.min(5,failures+1); retryAt=clock()+Math.min(60000,interval*2**failures); }
    finally {
      busy = false;
      if (resume) { resume = false; retryAt=0; if (!stopped && !doc.hidden) void tick(); }
    }
  }
  function change() {
    if (timer !== null) { timers.clearInterval(timer); timer = null; }
    if (stopped || doc.hidden) { resume = false; return; }
    retryAt=0; failures=0;
    if (busy) resume = true; else void tick();
    timer = timers.setInterval(tick, interval);
  }
  doc.addEventListener('visibilitychange', change);
  change();
  return () => { stopped = true; change(); doc.removeEventListener('visibilitychange', change); };
}

function browserCoordination() {
  if (typeof window==='undefined'||!window.BroadcastChannel||!window.navigator?.locks)return null;
  try {
    const channel=new BroadcastChannel('tkempire-public-prices-v1');
    let receive=()=>{}, latest=null;
    const serialize=entry=>({started:entry.started,snapshot:{ok:entry.snapshot.ok,status:entry.snapshot.status,receivedAt:entry.snapshot.receivedAt,date:entry.snapshot.headers.get('Date'),body:entry.snapshot.body}});
    channel.onmessage=({data})=>{
      if(data?.type==='query'&&latest&&Date.now()-latest.started<14000){channel.postMessage({type:'snapshot',entry:latest});return;}
      if(data?.type!=='snapshot')return;
      const entry=data.entry,s=entry?.snapshot;
      if(!s||typeof s.date!=='string'||typeof entry.started!=='number')return;
      receive({started:entry.started,snapshot:{...s,headers:{get:key=>key.toLowerCase()==='date'?s.date:null}}});
    };
    return {
      subscribe(fn){receive=fn;},
      publish(entry){latest=serialize(entry);channel.postMessage({type:'snapshot',entry:latest});},
      async ask(){channel.postMessage({type:'query'});await new Promise(resolve=>setTimeout(resolve,75));},
      async exclusive(fn){
        let entered=false;
        try{return await navigator.locks.request('tkempire-public-prices-v1',{signal:AbortSignal.timeout(9000)},()=>{entered=true;return fn();});}
        catch(error){if(entered)throw error;return fn();}
      }
    };
  }catch{return null;}
}
if(typeof module==='object'&&module.exports)module.exports={createHub,visiblePoll};
else window.EmpireDataHub={prices:()=>hub().prices(),dashboard:view=>hub().dashboard(view),visiblePoll};

})();
