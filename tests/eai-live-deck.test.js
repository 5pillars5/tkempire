'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const market=require('../api/eai-market.js');
const candles=require('../api/eai-candles.js');
const {EAI_UNIVERSE}=require('../lib/eai-market-core.js');
const root=path.join(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
const oldFetch=global.fetch;
test.after(()=>{global.fetch=oldFetch;});
function res(){return {headers:{},statusCode:null,setHeader(k,v){this.headers[k]=v;return this},status(n){this.statusCode=n;return this},json(v){this.body=v;return this}};}
async function call(h,url,method='GET'){const r=res();await h({url,method},r);return r;}
function upstream(body){return async(url,opts)=>{upstream.last={url,opts};return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(body)};};}

test('EAI universe is the fixed 15 pairs from the EAI state file',()=>{
  const state=JSON.parse(read('data/eai_state.json'));
  assert.equal(EAI_UNIVERSE.length,15);
  assert.deepEqual([...EAI_UNIVERSE].sort(),Object.keys(state.coin_memory).sort());
  assert.ok(Object.isFrozen(EAI_UNIVERSE));
});

test('market route returns only the EAI universe with validated numbers',async()=>{
  const universe=[{name:'BTC'},{name:'ETH'},{name:'SECRET'},{name:'SOL'}];
  const ctx=[{markPx:'47000.5',prevDayPx:'46000',dayNtlVlm:'1000000',funding:'0.0000125',openInterest:'10'},
    {markPx:'1400',prevDayPx:'1420',dayNtlVlm:'500',funding:'-0.00001',openInterest:'2'},
    {markPx:'9',prevDayPx:'9',dayNtlVlm:'1',funding:'0',openInterest:'1'},
    {markPx:'not-a-number',prevDayPx:'59',dayNtlVlm:'1',funding:'0',openInterest:'1'}];
  global.fetch=upstream([{universe},ctx]);
  const r=await call(market,'/api/eai-market?assets=SECRET');
  assert.equal(r.statusCode,200);
  assert.equal(r.body.schema_version,1);assert.equal(r.body.status,'ok');
  assert.equal(r.body.source,'HYPERLIQUID_PERP_CONTEXT');
  assert.deepEqual(Object.keys(r.body.assets).sort(),['BTC','ETH']);
  assert.equal(r.body.assets.BTC.mark,47000.5);
  assert.equal(r.body.assets.BTC.open_interest_usd,470005);
  assert.equal(r.body.assets.ETH.funding_hourly,-0.00001);
  assert.ok(r.body.unavailable.includes('SOL'));
  assert.equal(Object.hasOwn(r.body.assets,'SECRET'),false);
  assert.equal(JSON.parse(upstream.last.opts.body).type,'metaAndAssetCtxs');
  assert.equal(upstream.last.url,'https://api.hyperliquid.xyz/info');
  assert.equal(r.headers['Cache-Control'],'no-store, max-age=0');
});

test('market route fails closed on malformed or failed upstream',async()=>{
  global.fetch=upstream({nope:true});
  assert.equal((await call(market,'/api/eai-market')).statusCode,502);
  global.fetch=async()=>{throw new Error('down')};
  const r=await call(market,'/api/eai-market');
  assert.equal(r.statusCode,502);assert.deepEqual(r.body.assets,{});
  assert.equal((await call(market,'/api/eai-market','POST')).statusCode,405);
});

test('candles route only serves whitelisted coins and drops invalid candles',async()=>{
  assert.equal((await call(candles,'/api/eai-candles?coin=PEPE')).statusCode,400);
  assert.equal((await call(candles,'/api/eai-candles')).statusCode,400);
  const now=Date.now(),rows=[];
  for(let i=20;i>0;i--){const t=Math.floor((now-i*300000)/300000)*300000;rows.push({t,o:'100',h:'101',l:'99',c:'100.5',v:'3'});}
  rows.push({t:now-60000,o:'100',h:'99',l:'101',c:'100',v:'1'}); // high < low: dropped
  rows.push({t:'x',o:'1',h:'1',l:'1',c:'1',v:'1'}); // bad time: dropped
  global.fetch=upstream(rows);
  const r=await call(candles,'/api/eai-candles?coin=btc');
  assert.equal(r.statusCode,200);assert.equal(r.body.coin,'BTC');assert.equal(r.body.candles.length,20);
  const req=JSON.parse(upstream.last.opts.body);
  assert.equal(req.type,'candleSnapshot');assert.equal(req.req.coin,'BTC');assert.equal(req.req.interval,'5m');
  global.fetch=upstream(rows.slice(0,3));
  assert.equal((await call(candles,'/api/eai-candles?coin=ETH')).statusCode,502);
});

