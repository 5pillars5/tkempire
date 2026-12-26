'use strict';
// Only the currently displayed observations: independent HTTPS GETs to exact
// official report links, followed by re-parsing and reconciliation.
const fs=require('node:fs'),assert=require('node:assert/strict');
const C=require('../../lib/capital-intelligence-core'),P=require('../../lib/capital-publication');
async function main(){
 const b=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
 const now=new Date().toISOString(),p=P.verify(b,now);assert.equal(p.status,'ok');
 const newest=new Map();for(const o of p.observations){const old=newest.get(o.series);if(!old||o.observation_end>old.observation_end)newest.set(o.series,o);}
 assert.equal(newest.size,4);const targets=new Map();
 for(const o of newest.values()){
  const u=new URL(o.source_url);assert.equal(u.protocol,'https:');assert.equal(u.username,'');assert.equal(u.password,'');
  if(o.source==='h8'){assert.equal(u.hostname,'www.federalreserve.gov');assert.equal(u.pathname,'/releases/h8/'+o.source_release_date.replace(/-/g,'')+'/default.htm');assert.equal(u.search,'');}
  else{assert.equal(u.hostname,'api.fiscaldata.treasury.gov');assert.equal(u.pathname,'/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance');assert.equal(u.searchParams.get('filter'),'record_date:eq:'+o.observation_end);assert.equal(u.searchParams.get('sort'),'src_line_nbr');}
  if(!targets.has(o.source_url))targets.set(o.source_url,[]);targets.get(o.source_url).push(o);
 }
 for(const [url,rows] of targets){
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000)});assert.ok(res.ok,'official link returned '+res.status);
  const raw=await res.text();assert.ok(Buffer.byteLength(raw)<=4000000);
  const replay=C.parse(rows[0].source,raw,now);
  for(const old of rows){const row=replay.find(x=>x.source_native_id===old.source_native_id);assert.ok(row,'linked report lacks '+old.source_native_id);for(const k of ['value_usd','level_usd','prior_level_usd','observation_end'])assert.equal(row[k],old[k],'source changed '+old.source_native_id+' '+k);}
  console.log(JSON.stringify({source_url:url,status:res.status,matched:rows.length,sha256:C.sha(raw)}));
 }
 console.log('DIRECT_SOURCE_LINKS=PASS observations=4 distinct_endpoints='+targets.size);
}
main().catch(e=>{console.error(e);process.exitCode=1});
