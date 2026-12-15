'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const T=require('../assets/js/eai-tp15.js'),M=require('../assets/js/eai-tp15-memory.js'),D=T.STEP;
const start=Date.parse('2026-12-07T00:00:00Z');
function wave(p,base,n=800){let v=base;const fx=p==='EUR'||p==='JPY',s=['GOLD','EUR','JPY'].includes(p)?'xyz:'+p:p;return Array.from({length:n},(_,i)=>{const o=v;v*=1+(fx?.00012:.004)*Math.sin(i/(fx?6:7))+(fx?.00004:.0015)*Math.cos(i*(fx?1.7:1.3));const t=start+i*D;return {t,T:t+D-1,s,i:'15m',o,h:Math.max(o,v)*(1+(fx?.00003:.001)),l:Math.min(o,v)*(1-(fx?.00003:.001)),c:v,v:1}})}
function snap(p,rows,offset=1000){const ts=rows.at(-1).t+offset;return {schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_CANDLES',coin:p,interval:'15m',step_ms:D,retrieved_at:new Date(ts).toISOString(),provenance:'HL_CANDLE_IDENTITY_V1',source_cutoff_ms:ts,candles:rows}}
function env(){const data=new Map(),queues=new Map();return {data,localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)},navigator:{locks:{request:(k,opts,fn)=>{assert.equal(opts.mode,'exclusive');const q=(queues.get(k)||Promise.resolve()).then(fn);queues.set(k,q.catch(()=>{}));return q}}}}}
const open=(p,e)=>M.wrap(p,T.createTracker(p,{strictSource:true}),e);
const ingest=(tr,p,r,off=1000)=>{const d=snap(p,r,off);return tr.ingest(d,Date.parse(d.retrieved_at))};
const levels=r=>[r.t,r.side,r.entry,r.stop,r.targets];
const canon=v=>JSON.parse(JSON.stringify(v));
test('restart and shifted window preserve every retained identity and target across seven markets',async()=>{
  for(const [p,b] of [['BTC',50000],['ETH',2200],['SOL',130],['XRP',.6],['GOLD',3700],['EUR',1.15],['JPY',150]]){
    const e=env(),c=wave(p,b),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const old=a.view().records;assert.ok(old.length>4,p);
    const btr=open(p,e);assert.deepEqual(btr.view().records,old,p+' restored');
    assert.ok(await ingest(btr,p,c.slice(100,400)));const after=btr.view().records;assert.ok(after.length>=old.length);
    for(const z of old){const q=after.find(x=>x.t===z.t);assert.ok(q,p+' missing '+z.t);assert.deepEqual(levels(q),levels(z));for(const h of z.outcome.hits)assert.ok(q.outcome.hits.some(x=>x.n===h.n&&x.t===h.t));if(z.outcome.stopped)assert.deepEqual(q.outcome.stopped,z.outcome.stopped);}
    const again=open(p,e);assert.deepEqual(again.view().records,after);assert.equal(again.view().memorySequence,2);assert.ok(e.data.get(M.key(p)).length<=M.MAX_CHARS);
  }
});
test('bounded retention and watermark prevent evicted identities resurrecting',async()=>{
  const p='BTC',e=env(),c=wave(p,100),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const first=a.view().records[0].t;
  assert.ok(await ingest(a,p,c.slice(200,500)));assert.ok(await ingest(a,p,c.slice(400,700)));assert.ok(await ingest(a,p,c.slice(500,800)));
  const cp=M.unpack(p,e.data.get(M.key(p))).tracker.checkpoint();assert.equal(cp.bars.length,600);assert.ok(cp.bars[0].t>first);assert.ok(cp.records.every(z=>z.t>=cp.bars[0].t));assert.ok(cp.watermark>=cp.bars.at(-1).t);
  const b=open(p,e);assert.equal(await ingest(b,p,c.slice(0,300)),false);assert.ok(!b.view().records.some(z=>z.t===first));
});
test('corrupt bytes, unsupported versions and wrong market cannot silently rebuild',async()=>{
  const p='BTC',e=env(),c=wave(p,100),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const raw=e.data.get(M.key(p));
  for(const broken of ['{',raw.slice(0,-1),raw.replace(/"checksum":"[0-9a-f]+"/,'"checksum":"00000000"'),M.pack('ETH',1,M.unpack(p,raw).tracker.checkpoint())]){
    e.data.set(M.key(p),broken);const b=open(p,e);assert.equal(b.view().memoryStatus,'corrupt-or-unreadable');assert.deepEqual(b.view().records,[]);assert.equal(await ingest(b,p,c.slice(100,400)),false);assert.equal(e.data.get(M.key(p)),broken);
  }
  const original=JSON.parse(raw),d=JSON.parse(original.body);d.version=99;original.body=JSON.stringify(d);original.checksum=M.checksum(original.body);assert.throws(()=>M.unpack(p,JSON.stringify(original)));
});
test('valid checksum does not bypass semantic outcome and target checks',async()=>{
  const p='BTC',e=env(),c=wave(p,100),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const cp=M.unpack(p,e.data.get(M.key(p))).tracker.checkpoint();
  for(const alter of [q=>q.records[0].targets[0]*=1.1,q=>q.records[0].outcome.hits.push({n:99,t:q.records[0].t}),q=>q.bars[0].h=0,q=>q.watermark+=D,q=>q.source='LEGACY_FIXTURE',q=>q.records[0].entry*=2]){
    const q=canon(cp);alter(q);assert.throws(()=>M.unpack(p,M.pack(p,2,q)));
  }
});
test('same-origin tab writers serialize and stale snapshots cannot overwrite newer outcomes',async()=>{
  const p='GOLD',e=env(),c=wave(p,3700),a=open(p,e),b=open(p,e);
  const r=await Promise.all([ingest(a,p,c.slice(0,300)),ingest(b,p,c.slice(100,400))]);assert.deepEqual(r,[true,true]);const x=open(p,e);assert.equal(x.view().memorySequence,2);
  assert.equal(await ingest(a,p,c.slice(0,300)),false);assert.deepEqual(a.view().records,x.view().records);
});
test('same-tab rollback, deletion, quota and readback failure fail closed without new evidence',async()=>{
  const p='BTC',c=wave(p,100);
  for(const mode of ['rollback','delete','quota','readback']){
    const e=env(),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const raw=e.data.get(M.key(p));assert.ok(await ingest(a,p,c.slice(100,400)));const last=e.data.get(M.key(p));
    if(mode==='rollback')e.data.set(M.key(p),raw);if(mode==='delete')e.data.delete(M.key(p));if(mode==='quota')e.localStorage.setItem=()=>{throw Error('quota')};if(mode==='readback')e.localStorage.setItem=()=>{};
    assert.equal(await ingest(a,p,c.slice(200,500)),false);assert.ok(a.view().memoryStatus!=='ready',mode);assert.deepEqual(a.view().records,[]);assert.equal(a.fresh(c[499].t+1000),false);if(mode==='quota'||mode==='readback')assert.equal(e.data.get(M.key(p)),last);
  }
});
test('source correction is persisted as a locked conflict and never rewrites levels after restart',async()=>{
  const p='BTC',e=env(),c=wave(p,100),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const old=canon(a.view().records);
  const correction=c.slice(100,400).map((k,i)=>i===5?{...k,h:k.h+1}:k);assert.equal(await ingest(a,p,correction),false);assert.ok(a.view().conflict);
  const b=open(p,e);assert.ok(b.view().conflict);assert.deepEqual(b.view().records,old);assert.equal(await ingest(b,p,c.slice(200,500)),false);
});
test('unavailable storage or locks fails closed, with no network or memory-only promotion',async()=>{
  const p='BTC',c=wave(p,100);
  for(const e of [{},{localStorage:env().localStorage},{navigator:{locks:{request:()=>Promise.reject(Error('lock'))}}}]){
    const a=open(p,e);assert.equal(a.view().memoryStatus,'unavailable');assert.equal(await ingest(a,p,c.slice(0,300)),false);assert.deepEqual(a.view().records,[]);
  }
  const e=env();e.navigator.locks.request=()=>Promise.reject(Error('lock'));const a=open(p,e);assert.equal(await ingest(a,p,c.slice(0,300)),false);assert.equal(a.view().memoryStatus,'lock-failed');assert.equal(e.data.size,0);
});
test('gap status and terminal outcome evidence survive restore; foreign market cannot replace checkpoint',async()=>{
  const p='BTC',e=env(),c=wave(p,100),a=open(p,e);assert.ok(await ingest(a,p,c.slice(0,300)));const q=c.slice(100,400).filter((k,i)=>i!==200);assert.ok(await ingest(a,p,q));
  const cp=M.unpack(p,e.data.get(M.key(p))).tracker.checkpoint(),b=open(p,e);assert.deepEqual(b.view().records,cp.records);assert.throws(()=>M.unpack('ETH',e.data.get(M.key(p))));
  assert.equal(await b.ingest(snap('ETH',c.slice(200,500)),c[499].t+1000),false);
});
test('chart wires memory only on existing strict TP15 path, with visible blocked status and no reset of history',()=>{
  const h=fs.readFileSync(path.join(__dirname,'..','eai-live.html'),'utf8');
  assert.match(h,/eai-tp15-memory\.js\?v=1/);assert.match(h,/chartIntelligence\.open\(pair,window\)/);assert.match(h,/TP · awaiting fresh local evidence/);assert.match(h,/local history unverified/);assert.match(h,/up to 600 eligible candles per market/);
  assert.match(h,/eai-tp15\.js\?v=3/);assert.match(h,/eai-chart-intelligence-v1\.js\?v=1/);
});
