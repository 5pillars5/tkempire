'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const M=require('../lib/eai-market-core.js'),T=require('../assets/js/eai-tp15.js'),handler=require('../api/eai-candles.js');
const D=T.STEP,BASE=Date.parse('2026-12-07T00:00:00Z'),NOW=BASE+20*D+1000;
const raw=(p,n=20,at=BASE)=>Array.from({length:n},(_,j)=>({t:at+j*D,T:at+(j+1)*D-1,s:['GOLD','EUR','JPY'].includes(p)?'xyz:'+p:p,i:'15m',o:'100',h:'101',l:'99',c:'100',v:'1'}));
const original=global.fetch;test.after(()=>{global.fetch=original});
function stub(rows){global.fetch=async(url,opts)=>{stub.request=JSON.parse(opts.body);return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(rows)}}}
function env(p,rows,cutoff=NOW,ts=NOW){return {schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_CANDLES',coin:p,interval:'15m',step_ms:D,retrieved_at:new Date(ts).toISOString(),provenance:'HL_CANDLE_IDENTITY_V1',source_cutoff_ms:cutoff,candles:rows.map(r=>({...r,o:+r.o,h:+r.h,l:+r.l,c:+r.c,v:+r.v}))}}
function invoke(url){const r={headers:{},statusCode:0,setHeader(k,v){this.headers[k]=v;return this},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};return handler({url,method:'GET'},r).then(()=>r)}
test('strict source identity preserves all seven market symbols, interval, close timestamp and request cutoff',async()=>{
  for(const p of M.TP15_COINS){const rows=raw(p);stub(rows);const out=await M.fetchVerifiedTp15Candles(p,NOW);
    assert.equal(out.provenance,'HL_CANDLE_IDENTITY_V1');assert.equal(out.source_cutoff_ms,NOW);assert.equal(stub.request.req.coin,rows[0].s);assert.equal(stub.request.req.endTime,NOW);assert.equal(out.candles[0].T,rows[0].T);assert.equal(out.candles[0].s,rows[0].s);assert.equal(out.candles[0].i,'15m');
  }
});
test('strict upstream rejects wrong symbol, wrong timeframe, malformed close timestamp, future row, duplicate and invalid OHLC',async()=>{
  const rows=raw('BTC');for(const bad of [{...rows[0],s:'ETH'},{...rows[0],i:'5m'},{...rows[0],T:rows[0].T+1},{...rows[0],t:NOW+D},{...rows[0],h:'90'}]){stub([bad,...rows.slice(1)]);assert.equal(await M.fetchVerifiedTp15Candles('BTC',NOW),null)}
  for(const duplicate of [rows[0],{...rows[0],h:'200'}]){stub([...rows,duplicate]);assert.equal(await M.fetchVerifiedTp15Candles('BTC',NOW),null)}
});
test('strict source response cannot be relabeled at the browser boundary',()=>{
  const p='GOLD',rows=raw(p),d=env(p,rows);assert.ok(T.validate(d,p,NOW,true));
  for(const q of [{...d,provenance:undefined},{...d,source_cutoff_ms:undefined},{...d,source_cutoff_ms:NOW+1},{...d,source_cutoff_ms:NOW-10001},{...d,candles:[{...d.candles[0],s:'GOLD'},...d.candles.slice(1)]},{...d,candles:[{...d.candles[0],i:'1h'},...d.candles.slice(1)]},{...d,candles:[{...d.candles[0],T:0},...d.candles.slice(1)]}])assert.equal(T.validate(q,p,NOW,true),null);
  const tr=T.createTracker(p,{strictSource:true});assert.equal(tr.ingest({...d,provenance:undefined},NOW),false);assert.ok(tr.ingest(d,NOW));
});
test('request cutoff, not later HTTP receipt, bounds source closure',()=>{
  const p='BTC',rows=raw(p,20),last=rows.at(-1).t,cutoff=last+D-1000,ts=last+D+1000;
  const d=env(p,rows,cutoff,ts),v=T.validate(d,p,ts,true);assert.ok(v);assert.equal(v.through,last-D);assert.equal(v.closed.at(-1).t,last-D);
  // A later newly opened candle cannot be included in a snapshot requested before it opened.
  const forged=env(p,raw(p,21),cutoff,ts);assert.equal(T.validate(forged,p,ts,true),null);
});
test('strict endpoint rejects unsupported provenance options before upstream and leaves legacy path unchanged',async()=>{
  global.fetch=async()=>{throw Error('must not be invoked')};
  for(const q of ['coin=BTC&interval=1h&provenance=tp15-v1','coin=APT&interval=15m&provenance=tp15-v1','coin=BTC&interval=15m&provenance=unknown'])assert.equal((await invoke('/api/eai-candles?'+q)).statusCode,400);
  const at=Math.floor((Date.now()-20*D)/D)*D,rows=raw('BTC',20,at);
  stub(rows);let r=await invoke('/api/eai-candles?coin=BTC&interval=15m&provenance=tp15-v1');assert.equal(r.statusCode,200);assert.equal(r.body.provenance,'HL_CANDLE_IDENTITY_V1');assert.equal(r.body.candles[0].s,'BTC');assert.equal(r.headers['Cache-Control'],'no-store, max-age=0');
  stub(rows.map(({s,i,T,...r})=>r));r=await invoke('/api/eai-candles?coin=BTC&interval=15m');assert.equal(r.statusCode,200);assert.equal(r.body.provenance,undefined);assert.equal(r.body.candles[0].s,undefined);
  stub(rows.map(({s,i,T,...r})=>r));r=await invoke('/api/eai-candles?coin=BTC&interval=15m&provenance=tp15-v1');assert.equal(r.statusCode,502);assert.deepEqual(r.body.candles,[]);
});
test('browser enables strict provenance only for 15m and version-bumps TP helper',()=>{
  const h=fs.readFileSync(path.join(__dirname,'..','eai-live.html'),'utf8');
  assert.match(h,/tf==='15m'\?'&provenance=tp15-v1':''/);
  assert.match(h,/chartIntelligence\.evidence\(d,pair,Date\.now\(\)\)/);assert.match(h,/chartIntelligence\.open\(pair,window\)/);
  assert.match(h,/eai-tp15\.js\?v=3/);
});
