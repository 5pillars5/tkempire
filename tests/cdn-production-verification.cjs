'use strict';
const assert=require('node:assert/strict');
const BASE='https://www.tkempire.io';
async function get(path){
 const r=await fetch(BASE+path,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
 const raw=await r.text();
 return {code:r.status,headers:r.headers,raw,body:()=>JSON.parse(raw)};
}
function stamp(r,body,key,age=120000){
 const server=Date.parse(r.headers.get('date')||''),at=Date.parse(body[key]);
 assert.ok(Number.isFinite(server)&&Number.isFinite(at)&&server-at>=-30000&&server-at<=age,'source freshness '+key);
}
function verifyPart(r,k,part){
 assert.ok(part&&Number.isInteger(part.code)&&part.body?.schema_version===1,'missing part '+k);
 const b=part.body;
 if(part.code!==200){assert.ok(part.code>=400&&part.code<=599);assert.equal(typeof b.status,'string');return;}
 if(k==='health'){assert.equal(b.source,'GENESIS_PAPER_PUBLIC_SUMMARY');assert.equal(b.engine.mode,'paper');assert.equal(b.open_trades.details_public,false);assert.deepEqual(b.open_trades.trades,[]);stamp(r,b,'served_at');}
 if(k==='aggregate'){assert.equal(b.source,'GENESIS_PAPER_AGGREGATE');assert.equal(b.engine.mode,'paper');assert.equal(b.positions.comparable_with_health,false);assert.equal(b.positions.open,null);stamp(r,b,'updated_at');}
 if(k==='signals'){assert.equal(b.source,'GENESIS_PUBLIC_SIGNAL_PROJECTION');assert.equal(b.execution_authority,'none');assert.equal(b.mode,'PAPER');stamp(r,b,'generated_at');}
 if(k==='history'){assert.equal(b.source,'GENESIS_VERIFIED_PAPER_HISTORY_V1');assert.equal(b.execution_authority,'none');assert.equal(b.mode,'PAPER');stamp(r,b,'generated_at');}
}
(async()=>{
 const homepage=await get('/experience/index.html'),walletPage=await get('/wallet-watch.html'),asset=await get('/assets/js/empire-data-hub-v1.js');
 assert.equal(homepage.code,200);assert.equal(walletPage.code,200);assert.equal(asset.code,200);
 assert.ok(homepage.raw.includes('/assets/js/empire-data-hub-v1.js')&&walletPage.raw.includes('/assets/js/empire-data-hub-v1.js'));
 assert.match(asset.headers.get('cache-control')||'',/immutable/);
 for(const [view,keys] of Object.entries({live:['health','aggregate'],home:['health','aggregate','signals','history'],signals:['health','signals'],results:['health','aggregate','history']})){
  const r=await get('/api/genesis/dashboard?view='+view);console.log('DASHBOARD_HTTP',view,r.code);
  assert.equal(r.code,200,'public dashboard '+view);
  assert.match(r.headers.get('cache-control')||'',/no-store/);
  const d=r.body();assert.equal(d.view,view);assert.equal(d.schema_version,1);assert.equal(d.status,'ok');assert.deepEqual(Object.keys(d.parts).sort(),keys.sort());
  for(const k of keys){verifyPart(r,k,d.parts[k]);console.log('DASHBOARD_PART',view,k,d.parts[k].code,d.parts[k].body.status);}
  if(view==='live'){const old=await Promise.all([get('/api/health'),get('/api/genesis/status')]);assert.equal(d.parts.health.code,old[0].code,'health parity');assert.equal(d.parts.aggregate.code,old[1].code,'status parity');}
 }
 const [p,w,invalid]=await Promise.all([get('/api/genesis/prices'),get('/api/wallet-watch?cohort=fixed'),get('/api/genesis/dashboard?view=invalid')]);
 assert.equal(p.code,200);assert.equal(p.body().source,'HYPERLIQUID_PERP_MID');stamp(p,p.body(),'retrieved_at',30000);assert.match(p.headers.get('cache-control')||'',/no-store/);
 assert.equal(w.code,200);assert.equal(w.body().execution_authority,'none');assert.equal(w.body().cohort,'fixed');assert.equal(invalid.code,400);
 console.log('PRODUCTION_API_AND_ASSET_VERIFICATION=PASS');
})().catch(e=>{console.error('PRODUCTION_CDN_FAIL',e.message);process.exitCode=1;});
