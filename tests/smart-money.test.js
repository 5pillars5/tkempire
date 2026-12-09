'use strict';
const test=require('node:test');const assert=require('node:assert');
const core=require('../ops/smart-money-v1/core.js');
const watch=require('../ops/smart-money-v1/watch.js');
const api=require('../api/smart-money.js');
const A=i=>'0x'+String(i).padStart(40,'a');
const row=(i,o={})=>({ethAddress:A(i),accountValue:String(o.acct??1e6),displayName:o.name??null,windowPerformances:[
  ['day',{pnl:'1',roi:'0',vlm:'1'}],['week',{pnl:'1',roi:String(o.wk??0.02),vlm:'1'}],
  ['month',{pnl:String(o.mp??1e5),roi:String(o.mr??0.2),vlm:String(o.vlm??5e6)}],['allTime',{pnl:String(o.ap??5e5),roi:String(o.ar??1),vlm:'1'}]]});
const pos=(coin,szi,entry,value)=>({position:{coin,szi:String(szi),entryPx:String(entry),positionValue:String(value),unrealizedPnl:'0',leverage:{value:5}}});

test('winners: consistent, sizeable, not market makers, ranked',()=>{
  const rows=[row(1,{mr:0.5}),row(2,{mr:0.1}),row(3,{acct:5e4}),row(4,{mp:-1}),row(5,{ap:-1}),row(6,{vlm:1e10}),row(7,{mr:50}),row(8,{wk:-0.5}),{ethAddress:'bad'},row(9,{mr:0.3,name:'<b>x</b>'})];
  const w=core.selectWinners(rows);
  assert.deepEqual(w.map(x=>x.address),[A(1),A(9),A(2)]);assert.deepEqual(w.map(x=>x.rank),[1,2,3]);
  assert.equal(core.selectWinners(Array.from({length:50},(_,i)=>row(i+1))).length,core.WATCH_SIZE);
});

test('positions, diff and paper copies (late entry, slippage, fees)',()=>{
  const p=core.positions({assetPositions:[pos('BTC',2,50000,100000),pos('ETH',-10,2000,20000),pos('xyz:GOLD',1,1,1)]});
  assert.deepEqual(Object.keys(p),['BTC','ETH']);assert.equal(p.ETH.side,'SHORT');assert.equal(p.ETH.size,10);
  const d=core.diff({BTC:{side:'LONG'},SOL:{side:'LONG'}},{BTC:{side:'SHORT',value:1},ETH:{side:'LONG',value:1}});
  assert.deepEqual(d.map(e=>e.type+e.coin+e.side),['closeBTCLONG','openBTCSHORT','openETHLONG','closeSOLLONG']);
  const book={open:[],closed:[]};
  core.applyEvents(book,A(1),[{type:'open',coin:'BTC',side:'LONG',value:1e5,entry:49000}],{BTC:'50000'},'t1');
  assert.equal(book.open[0].entry,50000*(1+core.SLIPPAGE));
  core.applyEvents(book,A(1),[{type:'open',coin:'ETH',side:'LONG',value:1000,entry:1}],{ETH:'2000'},'t1');   // too small: no copy
  assert.equal(book.open.length,1);
  const ev=core.applyEvents(book,A(1),[{type:'close',coin:'BTC',side:'LONG',value:1e5,entry:49000}],{BTC:'51000'},'t2');
  const want=51000*(1-core.SLIPPAGE)/(50000*(1+core.SLIPPAGE))-1-core.FEE_ROUND_TRIP;
  assert.ok(Math.abs(ev[0].copy.ret-want)<1e-6);assert.equal(book.open.length,0);
  const s=core.stats([...book.closed,{address:A(2),ret:-0.01}]);
  assert.equal(s.overall.copies,2);assert.equal(s.wallets[A(1)].verified,false);assert.equal(s.wallets[A(1)].win_rate,1);
});

test('round: first look is a silent baseline, then opens/closes become events; dropped wallets are closed out',()=>{
  const W=[{address:A(1),rank:1},{address:A(2),rank:2}];
  let r=core.round(null,W,{[A(1)]:{BTC:{side:'LONG',value:1e5,entry:1}},[A(2)]:{}},{BTC:'100'},'t0');
  assert.equal(r.events.length,0);assert.equal(r.live.open.length,0);
  r=core.round(r.live,W,{[A(1)]:{},[A(2)]:{SOL:{side:'SHORT',value:5e5,entry:60}}},{BTC:'100',SOL:'60'},'t1');
  assert.deepEqual(r.events.map(e=>e.type+e.coin),['closeBTC','openSOL']);assert.equal(r.events[0].copy,null);
  assert.equal(r.live.open.length,1);assert.equal(r.live.events[0].coin,'SOL');
  r=core.round(r.live,[W[0]],{[A(1)]:{}},{SOL:'57'},'t2');
  assert.equal(r.live.open.length,0);assert.equal(r.live.closed.length,1);assert.ok(r.live.closed[0].ret>0);assert.equal(r.live.state[A(2)],undefined);
  const c=core.consensus(W,{[A(1)]:{BTC:{side:'LONG',value:10}},[A(2)]:{BTC:{side:'SHORT',value:4},ETH:{side:'LONG',value:1}}});
  assert.deepEqual(c[0],{coin:'BTC',long_n:1,short_n:1,long_usd:10,short_usd:4});
});

