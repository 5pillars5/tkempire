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

test('bets and wallets: direction, new / thin / sharp / whale flags',()=>{
  const m={id:'f1',outcomes:['Yes','No']};
  const t=(o)=>({proxy_wallet:W(1),side:'BUY',size:20000,price:0.5,timestamp:NOW/1000-60,outcome:'Yes',transaction_hash:'0xa',pseudonym:'Quiet-Fox',...o});
  const b=o=>R.bet(t(o),m,NOW);
  assert.equal(b().toward_yes,true);assert.equal(b({outcome:'No'}).toward_yes,false);assert.equal(b({side:'SELL',outcome:'No'}).toward_yes,true);
  assert.equal(b().usd,10000);assert.equal(b({proxy_wallet:'nope'}),null);
  const nw=R.profile({data:{trades:4,join_date:NOW/1000-2*86400,all_time_pnl:{realized_pnl:-10}}},NOW);
  assert.deepEqual([nw.new_wallet,nw.thin,nw.sharp,nw.age_days],[true,true,false,2]);   // NEW and THIN together
  const sharp=R.profile({data:{trades:900,join_date:NOW/1000-400*86400,all_time_pnl:{realized_pnl:250000}}},NOW);
  assert.deepEqual([sharp.new_wallet,sharp.thin,sharp.sharp],[false,false,true]);
  assert.deepEqual(R.flags({usd:60000},sharp),['SHARP','WHALE']);assert.deepEqual(R.flags({usd:6000},{new_wallet:false,thin:false,sharp:false}),[]);
  assert.deepEqual(R.flags({usd:6000},nw),['NEW','THIN']);
});

test('24h window: by trade time, exact boundary included, skew and bad timestamps handled',()=>{
  const m={id:'f1',outcomes:['Yes','No']},S=NOW/1000;
  const t=ts=>({proxy_wallet:W(1),side:'BUY',size:20000,price:0.5,timestamp:ts,outcome:'Yes',transaction_hash:'0xa'});
  const b=ts=>R.bet(t(ts),m,NOW);
  assert.equal(b(S-86400).at,new Date(NOW-86400000).toISOString());   // exactly 24h old: included
  assert.equal(b(S-86401),null);                                      // 24h + 1s: excluded
  assert.equal(b(S-49*86400),null);                                   // the 49-day-old bet Clu saw: excluded
  assert.equal(b(S+300).at,new Date(NOW+300000).toISOString());       // 5 min ahead: skew, original time kept
  assert.equal(b(S+301),null);                                        // > 5 min ahead: excluded
  for(const bad of [undefined,null,'',0,-5,'abc',NaN,Infinity,true])assert.equal(b(bad),null,String(bad));
  assert.equal(b(String(S-60)).at,new Date(NOW-60000).toISOString()); // numeric string is fine
  assert.equal(R.inWindow(new Date(NOW-86400000).toISOString(),NOW),true);assert.equal(R.inWindow(new Date(NOW-86400001).toISOString(),NOW),false);
  assert.equal(R.inWindow('garbage',NOW),false);
});

test('wallets: unknown age is never NEW; old wallet with few trades is THIN only',()=>{
  const p=d=>R.profile({data:d},NOW);
  const unknown=p({trades:500,all_time_pnl:{realized_pnl:0}});
  assert.deepEqual([unknown.age_days,unknown.new_wallet,unknown.thin],[null,false,false]);
  const unknownThin=p({trades:3});assert.deepEqual([unknownThin.new_wallet,unknownThin.thin],[false,true]);
  const oldThin=p({trades:8,join_date:NOW/1000-300*86400});assert.deepEqual([oldThin.new_wallet,oldThin.thin],[false,true]);
  assert.equal(p({trades:900,join_date:NOW/1000-14*86400}).new_wallet,true);    // exactly 14 days: NEW
  assert.equal(p({trades:900,join_date:NOW/1000-15*86400}).new_wallet,false);
  assert.equal(p({trades:900,join_date:NOW/1000+3*86400}).new_wallet,false);    // future join date: not NEW
  assert.equal(p({trades:16,join_date:NOW/1000-300*86400}).thin,false);
});