test('candles route serves only whitelisted timeframes and asks upstream for the chosen one',async()=>{
  assert.equal((await call(candles,'/api/eai-candles?coin=BTC&interval=3m')).statusCode,400);
  assert.equal((await call(candles,'/api/eai-candles?coin=BTC&interval=__proto__')).statusCode,400);
  const now=Date.now(),rows=[];
  for(let i=30;i>0;i--){rows.push({t:Math.floor((now-i*3600000)/3600000)*3600000,o:'100',h:'101',l:'99',c:'100.5',v:'3'});}
  global.fetch=upstream(rows);
  for(const [iv,ms] of [['1H',3600000],['4h',14400000],['1d',86400000],['1m',60000],['15m',900000]]){
    const r=await call(candles,'/api/eai-candles?coin=ETH&interval='+iv);
    const req=JSON.parse(upstream.last.opts.body);
    assert.equal(req.req.interval,iv.toLowerCase());
    assert.ok(Math.abs((req.req.endTime-req.req.startTime)-305*ms)<5000,iv);
    if(r.statusCode===200){assert.equal(r.body.interval,iv.toLowerCase());assert.equal(r.body.step_ms,ms);}
  }
  global.fetch=upstream(rows);
  const r=await call(candles,'/api/eai-candles?coin=ETH&interval=1h');
  assert.equal(r.statusCode,200);assert.equal(r.body.candles.length,30);
});

