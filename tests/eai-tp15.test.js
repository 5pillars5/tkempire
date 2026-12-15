'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const T=require('../assets/js/eai-tp15.js'),S=require('../assets/js/eai-setups.js'),D=T.STEP;
const start=Date.parse('2026-12-07T00:00:00Z');
function row(t,o=100,h=101,l=99,c=100){return {t,o,h,l,c,v:1}}
function snapshot(p,rows,at=rows.at(-1).t+1000){return {schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_CANDLES',coin:p,interval:'15m',step_ms:D,retrieved_at:new Date(at).toISOString(),candles:rows}}
const ingest=(tr,p,rows,at=rows.at(-1).t+1000)=>tr.ingest(snapshot(p,rows,at),at);
function wave(base=100,fx=false,n=300){let p=base;return Array.from({length:n},(_,i)=>{const o=p;p*=1+(fx?.00012:.004)*Math.sin(i/(fx?6:7))+(fx?.00004:.0015)*Math.cos(i*(fx?1.7:1.3));return row(start+i*D,o,Math.max(o,p)*(1+(fx?.00003:.001)),Math.min(o,p)*(1-(fx?.00003:.001)),p)})}
test('all seven chart markets create fixed ATR targets for both sides',()=>{
  assert.deepEqual(T.PAIRS,['BTC','ETH','SOL','XRP','GOLD','EUR','JPY']);
  for(const [p,b] of [['BTC',50000],['ETH',2200],['SOL',130],['XRP',.6],['GOLD',3700],['EUR',1.15],['JPY',150]]){
    const c=wave(b,p==='EUR'||p==='JPY'),tr=T.createTracker(p);assert.ok(ingest(tr,p,c));
    const a=tr.view().records;assert.ok(a.some(z=>z.side==='BUY'),p+' buy');assert.ok(a.some(z=>z.side==='SELL'),p+' sell');
    for(const z of a){assert.equal(z.grade,'standard');assert.ok(z.t<c.at(-1).t);assert.ok(z.side==='BUY'?z.stop<z.entry&&z.targets.every(x=>x>z.entry):z.stop>z.entry&&z.targets.every(x=>x<z.entry));for(let i=0;i<3;i++)assert.ok(Math.abs(Math.abs(z.targets[i]-z.entry)-(i+1)*z.risk)<1e-8*Math.max(1,z.entry));}
  }
});
test('walk-forward and rolling-window targets never change in one page session',()=>{
  const c=wave(100,false,400),tr=T.createTracker('BTC');assert.ok(ingest(tr,'BTC',c.slice(0,160)));
  const old=tr.view().records.map(({outcome,...z})=>z);assert.ok(old.length);
  assert.ok(ingest(tr,'BTC',c.slice(40,340)));assert.ok(ingest(tr,'BTC',c.slice(100)));
  const newer=tr.view().records.map(({outcome,...z})=>z);
  assert.deepEqual(newer.filter(z=>old.some(q=>q.t===z.t)),old);
});
test('closed source rows exclude last, even when it appears old',()=>{
  const c=wave();const d=snapshot('BTC',c,c.at(-1).t+D+1000);assert.equal(T.validate(d,'BTC',Date.parse(d.retrieved_at)).closed.at(-1).t,c.at(-2).t);
});
test('invalid source, stale, wrong pair, interval, malformed OHLC, duplicate and future rejected',()=>{
  const c=wave(),d=snapshot('BTC',c),now=Date.parse(d.retrieved_at);
  for(const q of [{...d,source:'other'},{...d,coin:'ETH'},{...d,interval:'5m'},{...d,step_ms:1},{...d,retrieved_at:new Date(now-121000).toISOString()},{...d,retrieved_at:new Date(now+6000).toISOString()},{...d,candles:[...c.slice(0,-1),{...c.at(-1),h:0}]},{...d,candles:[...c.slice(0,-1),c.at(-2)]}])assert.equal(T.validate(q,'BTC',now),null);
});
test('first observed closed candle is immutable; corrected or out-of-order snapshot cannot rewrite',()=>{
  const c=wave(),tr=T.createTracker('BTC'),d=snapshot('BTC',c),now=Date.parse(d.retrieved_at);assert.ok(tr.ingest(d,now));
  const before=JSON.stringify(tr.view().records);assert.equal(tr.ingest(d,now),false);
  const corrected=c.map((k,i)=>i===1?{...k,h:k.h+1}:k);
  assert.equal(ingest(tr,'BTC',corrected,now+1000),false);assert.ok(tr.view().conflict);assert.equal(JSON.stringify(tr.view().records),before);assert.equal(tr.fresh(now+1000),false);
});
test('long TP1 TP2 then same-bar TP3 and stop counts stop, not TP3',()=>{
  const z={t:start,side:'BUY',entry:100,stop:98,targets:[102,104,106]};
  const o=T.outcome(z,[row(start),row(start+D,100,102,99,101),row(start+2*D,101,104,100,103),row(start+3*D,103,107,97,100)],'BTC');
  assert.deepEqual(o.hits,[{n:1,t:start+D},{n:2,t:start+2*D}]);assert.equal(o.stopped.t,start+3*D);assert.equal(o.status,'stopped after TP2');
});
test('short targets can all hit in one closed candle and terminal outcome is final',()=>{
  const z={t:start,side:'SELL',entry:100,stop:102,targets:[98,96,94]};
  const o=T.outcome(z,[row(start+D,100,101,93,94),row(start+2*D,94,105,93,104)],'GOLD');
  assert.deepEqual(o.hits.map(x=>x.n),[1,2,3]);assert.equal(o.stopped,null);assert.equal(o.status,'TP3 reached');
});
test('entry candle cannot be used to claim an outcome; missing eligible candle blocks subsequent hits',()=>{
  const z={t:start,side:'BUY',entry:100,stop:98,targets:[102,104,106]};
  const o=T.outcome(z,[row(start,100,110,90,100),row(start+2*D,100,108,99,107)],'BTC');
  assert.deepEqual(o.hits,[]);assert.equal(o.gap,true);assert.equal(o.status,'unresolved data gap');
});
test('FX weekend extremes excluded, winter and summer reopen are exact',()=>{
  for(const [fri,sun] of [['2026-12-11T21:45:00Z','2026-12-13T22:00:00Z'],['2026-07-10T20:45:00Z','2026-07-12T21:00:00Z']]){
    const t=Date.parse(fri),u=Date.parse(sun);for(const p of ['EUR','JPY']){
      assert.equal(T.nextOpen(p,t),u);
      const z={t,side:'BUY',entry:100,stop:98,targets:[102,104,106]};
      const o=T.outcome(z,[row(t+D,100,120,80,100),row(u,100,103,99,102)],p);
      assert.deepEqual(o.hits,[{n:1,t:u}]);assert.equal(o.stopped,null);assert.equal(o.gap,false);
      const a=snapshot(p,[row(t),row(t+D),row(u),row(u+D)]);assert.deepEqual(T.validate(a,p,Date.parse(a.retrieved_at)).closed.map(k=>k.t),[t,u]);
    }
  }
});
test('source timestamps map to chart positions without live outcome input',()=>{
  const r=[{t:start,targets:[1,2,3],outcome:{hits:[{n:1,t:start+D}],stopped:null}}];
  const c=[row(start-D),row(start),row(start+D,100,999,1,100)];
  const z=T.mapToChart(r,c)[0];assert.equal(z.i,1);assert.deepEqual(z.outcome.hits,[{n:1,t:start+D,i:2}]);const rolled=T.mapToChart(r,c.slice(2));assert.equal(rolled.length,1);assert.equal(rolled[0].i,-1);assert.equal(rolled[0].outcome.hits[0].i,0);assert.equal(T.mapToChart(r,[row(start+2*D)]).length,0);
});
test('TP is independent of B/S on 15m; other timeframes keep legacy grading and outcome path',()=>{
  const h=fs.readFileSync(path.join(__dirname,'..','eai-live.html'),'utf8');
  assert.match(h,/id="zTP" aria-pressed="true" disabled/);
  assert.match(h,/function tpOverlayOn\(\)\{return !goldMarket\(\)&&showTP&&\(chartTF==='15m'\|\|\(showSetups&&!!LONG_TF\[chartTF\]\)\)\}/);
  assert.match(h,/const LONG_TF=\{'1h':1,'4h':1,'1d':1\}/);
  assert.match(h,/chartTF==='15m'\?z.outcome:window.EAISetups.trackOutcome\(z,candles,true\)/);
  assert.match(h,/const tr=tp15Tracker\(pair\);const ok=await tr.ingest\(d,Date.now\(\),owns\)/);
  assert.match(h,/TP · local history unverified/);assert.match(h,/if\(goldMarket\(\)\|\|!activeMemory/);
  for(const m of h.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))if(!/\bsrc\s*=/.test(m[1]))new vm.Script(m[2]);
});
test('trailing missing candles cannot be treated as fully current outcome evidence',()=>{
  const z={t:start,side:'BUY',entry:100,stop:98,targets:[102,104,106]};
  const rows=[row(start+D,100,102,99,101)];
  assert.equal(T.outcome(z,rows,'BTC',start+D).status,'TP1 reached');
  const gap=T.outcome(z,rows,'BTC',start+2*D);assert.equal(gap.status,'unresolved data gap');assert.equal(gap.hits.length,1);
  const repaired=T.outcome(z,rows.concat(row(start+2*D,101,104,100,103)),'BTC',start+2*D);assert.equal(repaired.status,'TP2 reached');
  const d=snapshot('BTC',[row(start),row(start+D)],start+4*D);assert.equal(T.validate(d,'BTC',Date.parse(d.retrieved_at)).through,start+3*D);
});
test('FX closure alone is not a trailing gap',()=>{
  const t=Date.parse('2026-12-11T21:45:00Z'),z={t,side:'SELL',entry:100,stop:102,targets:[98,96,94]};
  assert.equal(T.outcome(z,[],'EUR',Date.parse('2026-12-13T21:45:00Z')).gap,false);
  assert.equal(T.outcome(z,[],'EUR',Date.parse('2026-12-13T22:00:00Z')).gap,true);
});