test('assemble: stale bets never reach the feed or any 24h total; alerts carry seen_at and the hypothesis label',()=>{
  const mk={id:'f1',cat:'fed',outcomes:['Yes','No'],yes:.3,question:'q'};
  const bet=(tx,at,usd)=>({tx,wallet:W(1),market:'f1',usd,toward_yes:true,at});
  const r=R.assemble({markets:[mk],sparks:{},now:NOW,profiles:{[W(1)]:{new_wallet:false,thin:true,sharp:false,age_days:300,trades:8}},
    bets:[bet('0xin',new Date(NOW-3600e3).toISOString(),10000),bet('0xold',new Date(NOW-49*86400e3).toISOString(),90000),bet('0xbad','nope',90000)]});
  assert.deepEqual(r.alerts.map(a=>a.tx),['0xin']);
  assert.deepEqual(r.alerts[0].flags,['THIN']);assert.equal(r.alerts[0].seen_at,new Date(NOW).toISOString());
  assert.equal(r.alerts[0].score,10);   // THIN gets no boost
  const m=r.markets[0];assert.deepEqual([m.bets_24h,m.flow_yes,m.alerts],[1,10000,1]);
  assert.equal(r.cats.find(c=>c.id==='fed').alerts,1);assert.equal(r.window_hours,24);
  for(const c of r.cats){assert.equal(c.moves_basis,'hypothesis');assert.equal(c.moves_note,'Possible link · unmeasured');}
});

test('unknown values stay unknown: null / blank / boolean trade counts are not THIN, null timestamps are dropped',()=>{
  for(const v of [null,undefined,'','  ',true,false,'abc',-1]){
    const p=R.profile({data:{trades:v,join_date:NOW/1000-300*86400}},NOW);
    assert.equal(p.trades,null,String(v));assert.equal(p.thin,false,String(v));assert.equal(p.new_wallet,false,String(v));
  }
  const p0=R.profile({data:{trades:0,join_date:null}},NOW);assert.deepEqual([p0.trades,p0.thin,p0.age_days,p0.new_wallet],[0,true,null,false]);
  assert.equal(R.profile({data:{trades:'7'}},NOW).thin,true);
});

test('more than 60 leads: feed list capped for display, but leads, totals and sector counts cover all 61',()=>{
  const mk={id:'f1',cat:'fed',outcomes:['Yes','No'],yes:.3,question:'q'},n=61;
  const bets=Array.from({length:n},(_,i)=>({tx:'0x'+i,wallet:W(1),market:'f1',usd:6000,toward_yes:true,at:new Date(NOW-(i+1)*60e3).toISOString()}));
  const {feed,leads}=R.build({markets:[mk],sparks:{},now:NOW,bets,profiles:{[W(1)]:{new_wallet:true,thin:true,sharp:false}}});
  assert.equal(leads.length,n);assert.equal(feed.alerts.length,60);assert.equal(feed.lead_count,n);assert.equal(feed.new_wallet_bets,n);
  assert.equal(feed.markets[0].alerts,n);assert.equal(feed.cats.find(c=>c.id==='fed').alerts,n);assert.equal(feed.markets[0].flow_yes,n*6000);
  assert.equal(feed.alerts[0].tx,'0x0');   // newest first
});