test('EAI Live Deck page is paper-labelled, uses only real sources and makes no performance claims',()=>{
  const html=read('eai-live.html');
  assert.match(html,/PAPER · RESEARCH ONLY/);
  for(const src of ['/api/eai-market','/api/eai-candles','/api/genesis/signals','/data/eai_state.json'])assert.ok(html.includes(src),src);
  assert.match(html,/href="\/results\.html"/);
  assert.doesNotMatch(html,/73%|\b\d{2}(?:\.\d)?% win|win rate of|Guaranteed (?:returns|profits?)|\$297|seats? (?:left|taken)/i);
  assert.doesNotMatch(html,/Math\.random\(\)[^;]*\b(?:p|price|mark|vol|score|confidence)\s*[*+]/);
  assert.doesNotMatch(html,/function sim\(|Simulated feed|genCandles/);
  assert.doesNotMatch(html,/GENESIS_AUTO_VIEW_KEY|GENESIS_AUTO_MONITOR_TOKEN|private_key|exchangeOrder/i);
  const scripts=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(m=>!/\bsrc\s*=/.test(m[1])).map(m=>m[2]);
  assert.ok(scripts.length>0);
  for(const s of scripts)assert.doesNotThrow(()=>new vm.Script(s));
});

test('EAI Live Deck is in the shared site map',()=>{
  assert.match(read('assets/js/site-tabs.js'),/\['EAI Live Deck','\/eai-live\.html','genesis'\]/);
});

test('chart setups are walk-forward: later candles never change earlier markers',()=>{
  const {computeSetups}=require('../assets/js/eai-setups.js');
  let p=100;const c=[];
  for(let i=0;i<300;i++){const o=p;p=p*(1+0.004*Math.sin(i/7)+0.0015*Math.cos(i*1.3));c.push({t:i*300000,o,h:Math.max(o,p)*1.001,l:Math.min(o,p)*.999,c:p});}
  const full=computeSetups(c);
  assert.ok(full.length>3&&full.length<60,'reasonable number of setups: '+full.length);
  for(const m of [40,77,123,200,251,299]){
    const part=computeSetups(c.slice(0,m));
    // The last candle of any slice is live; markers need one more closed candle to confirm.
    assert.deepEqual(part,full.filter(s=>s.i<=m-2),'slice '+m);
  }
  for(const s of full){
    assert.ok(['BUY','SELL'].includes(s.side));assert.ok(s.touches>=2);assert.ok(s.i<=c.length-2);
    if(s.side==='BUY')assert.ok(s.price>s.level*(1-0.01));else assert.ok(s.price<s.level*(1+0.01));
  }
  assert.deepEqual(computeSetups([]),[]);assert.deepEqual(computeSetups(c.slice(0,5)),[]);
});

test('setup markers are labelled as a chart study, not Genesis signals or advice',()=>{
  const html=read('eai-live.html');
  assert.match(html,/src="\/assets\/js\/eai-setups\.js\?v=5"/);
  assert.match(html,/not Genesis signals and not advice/);
  assert.match(html,/chart study, not a Genesis signal/);
  assert.doesNotThrow(()=>new vm.Script(read('assets/js/eai-setups.js')));
});

test('take-profit targets are fixed at confirmation and outcomes are tracked conservatively',()=>{
  const S=require('../assets/js/eai-setups.js');
  const flat=(t,o,h,l,c)=>({t,o,h,l,c});
  const c=[];for(let i=0;i<30;i++)c.push(flat(i,100,101,99,100));
  const buy=S.withTargets({i:20,t:20,side:'BUY',kind:'support bounce',level:100.4,touches:3,price:100},c);
  assert.equal(buy.atr,2);                       // true range 2 on every candle
  assert.equal(buy.stop,99);                     // risk clamped up to 0.5 ATR = 1
  assert.deepEqual(buy.targets,[101,102,103]);   // 1R, 2R, 3R
  const sell=S.withTargets({i:20,t:20,side:'SELL',kind:'breakdown',level:120,touches:2,price:100},c);
  assert.equal(sell.risk,4);assert.equal(sell.stop,104);assert.deepEqual(sell.targets,[96,92,88]); // risk clamped down to 2 ATR
  // outcome: TP1 then TP2, then a candle touching both stop and TP3 counts as the stop
  const run=c.slice(0,21).concat([flat(21,100,101.2,99.6,101),flat(22,101,102.1,100.5,102),flat(23,102,103.5,98.9,99),flat(24,99,99.5,99,99)]);
  const o=S.trackOutcome(buy,run,false);
  assert.deepEqual(o.hits.map(h=>[h.n,h.i]),[[1,21],[2,22]]);
  assert.equal(o.stopped.i,23);assert.equal(o.status,'stopped after TP2');
  // the live candle only counts when asked
  const live=c.slice(0,21).concat([flat(21,100,100.5,99.5,100),flat(22,100,101.5,100,101)]);
  assert.equal(S.trackOutcome(buy,live,false).status,'open');
  assert.equal(S.trackOutcome(buy,live,true).status,'TP1 reached');
  assert.equal(S.trackOutcome({i:1},c,true).status,'none');
});

test('targets are walk-forward too: later candles never move an earlier stop or target',()=>{
  const S=require('../assets/js/eai-setups.js');
  let p=100;const c=[];
  for(let i=0;i<300;i++){const o=p;p=p*(1+0.004*Math.sin(i/7)+0.0015*Math.cos(i*1.3));c.push({t:i,o,h:Math.max(o,p)*1.001,l:Math.min(o,p)*.999,c:p});}
  const full=S.computeSetups(c).map(z=>S.withTargets(z,c));
  for(const m of [90,180,260]){
    const part=S.computeSetups(c.slice(0,m)).map(z=>S.withTargets(z,c.slice(0,m)));
    assert.deepEqual(part,full.filter(z=>z.i<=m-2));
  }
});

test('gold spot-referenced perpetual: chart-only market served from the trade[XYZ] gold perp, kept out of the EAI universe',async()=>{
  const {EXTRA_MARKETS,EAI_UNIVERSE:U}=require('../lib/eai-market-core.js');
  assert.equal(EXTRA_MARKETS.GOLD.hl,'xyz:GOLD');assert.equal(U.includes('GOLD'),false);
  // candles: GOLD maps to xyz:GOLD upstream
  const now=Date.now(),rows=[];
  for(let i=20;i>0;i--)rows.push({t:Math.floor((now-i*3600000)/3600000)*3600000,o:'4070',h:'4080',l:'4060',c:'4075',v:'3'});
  global.fetch=upstream(rows);
  const r=await call(candles,'/api/eai-candles?coin=gold&interval=1h');
  assert.equal(r.statusCode,200);assert.equal(r.body.coin,'GOLD');
  assert.equal(JSON.parse(upstream.last.opts.body).req.coin,'xyz:GOLD');
  // market: GOLD comes only from the xyz dex response; a failing xyz dex never breaks crypto
  const main=[{universe:[{name:'BTC'},{name:'GOLD'}]},[{markPx:'50000',prevDayPx:'49000',dayNtlVlm:'1',funding:'0',openInterest:'1'},{markPx:'1',prevDayPx:'1',dayNtlVlm:'1',funding:'0',openInterest:'1'}]];
  const xyz=[{universe:[{name:'xyz:SP500'},{name:'xyz:GOLD'}]},[{markPx:'6000',prevDayPx:'5990',dayNtlVlm:'5',funding:'0',openInterest:'1'},{markPx:'4073.5',prevDayPx:'4010',dayNtlVlm:'52460000',funding:'0.000006',openInterest:'34000'}]];
  global.fetch=async(url,opts)=>{const b=JSON.parse(opts.body);return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(b.dex==='xyz'?xyz:main)};};
  let m=await call(market,'/api/eai-market');
  assert.equal(m.statusCode,200);assert.equal(m.body.assets.GOLD.mark,4073.5);assert.equal(m.body.assets.GOLD.prev_day,4010);assert.equal(m.body.assets.BTC.mark,50000);
  global.fetch=async(url,opts)=>{const b=JSON.parse(opts.body);if(b.dex==='xyz')throw new Error('down');return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(main)};};
  m=await call(market,'/api/eai-market');
  assert.equal(m.statusCode,200);assert.equal(Object.hasOwn(m.body.assets,'GOLD'),false);assert.ok(m.body.unavailable.includes('GOLD'));assert.equal(m.body.assets.BTC.mark,50000);
  // page: GOLD tab, labelled source, excluded from the 15-pair stats
  const html=read('eai-live.html');
  assert.match(html,/\['BTC','ETH','SOL','XRP','GOLD','EUR','JPY'\]/);assert.match(html,/gold perp \(trade\[XYZ\]\), XAU\/USD spot reference; contract prices/);
  assert.match(html,/function paintTile\(x\)\{if\(x\.extra\)return;/);
});

