'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const core=require('../assets/js/weather-contract-core');
const now=Date.parse('2026-11-30T18:00:00Z'),iso=n=>new Date(n).toISOString();
const rainContracts=require('./fixtures/weather-rain-contracts.json');

test('all 16 previously unsupported live rain rules match their verified station and local reporting day',()=>{
 assert.equal(rainContracts.length,16);
 for(const raw of rainContracts){
  const c=core.match(raw,'KXRAIN');assert.equal(c.status,'matched',raw.ticker);
  for(const [key,value] of Object.entries(raw.expected))assert.equal(c[key],value,raw.ticker+' '+key);
  assert.equal(c.metric,'rain');assert.equal(c.unit,'in');assert.equal(c.operator,'greater');assert.equal(c.lower,0);
  for(const changed of [{...raw,floor_strike:1},{...raw,event_ticker:'KXRAIN-26DEC03'},{...raw,rules_primary:raw.rules_primary.replace(c.report_code,'CLIXXX')},{...raw,custom_strike:{City:'Wrong city'}}])assert.equal(core.match(changed,'KXRAIN').status,'unsupported');
  const w=weather(c,0),start=core.midnight(c.date,c.timezone),end=core.midnight(iso(Date.parse(c.date+'T00:00:00Z')+86400000).slice(0,10),c.timezone);
  w.forecast.metrics.rain.intervals=[{starts_at:iso(start),ends_at:iso(end),value:0}];
  w.comparison_sources=[{id:'met_no',provider_id:'met_no',status:'ok',location_id:c.location_id,issued_at:w.forecast.issued_at,valid_until:w.forecast.valid_until,rain:{unit:'in',intervals:[{starts_at:iso(start),ends_at:iso(end),value:0}]}}];
  const agreed=core.evaluateWithSources(c,w,now);assert.equal(agreed.side,'NO',raw.ticker);assert.equal(agreed.confidence,'low');assert.equal(agreed.provider_count,2);assert.equal(agreed.probability,null);
  w.comparison_sources[0].rain.intervals[0].value=.1;
  const conflict=core.evaluateWithSources(c,w,now);assert.equal(conflict.status,'conflict');assert.equal(conflict.side,null);assert.equal(conflict.confidence,'very_low');
  const wrong=structuredClone(w);wrong.location.station=c.station==='KHOU'?'KIAH':'KNYC';assert.equal(core.evaluateWithSources(c,wrong,now).status,'unavailable');
  const inProgress=structuredClone(w);inProgress.snapshot_fetched_at=iso(start+3600000);inProgress.expires_at=iso(start+3660000);inProgress.forecast.issued_at=iso(start);inProgress.forecast.valid_until=iso(start+12*3600000);
  assert.match(core.evaluateWithSources(c,inProgress,start+3600000).reason,/reporting day has started/);
 }
});
function market(changes={}){return {ticker:'KXHIGHNY-26DEC01-T51',event_ticker:'KXHIGHNY-26DEC01',strike_type:'greater',floor_strike:51,rules_primary:'If the maximum temperature recorded at New York City (CLINYC) for Dec 1, 2026, is greater than 51° fahrenheit according to The Weather Company, then the market resolves to Yes.',rules_secondary:'Official settlement uses The Weather Company.',custom_strike:{City:'New York City'},...changes};}
function weather(c,value=52){return {schema_version:1,status:'ok',source:'NOAA / National Weather Service',execution_enabled:false,location:{id:c.location_id,station:c.station,timezone:c.timezone},snapshot_fetched_at:iso(now),expires_at:iso(now+60000),forecast:{issued_at:iso(now-3600000),valid_until:iso(now+11*3600000),metrics:{[c.metric]:{unit:c.unit,intervals:[{starts_at:'2026-12-01T12:00:00Z',ends_at:'2026-12-02T01:00:00Z',value}]}}}};}
test('matching verifies explicit report identifier, date, city, source and raw strike metadata rather than titles',()=>{
 const matched=core.match(market({title:'Misleading arbitrary title'}),'KXHIGHNY');assert.equal(matched.status,'matched');assert.equal(matched.date,'2026-12-01');assert.equal(matched.report_code,'CLINYC');assert.equal(matched.station,'KNYC');assert.equal(matched.lower,51);
 for(const change of [{event_ticker:'KXHIGHNY-26DEC02'},{floor_strike:52},{floor_strike:'51'},{strike_type:'less'},{cap_strike:52},{custom_strike:{City:'Chicago'}},{rules_primary:market().rules_primary.replace('CLINYC','CLILGA')},{rules_primary:market().rules_primary.replace('The Weather Company','NOAA')},{rules_primary:market().rules_primary.replace('Dec 1','Dec 99')},{rules_primary:market().rules_primary+' Additional condition.'}])assert.equal(core.match(market(change),'KXHIGHNY').status,'unsupported');
 assert.equal(core.match(market(),'KXHIGHCHI').status,'unsupported');
});
test('strict greater/less and inclusive between comparisons handle exact boundaries and negative temperatures',()=>{
 const greater=core.match(market(),'KXHIGHNY');assert.equal(core.evaluate(greater,weather(greater,51),now).side,'NO');assert.equal(core.evaluate(greater,weather(greater,51.1),now).side,'YES');
 const less=core.match(market({strike_type:'less',floor_strike:undefined,cap_strike:51,rules_primary:market().rules_primary.replace('greater than','less than')}),'KXHIGHNY');assert.equal(core.evaluate(less,weather(less,51),now).side,'NO');assert.equal(core.evaluate(less,weather(less,50.9),now).side,'YES');
 const between=core.match(market({strike_type:'between',floor_strike:-2,cap_strike:-1,rules_primary:market().rules_primary.replace('greater than 51','between -2--1')}),'KXHIGHNY');
 assert.equal(between.status,'matched');for(const value of [-2,-1])assert.equal(core.evaluate(between,weather(between,value),now).side,'YES');assert.equal(core.evaluate(between,weather(between,-.9),now).side,'NO');
 const result=core.evaluate(greater,weather(greater),now);assert.equal(result.confidence,'low');assert.equal(result.probability,null);assert.match(result.reason,/Uncalibrated/);assert.match(result.coverage,/not a full-day/);
});
test('forecast identity, issuance, expiry, units and complete date are required',()=>{
 const c=core.match(market(),'KXHIGHNY');
 for(const change of [w=>w.location.id='la',w=>w.location.station='KLGA',w=>w.location.timezone='UTC',w=>w.source='Another source',w=>w.schema_version=9,w=>w.execution_enabled=true,w=>w.snapshot_fetched_at=iso(now-61000),w=>w.expires_at=iso(now-1),w=>w.forecast.issued_at=iso(now-13*3600000),w=>w.forecast.metrics.high.unit='°C',w=>w.forecast.metrics.high.intervals[0].value=null,w=>w.forecast.metrics.high.intervals[0].starts_at='2026-11-30T23:00:00Z',w=>w.forecast.metrics.high.intervals[0].ends_at='2026-12-02T13:00:00Z']){
  const w=weather(c);change(w);assert.equal(core.evaluate(c,w,now).side,null);
 }
 assert.equal(core.evaluate(c,weather(c),Date.parse('2026-12-01T05:00:00Z')).side,null);
 assert.equal(core.evaluate({...c,date:'not-a-date'},weather(c),now).side,null);
});
test('local reporting dates and midnight calculations respect DST and do not use the UTC date or closing timestamp',()=>{
 assert.equal(core.localDate(Date.parse('2026-12-01T02:00:00Z'),'America/Los_Angeles'),'2026-11-30');
 const spring=core.midnight('2027-03-15','America/New_York')-core.midnight('2027-03-14','America/New_York');assert.equal(spring,23*3600000);
 const autumn=core.midnight('2027-11-08','America/New_York')-core.midnight('2027-11-07','America/New_York');assert.equal(autumn,25*3600000);
});
test('an in-progress temperature day has very low confidence and an explicit missing-extremes limitation',()=>{
 const c=core.match(market(),'KXHIGHNY'),today=Date.parse('2026-12-01T10:00:00Z'),w=weather(c);
 w.snapshot_fetched_at=iso(today);w.expires_at=iso(today+60000);w.forecast.issued_at=iso(today-3600000);w.forecast.valid_until=iso(today+11*3600000);
 const out=core.evaluate(c,w,today);assert.equal(out.confidence,'very_low');assert.equal(out.side,'YES');assert.match(out.reason,/earlier station extremes have not been incorporated/);assert.equal(out.probability,null);
 const ended=structuredClone(w);ended.forecast.metrics.high.intervals[0].ends_at=iso(today-1000);assert.equal(core.evaluate(c,ended,today).side,null);
});
test('Chicago temperature uses Midway and Chicago rain uses O’Hare; they never share a station forecast',()=>{
 const raw=market({ticker:'KXRAIN-26DEC01-CHI',event_ticker:'KXRAIN-26DEC01',floor_strike:0,custom_strike:{},rules_primary:'If the total precipitation at CLIORD in Chicago in Dec 1, 2026 is strictly greater than 0 inches, then the market resolves to Yes.',rules_secondary:'The official value is as reported by the Weather Company.'});
 const c=core.match(raw,'KXRAIN');assert.equal(c.location_id,'chicago_ohare');assert.equal(c.station,'KORD');
 const w=weather(c);w.location.id='chicago';w.location.station='KMDW';assert.equal(core.evaluate(c,w,now).side,null);
});
test('rain joins written station rules and requires the full local day without prorating, overlaps or trace-sized amounts',()=>{
 const raw=market({ticker:'KXRAIN-26DEC01-NYC',event_ticker:'KXRAIN-26DEC01',floor_strike:0,rules_primary:'If the total precipitation at CLINYC in New York City in Dec 1, 2026 is strictly greater than 0 inches, then the market resolves to Yes.',rules_secondary:'The official value is as reported by the Weather Company.'});
 const c=core.match(raw,'KXRAIN');assert.equal(c.status,'matched');assert.equal(c.metric,'rain');
 const w=weather(c);w.forecast.metrics.rain.intervals=Array.from({length:4},(_,i)=>({starts_at:iso(Date.parse('2026-12-01T05:00:00Z')+i*6*3600000),ends_at:iso(Date.parse('2026-12-01T05:00:00Z')+(i+1)*6*3600000),value:.1}));
 assert.equal(core.evaluate(c,w,now).side,'YES');assert.equal(core.evaluate(c,w,now).value,.4);
 const gap=structuredClone(w);gap.forecast.metrics.rain.intervals.shift();assert.equal(core.evaluate(c,gap,now).side,null);
 const overlap=structuredClone(w);overlap.forecast.metrics.rain.intervals.push(overlap.forecast.metrics.rain.intervals[0]);assert.equal(core.evaluate(c,overlap,now).side,null);
 const trace=structuredClone(w);trace.forecast.metrics.rain.intervals.forEach(r=>r.value=.001);assert.equal(core.evaluate(c,trace,now).side,null);
 const zero=structuredClone(w);zero.forecast.metrics.rain.intervals.forEach(r=>r.value=0);assert.equal(core.evaluate(c,zero,now).side,'NO');
 assert.equal(core.match({...raw,rules_primary:raw.rules_primary.replace('CLINYC','CLILGA')},'KXRAIN').status,'unsupported');
});