test('telegram: TK Empire style, escaped, labelled paper-only',()=>{
  const w={month:{pnl:2.1e6,roi:0.38},all_time:{pnl:9.8e6}};
  const o=core.describe({type:'open',coin:'BTC',side:'LONG',value:1.2e6,entry:50120,lev:5,rank:3,name:'<evil>',address:A(1),copy:{entry:50150}},w);
  assert.match(o,/🐋 <b>TK EMPIRE SMART MONEY<\/b> 🐋\n🟢 <b>LONG OPENED<\/b> — BTC  \|  👤 #3 &lt;evil&gt;/);
  assert.match(o,/💰 Size: \$1.20M @ \$50,120 · 5x\n📊 Their month: \$2.10M \(\+38.0%\) · all-time \$9.80M\n📋 Paper copy opened at \$50,150/);
  assert.match(o,/Paper copy only · Not advice\n👑 TK Empire — Built for Legacy$/);
  const c=core.describe({type:'close',coin:'SOL',side:'SHORT',rank:1,address:A(2),copy:{entry:60,exit:57,ret:0.049}});
  assert.match(c,/⚪ <b>SHORT CLOSED<\/b> — SOL  \|  👤 #1 0xaaaa…aaa2\n📋 Paper copy: \$60.0000 → \$57.0000  \(\+4.9% after fees\)/);
});

test('watcher: refreshes watchlist, writes only on change, pings only when enabled',async()=>{
  const files={};const pings=[];let lb=0;
  const io={read:async p=>files[p]?JSON.parse(JSON.stringify(files[p])):null,store:async(p,o)=>{files[p]=JSON.parse(JSON.stringify(o));},
    leaderboard:async()=>{lb++;return Array.from({length:8},(_,i)=>row(i+1));},mids:async()=>({BTC:'100'}),notify:async t=>pings.push(t)};
  let held={};io.snapshot=async a=>held[a]||{};
  const env={GITHUB_TOKEN:'x',SMART_MONEY_ALERTS_ENABLED:'true'};const t0=Date.parse('2026-12-09T20:00:00Z');
  await watch.run({env,now:t0,io});
  assert.equal(lb,1);assert.equal(files['WATCHLIST.json'].wallets.length,8);assert.ok(files['LIVE.json']);
  await watch.run({env,now:t0+3e5,io});assert.equal(files['LIVE.json'].updated_at,new Date(t0).toISOString());   // nothing new: no write
  held={[A(1)]:{BTC:{side:'LONG',value:3e5,entry:99,size:1,upnl:0}}};
  const r=await watch.run({env,now:t0+6e5,io});
  assert.equal(r.events.length,1);assert.equal(pings.length,1);assert.match(pings[0],/LONG OPENED/);assert.equal(files['LIVE.json'].open.length,1);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:t0+21*3600e3,io});assert.equal(lb,2);assert.equal(pings.length,1);
  await assert.rejects(watch.run({env:{GITHUB_TOKEN:'x',GITHUB_EVENT_NAME:'pull_request'},io}),/PR_WRITE_DISABLED/);
});

test('API: live positions of the watchlist, consensus, events, paper record',async()=>{
  api._reset();
  const W={updated_at:'2026-12-09T00:00:00Z',ranked_from:48000,wallets:[1,2,3].map(i=>({rank:i,address:A(i),name:null,account:1e6,month:{pnl:1,roi:.1},all_time:{pnl:1,roi:1}}))};
  const L={events:[{at:'t',type:'open',coin:'BTC',side:'LONG',rank:1,address:A(1),value:3e5,copy:{entry:100}},{type:'open',coin:'<x>',side:'LONG'}],open:[{}],stats:{overall:{copies:0},wallets:{}},baseline_done:{[A(1)]:'2026-12-09T20:00:00Z'}};
  api._io={raw:async n=>n==='WATCHLIST.json'?W:L,snapshot:async a=>a===A(3)?null:{BTC:{side:a===A(1)?'LONG':'SHORT',value:1e5,upnl:5,entry:1}}};
  const mk=()=>({headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.code=n;return this},json(b){this.body=b;return this}});
  let r=mk();await api({method:'GET'},r);
  assert.equal(r.code,200);assert.equal(r.body.snapshots_ok,2);assert.equal(r.body.wallets.length,3);assert.equal(r.body.wallets[2].live,false);
  assert.deepEqual(r.body.consensus[0],{coin:'BTC',long_n:1,short_n:1,long_usd:1e5,short_usd:1e5});
  assert.equal(r.body.events.length,1);assert.equal(r.body.paper.open,1);assert.equal(r.body.paper.since,'2026-12-09T20:00:00Z');
  assert.match(r.headers['Cache-Control'],/s-maxage=60/);
  api._reset();api._io={raw:async()=>null};r=mk();await api({method:'GET'},r);assert.equal(r.code,503);
  r=mk();await api({method:'POST'},r);assert.equal(r.code,405);
  api._io=undefined;api._reset();
});