test('FX: EUR/USD and USD/JPY perps are chart-only, mapped to trade[XYZ], and weekends are handled',async()=>{
  const {EXTRA_MARKETS,EAI_UNIVERSE:U}=require('../lib/eai-market-core.js');
  const S=require('../assets/js/eai-setups.js');
  assert.equal(EXTRA_MARKETS.EUR.hl,'xyz:EUR');assert.equal(EXTRA_MARKETS.JPY.hl,'xyz:JPY');
  assert.equal(U.includes('EUR')||U.includes('JPY'),false);
  const now=Date.now(),rows=[];
  for(let i=20;i>0;i--)rows.push({t:Math.floor((now-i*3600000)/3600000)*3600000,o:'1.1420',h:'1.1430',l:'1.1410',c:'1.1425',v:'3'});
  global.fetch=upstream(rows);
  for(const [q,hl] of [['eur','xyz:EUR'],['JPY','xyz:JPY']]){
    const r=await call(candles,'/api/eai-candles?coin='+q+'&interval=1h');
    assert.equal(r.statusCode,200);assert.equal(JSON.parse(upstream.last.opts.body).req.coin,hl);
  }
  const main=[{universe:[{name:'BTC'}]},[{markPx:'50000',prevDayPx:'49000',dayNtlVlm:'1',funding:'0',openInterest:'1'}]];
  const xyz=[{universe:[{name:'xyz:GOLD'},{name:'xyz:EUR'},{name:'xyz:JPY'}]},[{markPx:'4073',prevDayPx:'4010',dayNtlVlm:'1',funding:'0',openInterest:'1'},{markPx:'1.1425',prevDayPx:'1.1410',dayNtlVlm:'960500',funding:'0.0000019',openInterest:'9000000'},{markPx:'162.51',prevDayPx:'162.30',dayNtlVlm:'500000',funding:'0',openInterest:'50000'}]];
  global.fetch=async(url,opts)=>{const b=JSON.parse(opts.body);return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(b.dex==='xyz'?xyz:main)};};
  const m=await call(market,'/api/eai-market');
  assert.equal(m.body.assets.EUR.mark,1.1425);assert.equal(m.body.assets.JPY.mark,162.51);assert.equal(m.body.assets.GOLD.mark,4073);
  // New York close Friday 17:00 to Sunday 17:00, daylight saving aware
  const c=t=>S.fxClosed(Date.parse(t));
  assert.equal(c('2026-12-11T21:59:00Z'),false);assert.equal(c('2026-12-11T22:00:00Z'),true);   // winter: 17:00 EST = 22:00 UTC
  assert.equal(c('2026-12-12T12:00:00Z'),true);assert.equal(c('2026-12-13T22:00:00Z'),false);
  assert.equal(c('2026-07-10T20:59:00Z'),false);assert.equal(c('2026-07-10T21:00:00Z'),true);   // summer: 17:00 EDT = 21:00 UTC
  assert.equal(c('2026-12-09T15:00:00Z'),false);
  const html=read('eai-live.html');
  assert.match(html,/NAME=\{EUR:'EUR\/USD',JPY:'USD\/JPY'\}/);
  assert.match(html,/FX closed/);assert.match(html,/computeSetups\(src,/);
});

