'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const lib=require('../lib/weather-forecast-sources'),hooks=lib._test;
const location={id:'nyc',lat:40.7789,lon:-73.9692};
const iso=n=>new Date(n).toISOString();
function met(){return {properties:{meta:{updated_at:iso(Date.now()-3600000),units:{air_temperature:'celsius',precipitation_amount:'mm'}},timeseries:[{time:iso(Date.now()+3600000),data:{instant:{details:{air_temperature:0}},next_1_hours:{details:{precipitation_amount:25.4}}}}]}};}
function cache(){const records=new Map();return {records,get:async k=>records.get(k),set:async(k,v)=>records.set(k,v)};}
const savedFetch=global.fetch,savedVercel=process.env.VERCEL,original={...hooks.config.met_no};
test.beforeEach(()=>{hooks.clear();hooks.config.met_no.enabled=true;hooks.config.met_no.terms_accepted_at='fixture-only';delete process.env.VERCEL;});
test.afterEach(()=>{global.fetch=savedFetch;if(savedVercel===undefined)delete process.env.VERCEL;else process.env.VERCEL=savedVercel;Object.assign(hooks.config.met_no,original);hooks.clear();});
test('an unaccepted or disabled provider makes no external request',async()=>{
 let calls=0;global.fetch=()=>{calls++;throw Error('unexpected');};hooks.config.met_no.terms_accepted_at=null;
 assert.equal((await lib.metForecast(location,AbortSignal.timeout(1000))).status,'disabled');assert.equal(calls,0);
});
test('MET quantities preserve zero/null distinctions, source issue time and attribution',()=>{
 const result=hooks.normalizeMet(met(),location,Date.now());assert.equal(result.temperature.points[0].value,32);assert.equal(result.rain.intervals[0].value,1);assert.equal(result.provider_id,'met_no');assert.match(result.attribution,/MET Norway/);
 const raw=met();raw.properties.timeseries[0].data.instant.details.air_temperature=null;assert.deepEqual(hooks.normalizeMet(raw,location,Date.now()).temperature.points,[]);
 const stale=met();stale.properties.meta.updated_at=iso(Date.now()-13*3600000);assert.throws(()=>hooks.normalizeMet(stale,location,Date.now()));
 const units=met();units.properties.meta.units.air_temperature='fahrenheit';assert.throws(()=>hooks.normalizeMet(units,location,Date.now()));
});
test('NWS hourly belongs to the same provider and invalid/non-hourly periods fail closed',()=>{
 const now=Date.now(),raw={properties:{updateTime:iso(now),periods:[{startTime:iso(now),endTime:iso(now+3600000),temperature:0,temperatureUnit:'C'}]}};
 const out=lib.normalizeHourly(raw,location,now);assert.equal(out.provider_id,'nws');assert.equal(out.temperature.points[0].value,32);
 raw.properties.periods[0].endTime=iso(now+7200000);assert.throws(()=>lib.normalizeHourly(raw,location,now));
});
test('shared caching survives a cold instance and coalesces duplicate upstream reads',async()=>{
 const shared=cache();hooks.setCache(shared);let calls=0;
 global.fetch=async(url,options)=>{
  calls++;const u=new URL(url);assert.equal(u.origin,'https://api.met.no');assert.equal(u.searchParams.get('lat'),'40.7789');assert.match(options.headers['User-Agent'],/tkempire.io/);assert.equal(options.redirect,'error');
  await new Promise(r=>setImmediate(r));return {status:200,headers:{get:k=>k==='expires'?iso(Date.now()+4*3600000):k==='last-modified'?'Tue, 01 Dec 2026 12:00:00 GMT':null},text:async()=>JSON.stringify(met())};
 };
 const [a,b]=await Promise.all([lib.metForecast(location,AbortSignal.timeout(1000)),lib.metForecast(location,AbortSignal.timeout(1000))]);assert.equal(calls,1);assert.equal(a.status,'ok');assert.equal(b.status,'ok');
 hooks.clear();hooks.setCache(shared);assert.equal((await lib.metForecast(location,AbortSignal.timeout(1000))).status,'ok');assert.equal(calls,1);
 assert.ok(shared.records.get('nyc').retry_at>Date.now()+3*3600000);
});
test('rate limits and errors reserve a backoff period; broken shared cache cannot trigger traffic',async()=>{
 const shared=cache();hooks.setCache(shared);let calls=0;global.fetch=async()=>{calls++;return {status:429,headers:{get:k=>k==='retry-after'?'18000':null}};};
 assert.equal((await lib.metForecast(location,AbortSignal.timeout(1000))).status,'unavailable');
 await lib.metForecast(location,AbortSignal.timeout(1000));assert.equal(calls,1);assert.ok(shared.records.get('nyc').retry_at>Date.now()+4*3600000);
 hooks.clear();hooks.setCache({get:async()=>{throw Error('cache down');}});await lib.metForecast(location,AbortSignal.timeout(1000));assert.equal(calls,1);
});
test('conditional requests retain a cached forecast only while its original issue time is fresh',async()=>{
 const shared=cache(),forecast=hooks.normalizeMet(met(),location,Date.now());
 shared.records.set('nyc',{retry_at:Date.now()-1,forecast,last_modified:'Tue, 01 Dec 2026 12:00:00 GMT'});hooks.setCache(shared);
 global.fetch=async(url,options)=>{assert.equal(options.headers['If-Modified-Since'],'Tue, 01 Dec 2026 12:00:00 GMT');return {status:304,headers:{get:()=>null}};};
 assert.equal((await lib.metForecast(location,AbortSignal.timeout(1000))).issued_at,forecast.issued_at);
});
