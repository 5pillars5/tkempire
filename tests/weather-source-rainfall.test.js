'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {normalize,read,_test}=require('../lib/rainfall-observations'),core=require('../assets/js/weather-contract-core');
const now=Date.parse('2026-12-02T23:00:00Z'),iso=n=>new Date(n).toISOString();
const loc={id:'nyc',station:'KNYC',report_code:'CLINYC',timezone:'America/New_York'};
const raw=(value='0.27')=>({productCode:'CLI',issuanceTime:'2026-12-02T21:49:00Z',id:'https://api.weather.gov/products/00000000-0000-0000-0000-000000000000',productText:'\nCLINYC\nCLIMATE REPORT\n...THE CENTRAL PARK NY CLIMATE SUMMARY FOR DECEMBER 2 2026...\nVALID TODAY AS OF 0400 PM LOCAL TIME.\nPRECIPITATION (IN)\n  TODAY            '+value+'   2.16 1974  0.15  0.12\n MONTH TO DATE 4.12\n'});
test('daily report parser preserves current-day total, trace, cutoff, source and exact report identity',()=>{
 const o=normalize(raw(),loc,now);assert.equal(o.value,.27);assert.equal(o.ends_at,'2026-12-02T21:00:00.000Z');assert.equal(o.starts_at,'2026-12-02T05:00:00.000Z');assert.equal(o.station,'KNYC');assert.equal(normalize(raw('T'),loc,now).value,0);assert.equal(normalize(raw('T'),loc,now).trace,true);
 assert.equal(normalize(raw('0.39R'),loc,now).value,.39);assert.equal(normalize(raw('0.39R'),loc,now).record,true);assert.throws(()=>normalize(raw('0.39X'),loc,now));
 const padded=raw();padded.productText=padded.productText.replace('DECEMBER 2 2026','DECEMBER  2 2026');assert.equal(normalize(padded,loc,now).value,.27);
 for(const change of [r=>r.productCode='CF6',r=>r.productText=r.productText.replace('CLINYC','CLILGA'),r=>r.productText=r.productText.replace('TODAY','YESTERDAY'),r=>r.productText=r.productText.replace('0.27','MM'),r=>r.productText=r.productText.replace('DECEMBER 2','DECEMBER 1'),r=>r.issuanceTime='2026-12-02T12:00:00Z',r=>r.productText=r.productText.replace('0400 PM','0900 PM'),r=>r.productText+='\nPRECIPITATION (IN)\n TODAY 4.00']){const r=raw();change(r);assert.throws(()=>normalize(r,loc,now));}
 const summer=raw();summer.issuanceTime='2026-07-02T21:30:00Z';summer.productText=summer.productText.replace('DECEMBER','JULY');assert.throws(()=>normalize(summer,loc,Date.parse('2026-07-02T23:00:00Z')));
});
function weather(value=.27){const o=normalize(raw(String(value.toFixed(2))),loc,now);return {schema_version:1,status:'ok',source:'NOAA / National Weather Service',execution_enabled:false,location:{...loc},snapshot_fetched_at:iso(now),expires_at:iso(now+60000),rainfall_observation:o,forecast:null};}
const c={status:'matched',location_id:'nyc',station:'KNYC',report_code:'CLINYC',timezone:'America/New_York',date:'2026-12-02',metric:'rain',unit:'in',operator:'greater',lower:0,upper:null};
test('observed threshold crossing supports only a provisional very-low-confidence YES even if forecasts are down',()=>{
 const w=weather(),s=core.evaluateWithSources(c,w,now);assert.equal(s.side,'YES');assert.equal(s.basis,'observed_rainfall');assert.equal(s.confidence,'very_low');assert.equal(s.probability,null);assert.equal(s.provider_count,1);
 for(const mutate of [w=>w.rainfall_observation.station='KLGA',w=>w.rainfall_observation.report_code='CLILGA',w=>w.rainfall_observation.report_date='2026-12-01',w=>w.rainfall_observation.value=null,w=>w.rainfall_observation.valid_until=iso(now-1),w=>w.rainfall_observation.ends_at=iso(now+1),w=>w.rainfall_observation.unit='mm',w=>w.expires_at=iso(now-1)]){const altered=weather();mutate(altered);assert.equal(core.evaluateWithSources(c,altered,now).side,null);}
 assert.equal(core.evaluateWithSources(c,weather(0),now).side,null);assert.equal(core.evaluateWithSources({...c,lower:.27},w,now).side,null);
});
test('zero/trace observations need exact remaining coverage; shared observations are added once to NWS and MET estimates',()=>{
 const w=weather(0),start=w.rainfall_observation.ends_at,end='2026-12-03T05:00:00Z';
 w.forecast={issued_at:iso(now-3600000),valid_until:iso(now+11*3600000),metrics:{rain:{unit:'in',intervals:[{starts_at:start,ends_at:end,value:0}]}}};
 w.comparison_sources=[{id:'met_no',provider_id:'met_no',status:'ok',location_id:'nyc',issued_at:w.forecast.issued_at,valid_until:w.forecast.valid_until,rain:{unit:'in',intervals:[{starts_at:start,ends_at:end,value:0}]}}];
 const no=core.evaluateWithSources(c,w,now);assert.equal(no.side,'NO');assert.equal(no.confidence,'very_low');assert.equal(no.basis,'observed_plus_forecast');assert.equal(no.provider_count,2);
 w.comparison_sources[0].rain.intervals[0].value=.1;assert.equal(core.evaluateWithSources(c,w,now).status,'conflict');
 w.forecast.metrics.rain.intervals[0].starts_at='2026-12-02T20:00:00Z';assert.equal(core.evaluateWithSources(c,w,now).side,null);
 w.forecast.metrics.rain.intervals[0].starts_at='2026-12-02T22:00:00Z';assert.equal(core.evaluateWithSources(c,w,now).side,null);
 w.forecast.metrics.rain.intervals[0]={starts_at:start,ends_at:end,value:.1};w.rainfall_observation.value=.1;
 const total=core.evaluateWithSources({...c,lower:.15},w,now);assert.equal(total.value,.2);assert.equal(total.sources.find(s=>s.id==='met_no').value,.2);
});
test('climate product discovery rejects redirects to other origins and tolerates unavailable reports',async()=>{
 _test.clearCache();let urls=[];
 const bad=await read(loc,async url=>{urls.push(url);return {'@graph':[{'@id':'https://evil.example/report'}]};});assert.equal(bad.status,'unavailable');assert.equal(urls.length,1);
});

