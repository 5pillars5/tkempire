'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),core=require('../assets/js/weather-contract-core');
const now=Date.parse('2026-12-01T13:00:00Z'),iso=n=>new Date(n).toISOString();
const contract={status:'matched',location_id:'nyc',station:'KNYC',report_code:'CLINYC',timezone:'America/New_York',date:'2026-12-02',metric:'high',operator:'greater',lower:51,upper:null,unit:'°F'};
const start=Date.parse('2026-12-02T12:00:00Z'),end=Date.parse('2026-12-03T01:00:00Z');
function source(id,value=52){return {id,provider_id:id==='nws_hourly'?'nws':'met_no',status:'ok',location_id:'nyc',issued_at:iso(now-3600000),valid_until:iso(now+11*3600000),temperature:{unit:'°F',points:Array.from({length:13},(_,i)=>({at:iso(start+i*3600000),value}))}};}
function weather(extras=[]){return {schema_version:1,status:'ok',source:'NOAA / National Weather Service',execution_enabled:false,location:{id:'nyc',station:'KNYC',timezone:'America/New_York'},snapshot_fetched_at:iso(now),expires_at:iso(now+60000),forecast:{issued_at:iso(now),valid_until:iso(now+12*3600000),metrics:{high:{unit:'°F',intervals:[{starts_at:iso(start),ends_at:iso(end),value:52}]}}},comparison_sources:extras};}
test('two NWS products count as one provider; MET adds a provider without inventing independent votes or probabilities',()=>{
 const one=core.evaluateWithSources(contract,weather([source('nws_hourly')]),now);assert.equal(one.product_count,2);assert.equal(one.provider_count,1);assert.equal(one.confidence,'low');assert.equal(one.probability,null);
 const two=core.evaluateWithSources(contract,weather([source('nws_hourly'),source('met_no')]),now);assert.equal(two.product_count,3);assert.equal(two.provider_count,2);assert.equal(two.side,'YES');assert.equal(two.confidence,'low');assert.match(two.reason,/may share model inputs/);
});
test('disagreement withholds the combined lean and reduces confidence',()=>{
 const result=core.evaluateWithSources(contract,weather([source('met_no',50)]),now);assert.equal(result.status,'conflict');assert.equal(result.side,null);assert.equal(result.confidence,'very_low');assert.match(result.reason,/Sources disagree/);
});
test('stale, wrong-location, duplicate and gap-filled sources cannot count as corroboration',()=>{
 for(const mutate of [s=>s.issued_at=iso(now-13*3600000),s=>s.location_id='la',s=>s.provider_id='nws',s=>s.temperature.unit='°C',s=>s.temperature.points.splice(4,1),s=>s.temperature.points[0].value=null,s=>s.temperature.points.reverse()]){
  const s=source('met_no');mutate(s);const out=core.evaluateWithSources(contract,weather([s]),now);assert.equal(out.product_count,1);assert.equal(out.provider_count,1);assert.equal(out.sources[1].status,'unavailable');
 }
 const duplicate=core.evaluateWithSources(contract,weather([source('met_no'),source('met_no')]),now);assert.equal(duplicate.product_count,2);
 const unknown=core.evaluateWithSources(contract,weather([{...source('met_no'),id:'__proto__',provider_id:undefined}]),now);assert.equal(unknown.product_count,1);
});
test('comparison samples must cover the identical interval; a source outage retains the primary lean with explicit limits',()=>{
 const mismatch=source('met_no');mismatch.temperature.points.forEach(p=>p.at=iso(Date.parse(p.at)+3600000));
 const out=core.evaluateWithSources(contract,weather([mismatch,{id:'nws_hourly',provider_id:'nws',status:'unavailable'}]),now);assert.equal(out.side,'YES');assert.equal(out.product_count,1);assert.match(out.agreement,/Only/);
 const expired=core.evaluateWithSources(contract,weather([source('met_no')]),now+61000);assert.equal(expired.side,null);
});
