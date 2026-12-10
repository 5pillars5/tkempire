'use strict';
// Recorder: seen_at is set once at first discovery, never overwritten; trade IDs dedupe; legacy archives untouched.
const test=require('node:test');const assert=require('node:assert');
const watch=require('../ops/radar-v1/watch.js');
const NOW=Date.parse('2026-12-10T01:00:00Z'),H=3600e3,W=i=>'0x'+String(i).padStart(40,'c');
const EVENTS=[{title:'Fed decision in January?',slug:'fed-jan',closed:false,markets:['a','b','c','d'].map((id,i)=>({conditionId:'m'+id,question:'Q '+id+' Fed cut?',active:true,closed:false,
  endDate:'2027-01-30T00:00:00Z',outcomes:'["Yes","No"]',outcomePrices:JSON.stringify([String(.2+i*.1),String(.8-i*.1)]),clobTokenIds:'["y'+id+'","n'+id+'"]',volume24hr:1e5}))},
  {title:'US strikes Iran by March?',slug:'iran',closed:false,markets:[{conditionId:'mw',question:'US strikes Iran by March 31?',active:true,closed:false,endDate:'2027-03-31T00:00:00Z',
    outcomes:'["Yes","No"]',outcomePrices:'["0.2","0.8"]',clobTokenIds:'["yw","nw"]',volume24hr:5e5}]}];
function world(trades){
  return async url=>{
    if(url.includes('/events?'))return url.includes('tag_slug=fed&')?EVENTS:url.includes('tag_slug=iran&')?EVENTS.slice(1):[];
    if(url.includes('/trades?'))return url.includes('condition=md')?{data:trades()}:{data:[]};
    if(url.includes('/user-stats?'))return {data:{trades:2,join_date:NOW/1000-3*86400}};
    if(url.includes('/prices-history?'))return {data:[]};
    return null;};
}
function store(seed={}){const files=JSON.parse(JSON.stringify(seed));
  return {files,read:async p=>files[p]?JSON.parse(JSON.stringify(files[p])):null,store:async(p,o)=>{files[p]=JSON.parse(JSON.stringify(o));}};}
const trade=(tx,ts)=>({proxy_wallet:W(1),side:'BUY',size:50000,price:.5,timestamp:ts,outcome:'Yes',transaction_hash:tx});

test('seen_at is the first discovery time and survives later scans; no duplicate archive rows',async()=>{
  const io=store(),T=NOW/1000-2*3600;
  io.get=world(()=>[trade('0xone',T)]);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW,io});
  const day=io.files['history/2026-12-09.json'];assert.equal(day.alerts.length,1);
  const r=day.alerts[0];assert.equal(r.at,new Date(T*1000).toISOString());assert.equal(r.seen_at,new Date(NOW).toISOString());
  assert.deepEqual(r.flags,['NEW','THIN']);
  for(const k of [1,2,3]){await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+k*10*60e3,io});}
  const after=io.files['history/2026-12-09.json'].alerts;assert.equal(after.length,1);assert.equal(after[0].seen_at,new Date(NOW).toISOString());
});

test('stale trades from the API are never archived',async()=>{
  const io=store();io.get=world(()=>[trade('0xold',NOW/1000-49*86400),trade('0xfuture',NOW/1000+3600),trade('0xnots',undefined)]);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW,io});
  assert.deepEqual(Object.keys(io.files).filter(k=>k.startsWith('history/')),[]);
});

test('follow-up is timed from seen_at, so a lead found late still gets a full 24h before scoring',async()=>{
  const io=store(),T=NOW/1000-20*3600;   // traded 20h before we saw it
  io.get=world(()=>[trade('0xlate',T)]);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW,io});
  io.get=world(()=>[]);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+6*H,io});    // 26h after trade, 6h after discovery
  assert.equal(io.files['history/2026-12-09.json'].alerts[0].after24h,null);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW+25*H,io});
  assert.equal(typeof io.files['history/2026-12-09.json'].alerts[0].after24h.edge_points,'number');
});

test('legacy FRESH records (no seen_at) are kept as-is and still followed up by trade time',async()=>{
  const legacy={tx:'0xlegacy',at:new Date(NOW-30*H).toISOString(),wallet:W(9),who:null,flags:['FRESH'],usd:9000,side:'BUY',outcome:'Yes',toward_yes:true,price:.4,
    market:'md',question:'Q d Fed cut?',label:null,cat:'fed',yes_at_scan:.1,wallet_profile:{trades:5,age_days:200,pnl:null,fresh:true,sharp:false},after24h:null};
  const io=store({'history/2026-12-08.json':{schema_version:1,source:'TK_EMPIRE_RADAR',day:'2026-12-08',alerts:[legacy],sent:[]}});
  io.get=world(()=>[]);
  await watch.run({env:{GITHUB_TOKEN:'x'},now:NOW,io});
  const r=io.files['history/2026-12-08.json'].alerts[0];
  const {after24h,...rest}=r;const {after24h:_,...orig}=legacy;
  assert.deepEqual(rest,orig);                       // every original field, FRESH flag included, unchanged
  assert.equal(after24h.right_way,true);             // only the pending follow-up was filled
  assert.equal(r.seen_at,undefined);
});