test('API preserves observed rain during a complete forecast outage, and product reads reuse fresh reports',async()=>{
 const handler=require('../api/weather-signals'),priorFetch=global.fetch,priorNow=Date.now;
 Date.now=()=>now;_test.clearCache();handler._test.clearCache();let products=0;
 global.fetch=async url=>{if(!url.includes('/products/'))throw Error('forecast outage');products++;return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(url.includes('/types/')?{'@graph':[{'@id':raw().id,issuanceTime:raw().issuanceTime}]}:raw())};};
 const response=()=>({setHeader(){},status(code){this.code=code;return this;},json(body){this.body=body;return this;}});
 try{const r=response();await handler({method:'GET',query:{location:'nyc'}},r);assert.equal(r.code,200);assert.equal(r.body.forecast,null);assert.equal(r.body.rainfall_observation.value,.27);assert.equal(core.evaluateWithSources(c,{...r.body,snapshot_fetched_at:iso(now),expires_at:iso(now+60000)},now).side,'YES');
 const second=response();await handler({method:'GET',query:{location:'nyc'}},second);assert.equal(products,2);assert.equal(second.body.rainfall_observation.station,'KNYC');
 }finally{global.fetch=priorFetch;Date.now=priorNow;_test.clearCache();handler._test.clearCache();}
});

