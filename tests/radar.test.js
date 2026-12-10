'use strict';
const test=require('node:test');const assert=require('node:assert');
const R=require('../lib/radar-core.js');
const watch=require('../ops/radar-v1/watch.js');
const api=require('../api/radar.js');
const NOW=Date.parse('2026-12-10T01:00:00Z');
const W=i=>'0x'+String(i).padStart(40,'b');
const mkt=(id,q,o={})=>({conditionId:id,question:q,slug:'s-'+id,active:true,closed:false,endDate:'2027-01-30T00:00:00Z',outcomes:'["Yes","No"]',outcomePrices:JSON.stringify([String(o.yes??0.4),String(1-(o.yes??0.4))]),
  clobTokenIds:'["y'+id+'","n'+id+'"]',volume24hr:o.vol??100000,oneHourPriceChange:o.d1h??0,oneDayPriceChange:o.d24h??0.05,groupItemTitle:o.label});
const ev=(title,markets)=>({title,slug:title.toLowerCase().replace(/\W+/g,'-'),closed:false,markets});
const EVENTS=[ev('Fed decision in January?',[mkt('f1','Will the Fed cut 25 bps?',{yes:.3,label:'25 bps decrease'}),mkt('f2','No change?',{yes:.65}),mkt('f3','50+ bps cut?',{yes:.03}),mkt('f4','Hike?',{yes:.02})]),
  ev('Bitcoin Up or Down - 5PM',[mkt('x1','Bitcoin up or down?')]),ev('US strikes Iran by March?',[mkt('w1','US strikes Iran by March 31?',{yes:.22,d1h:.06,vol:5e5})]),
  ev('Taylor Swift album',[mkt('z1','New album?')]),ev('Old',[{...mkt('o1','Fed cut?'),endDate:'2026-01-01T00:00:00Z'}])];

test('markets: only money-moving topics, no coin-flip markets, top 3 per multi-outcome event',()=>{
  const m=R.marketsFrom(EVENTS,NOW);
  assert.deepEqual(m.map(x=>x.id),['f2','f1','f3','w1']);
  assert.equal(m.find(x=>x.id==='w1').cat,'war');assert.equal(m.find(x=>x.id==='f1').cat,'fed');assert.equal(m[1].label,'25 bps decrease');
  assert.equal(m[0].token_yes,'yf2');
});

test('bets and wallets: direction, fresh / sharp / whale flags',()=>{
  const m={id:'f1',outcomes:['Yes','No']};
  const t=(o)=>({proxy_wallet:W(1),side:'BUY',size:20000,price:0.5,timestamp:NOW/1000-60,outcome:'Yes',transaction_hash:'0xa',pseudonym:'Quiet-Fox',...o});
  assert.equal(R.bet(t(),m).toward_yes,true);assert.equal(R.bet(t({outcome:'No'}),m).toward_yes,false);assert.equal(R.bet(t({side:'SELL',outcome:'No'}),m).toward_yes,true);
  assert.equal(R.bet(t(),m).usd,10000);assert.equal(R.bet(t({proxy_wallet:'nope'}),m),null);
  const fresh=R.profile({data:{trades:4,join_date:NOW/1000-2*86400,all_time_pnl:{realized_pnl:-10}}},NOW);
  assert.deepEqual([fresh.fresh,fresh.sharp,fresh.age_days],[true,false,2]);
  const sharp=R.profile({data:{trades:900,join_date:NOW/1000-400*86400,all_time_pnl:{realized_pnl:250000}}},NOW);
  assert.deepEqual([sharp.fresh,sharp.sharp],[false,true]);
  assert.deepEqual(R.flags({usd:60000},sharp),['SHARP','WHALE']);assert.deepEqual(R.flags({usd:6000},{fresh:false,sharp:false}),[]);
});