test('FX levels and touches follow FX candle ranges, not the crypto-sized 0.15% minimum',()=>{
  const S=require('../assets/js/eai-setups.js');
  // USD/JPY-like 1m series: candles span ~0.01%, far below 0.15%
  let p=161.4;const c=[];
  for(let i=0;i<300;i++){const o=p;p=p*(1+0.00012*Math.sin(i/6)+0.00004*Math.cos(i*1.7));c.push({t:i*60000,o,h:Math.max(o,p)*1.00003,l:Math.min(o,p)*0.99997,c:p});}
  const def=S.computeSetups(c),fx=S.computeSetups(c,{minTol:0.00005});
  assert.deepEqual(S.computeSetups(c,{minTol:0.0015}),def);          // default unchanged (scanner/scorecard)
  assert.notDeepEqual(fx,def);
  // with the FX floor, a support bounce's wick really reaches its level (within a few candle ranges)
  const avg=c.reduce((s,k)=>s+(k.h-k.l)/k.c,0)/c.length;
  for(const z of fx.filter(z=>z.kind==='support bounce'))assert.ok(Math.abs(c[z.i-1].l-z.level)/z.level<=avg*1.5,'bounce wick reaches the level');
  const html=read('eai-live.html');
  assert.match(html,/lvTol=Math\.max\(FX\[chartPair\]\?\.00005:\.0015,rp\*\.35\)/);
  assert.match(html,/computeSetups\(src,FX\[chartPair\]\?\{minTol:\.00005\}:undefined\)/);
});


test('chart source status reserves the live, loading and unavailable footprints without hiding the active caption',()=>{
  const html=read('eai-live.html');
  assert.match(html,/#chSourceSlot\{display:grid;grid-template-columns:minmax\(0,1fr\)/);
  assert.match(html,/#chSourceSlot>span\{grid-area:1\/1/);
  assert.match(html,/#chSourceSlot>\[aria-hidden=true\]\{visibility:hidden!important/);
  assert.match(html,/<span class="small" id="chSourceSlot"><span id="chSrcReserve" aria-hidden="true">Live 5m candles · Hyperliquid<\/span><span aria-hidden="true">Loading candles…<\/span><span aria-hidden="true">Candles unavailable<\/span><span id="chSrc">Loading candles…<\/span><\/span>/);
  assert.ok(html.includes("$('chSrcReserve').textContent=chartSourceCaption(chartPair,chartTF)"));
  assert.ok(html.includes("$('chSrc').textContent=chartSourceCaption(pair,tf)"));
  assert.ok(html.includes("$('chSrc').textContent='Candles unavailable'"));
});