function fakeGet(over={}){
  const calls=[];
  const get=async url=>{calls.push(url);
    if(url.includes('/events?'))return url.includes('tag_slug=fed&')?EVENTS:[];
    if(url.includes('/trades?'))return url.includes('condition=f1')?{data:[
      {proxy_wallet:W(1),side:'BUY',size:80000,price:0.3,timestamp:NOW/1000-600,outcome:'Yes',transaction_hash:'0xfresh',pseudonym:'Quiet-Fox'},
      {proxy_wallet:W(2),side:'BUY',size:30000,price:0.3,timestamp:NOW/1000-900,outcome:'No',transaction_hash:'0xsmall'},
      {proxy_wallet:W(3),side:'BUY',size:100,price:0.3,timestamp:NOW/1000-900,outcome:'No',transaction_hash:'0xtiny'},
      {proxy_wallet:W(1),side:'BUY',size:300000,price:0.3,timestamp:NOW/1000-49*86400,outcome:'Yes',transaction_hash:'0xstale'}]}:{data:[]};
    if(url.includes('/user-stats?'))return url.includes(W(1))?{data:{trades:3,join_date:NOW/1000-86400,all_time_pnl:{realized_pnl:0}}}:{data:{trades:500,join_date:NOW/1000-500*86400,all_time_pnl:{realized_pnl:100}}};
    if(url.includes('/prices-history?'))return {data:[.2,.22,.25,.3].map((p,i)=>({timestamp:i,price:p}))};
    if(url.includes('/markets?condition_ids='))return over.gamma||null;
    return null;};
  return {get,calls};
}
test('scan: flags the new wallet\'s $24K YES bet, drops the 49-day-old one, tallies flow, adds sparklines and categories',async()=>{
  const {get}=fakeGet();const r=await R.scan(get,NOW);
  assert.equal(r.alerts.length,1);const a=r.alerts[0];
  assert.deepEqual([a.tx,a.flags,a.usd,a.toward_yes,a.cat,a.seen_at],['0xfresh',['NEW','THIN'],24000,true,'fed',new Date(NOW).toISOString()]);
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
  // A scan outage fails closed. A subsequent scan inside the 24–25h window can score the retained lead.
  const io2={...io,get:async u=>u.includes('/events?')?[]:fg.get(u)};
  await assert.rejects(watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+24.5*3600e3,io:io2}),/RADAR_SCAN_EMPTY/);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+24.5*3600e3,io});
  const a=files['history/2026-12-10.json'].alerts[0];
  assert.equal(a.after24h.status,'verified_24h');assert.equal(a.after24h.right_way,false);assert.equal(a.after24h.yes,0.3);
  const msg=watch.describe({...a,flags:['NEW','THIN'],event:'Fed decision in January?',yes_now:.3,outcomes:['Yes','No'],wallet_profile:{age_days:1,trades:3,pnl:0}},['BTC','Gold']);
  assert.match(msg,/📡 <b>TK EMPIRE RADAR<\/b> 📡\n🆕 NEW WALLET · <b>\$24.0K<\/b> on <b>YES<\/b>/);assert.match(msg,/🎯 Possible link \(unmeasured\): BTC · Gold/);
  assert.match(watch.describe({...a,flags:['THIN'],yes_now:.3,outcomes:['Yes','No'],wallet_profile:null},[]),/🌱 FEW-TRADES WALLET/);assert.match(msg,/Built for Legacy$/);
  await assert.rejects(watch.run({env:{GITHUB_TOKEN:'x',GITHUB_EVENT_NAME:'pull_request'},io}),/PR_WRITE_DISABLED/);
});

test('API: serves the scan, caches it, keeps a recent copy if Polymarket hiccups',async(t)=>{
  t.mock.method(Date,'now',()=>NOW);
  t.after(()=>{api._get=undefined;api._reset();});
  api._reset();let n=0;const fg=fakeGet();api._get=async u=>{n++;return fg.get(u);};
  const mk=()=>({headers:{},setHeader(k,v){this.headers[k]=v},status(c){this.code=c;return this},json(b){this.body=b;return this}});
  let r=mk();await api({method:'GET'},r);assert.equal(r.code,200);assert.equal(r.body.alerts.length,1);assert.match(r.headers['Cache-Control'],/s-maxage=120/);
  const calls=n;r=mk();await api({method:'GET'},r);assert.equal(n,calls);
  r=mk();await api({method:'POST'},r);assert.equal(r.code,405);
  api._get=undefined;api._reset();
});