function fakeGet(over={}){
  const calls=[];
  const get=async url=>{calls.push(url);
    if(url.includes('/events?'))return url.includes('tag_slug=fed&')?EVENTS:[];
    if(url.includes('/trades?'))return url.includes('condition=f1')?{data:[
      {proxy_wallet:W(1),side:'BUY',size:80000,price:0.3,timestamp:NOW/1000-600,outcome:'Yes',transaction_hash:'0xfresh',pseudonym:'Quiet-Fox'},
      {proxy_wallet:W(2),side:'BUY',size:30000,price:0.3,timestamp:NOW/1000-900,outcome:'No',transaction_hash:'0xsmall'},
      {proxy_wallet:W(3),side:'BUY',size:100,price:0.3,timestamp:NOW/1000-900,outcome:'No',transaction_hash:'0xtiny'}]}:{data:[]};
    if(url.includes('/user-stats?'))return url.includes(W(1))?{data:{trades:3,join_date:NOW/1000-86400,all_time_pnl:{realized_pnl:0}}}:{data:{trades:500,join_date:NOW/1000-500*86400,all_time_pnl:{realized_pnl:100}}};
    if(url.includes('/prices-history?'))return {data:[.2,.22,.25,.3].map((p,i)=>({timestamp:i,price:p}))};
    if(url.includes('/markets?condition_ids='))return over.gamma||null;
    return null;};
  return {get,calls};
}
test('scan: flags the fresh wallet\'s $24K YES bet, tallies flow, adds sparklines and categories',async()=>{
  const {get}=fakeGet();const r=await R.scan(get,NOW);
  assert.equal(r.alerts.length,1);const a=r.alerts[0];
  assert.deepEqual([a.tx,a.flags,a.usd,a.toward_yes,a.cat],['0xfresh',['FRESH'],24000,true,'fed']);
  const f1=r.markets.find(m=>m.id==='f1');assert.deepEqual([f1.bets_24h,f1.flow_yes,f1.flow_no,f1.alerts],[2,24000,9000,1]);
  assert.deepEqual(f1.spark,[.2,.22,.25,.3]);
  assert.equal(r.cats.find(c=>c.id==='fed').alerts,1);assert.equal(r.cats.length,6);
  assert.equal(await R.scan(async()=>null,NOW),null);
});

test('recorder: archives each lead once, scores it 24h later, snapshots odds hourly, pings only when enabled',async()=>{
  const files={};const pings=[];const fg=fakeGet({gamma:[{outcomePrices:'["0.45","0.55"]'}]});
  const io={read:async p=>files[p]?JSON.parse(JSON.stringify(files[p])):null,store:async(p,o)=>{files[p]=JSON.parse(JSON.stringify(o));},get:fg.get,notify:async t=>pings.push(t)};
  await watch.run({env:{GITHUB_TOKEN:'x',RADAR_ALERTS_ENABLED:'true'},now:NOW,io});
  const h=files['history/2026-12-10.json'];assert.equal(h.alerts.length,1);assert.equal(h.alerts[0].after24h,null);
  assert.equal(pings.length,0);   // $24K is under the $25K ping bar
  assert.equal(files['snapshots/2026-12-10.json'].snapshots.length,1);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+10*60000,io});
  assert.equal(files['history/2026-12-10.json'].alerts.length,1);assert.equal(files['snapshots/2026-12-10.json'].snapshots.length,1);
  // a day later the market has dropped out of the scan, so the follow-up asks Gamma directly
  const io2={...io,get:async u=>u.includes('/events?')?[]:fg.get(u)};
  await assert.rejects(watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+25*3600e3,io:io2}),/RADAR_SCAN_EMPTY/);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+25*3600e3,io});
  const a=files['history/2026-12-10.json'].alerts[0];
  assert.equal(a.after24h.right_way,false);assert.equal(a.after24h.yes,0.3);
  const msg=watch.describe({...a,flags:['FRESH'],event:'Fed decision in January?',yes_now:.3,outcomes:['Yes','No'],wallet_profile:{age_days:1,trades:3,pnl:0}},['BTC','Gold']);
  assert.match(msg,/📡 <b>TK EMPIRE RADAR<\/b> 📡\n🆕 FRESH WALLET · <b>\$24.0K<\/b> on <b>YES<\/b>/);assert.match(msg,/🎯 Could move: BTC · Gold/);assert.match(msg,/Built for Legacy$/);
  await assert.rejects(watch.run({env:{GITHUB_TOKEN:'x',GITHUB_EVENT_NAME:'pull_request'},io}),/PR_WRITE_DISABLED/);
});

test('API: serves the scan, caches it, keeps a recent copy if Polymarket hiccups',async()=>{
  api._reset();let n=0;const fg=fakeGet();api._get=async u=>{n++;return fg.get(u);};
  const mk=()=>({headers:{},setHeader(k,v){this.headers[k]=v},status(c){this.code=c;return this},json(b){this.body=b;return this}});
  let r=mk();await api({method:'GET'},r);assert.equal(r.code,200);assert.equal(r.body.alerts.length,1);assert.match(r.headers['Cache-Control'],/s-maxage=120/);
  const calls=n;r=mk();await api({method:'GET'},r);assert.equal(n,calls);
  r=mk();await api({method:'POST'},r);assert.equal(r.code,405);
  api._get=undefined;api._reset();
});
