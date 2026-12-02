'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const handler=require('../api/weather-signals'),{convert,interval,normalizeGrid,observation,alerts}=handler._test;
const now=Date.now(),iso=n=>new Date(n).toISOString();
const period={validTime:iso(now)+'/PT6H',value:25.4};
const grid=()=>({properties:{updateTime:iso(Date.now()-3600000),quantitativePrecipitation:{uom:'wmoUnit:mm',values:[period]},windGust:{uom:'wmoUnit:km_h-1',values:[{...period,value:16.09344}]}}});
function res(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(code){this.code=code;return this;},json(body){this.body=body;return this;}};}
const response=data=>({ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(data)});

test('new rain locations send both forecast providers the verified airport coordinates and preserve station identity',async()=>{
 const places=[['seattle','KSEA',47.4447,-122.3136],['tampa','KTPA',27.9614,-82.5403],['west_palm_beach','KDJT',26.6851,-80.0992],['las_vegas','KLAS',36.0719,-115.1634],['minneapolis','KMSP',44.8831,-93.2289],['albuquerque','KABQ',35.0417,-106.6147],['san_diego','KSAN',32.7336,-117.1831],['houston','KHOU',29.6375,-95.2825],['st_louis','KSTL',38.7525,-90.3736],['oklahoma_city','KOKC',35.3886,-97.6003],['columbus','KCMH',39.9907,-82.8769],['san_antonio','KSAT',29.5328,-98.4636]];
 const sources=require('../lib/weather-forecast-sources'),priorMet=sources.metForecast,prior=global.fetch;
 try{for(const [id,station,lat,lon] of places){
  handler._test.clearCache();const calls=[];
  sources.metForecast=async location=>{assert.equal(location.id,id);assert.equal(location.station,station);assert.equal(location.lat,lat);assert.equal(location.lon,lon);return {id:'met_no',provider_id:'met_no',status:'ok',location_id:id};};
  global.fetch=async url=>{calls.push(url);const u=new URL(url);assert.equal(u.origin,'https://api.weather.gov');
   if(u.pathname.startsWith('/points/')){assert.equal(u.pathname,'/points/'+lat+','+lon);return response({properties:{forecastGridData:'https://api.weather.gov/gridpoints/OKX/34,45',forecastHourly:'https://api.weather.gov/gridpoints/OKX/34,45/forecast/hourly'}});}
   if(u.pathname.endsWith('/forecast/hourly'))return response({properties:{updateTime:iso(Date.now()),periods:[]}});
   if(u.pathname.startsWith('/gridpoints/'))return response(grid());
   if(u.pathname.startsWith('/stations/')){assert.equal(u.pathname,'/stations/'+station+'/observations/latest');return response({properties:{timestamp:iso(Date.now()),temperature:{value:10,unitCode:'wmoUnit:degC'}}});}
   return response({features:[]});
  };
  const r=res();await handler({method:'GET',query:{location:id}},r);assert.equal(r.code,200,id);assert.equal(r.body.location.station,station);assert.equal(r.body.comparison_sources.find(s=>s.id==='met_no').location_id,id);assert.ok(calls.some(u=>u.endsWith('/forecast/hourly')));
 }}finally{global.fetch=prior;sources.metForecast=priorMet;handler._test.clearCache();}
});
test('NOAA units preserve small nonzero precipitation; null and unknown units never become zero',()=>{
 assert.equal(convert(25.4,'wmoUnit:mm','amount'),1);
 assert.equal(convert(0,'wmoUnit:mm','amount'),0);
 assert.ok(convert(.001,'wmoUnit:mm','amount')>0);
 assert.equal(convert(null,'wmoUnit:mm','amount'),null);
 assert.equal(convert(-1,'wmoUnit:mm','amount'),null);
 assert.equal(convert(101,'wmoUnit:percent','probability'),null);
 assert.equal(convert(20,'unknown','temperature'),null);
 assert.equal(convert(0,'wmoUnit:degC','temperature'),32);
 assert.ok(Math.abs(convert(16.09344,'wmoUnit:km_h-1','wind')-10)<1e-9);
});
test('published intervals preserve day/hour duration, exclude expired data and reject stale forecasts',()=>{
 assert.equal(Date.parse(interval(iso(now)+'/P1DT2H').ends_at)-now,26*3600000);
 for(const value of [null,'bad/PT1H',iso(now)+'/P1M',iso(now)+'/PT0H',iso(now)+'/PT1H/extra'])assert.equal(interval(value),null);
 const raw=grid();raw.properties.quantitativePrecipitation.values.push({value:null,validTime:period.validTime},{value:2,validTime:iso(now-86400000)+'/PT1H'});
 const out=normalizeGrid(raw,now);assert.equal(out.metrics.rain.intervals.length,1);assert.equal(out.metrics.rain.intervals[0].value,1);
 assert.deepEqual(out.metrics.snow.intervals,[]);assert.equal(out.metrics.gust.unit,'mph');
 assert.throws(()=>normalizeGrid({properties:{updateTime:iso(now-13*3600000)}},now));
 assert.throws(()=>normalizeGrid({properties:{updateTime:iso(now+3600000)}},now));
});
test('observations and alerts have independent freshness and missing-data handling',()=>{
 assert.equal(observation({properties:{timestamp:iso(now-3*3600000)}},now),null);
 assert.equal(observation({properties:{timestamp:iso(now),temperature:{value:null,unitCode:'wmoUnit:degC'}}},now).temperature,null);
 const p={status:'Actual',sent:iso(now),expires:iso(now+3600000),event:'Snow'};
 assert.equal(alerts({features:[{properties:p},{properties:{...p,status:'Test'}},{properties:{...p,expires:iso(now-1)}}]},now).length,1);
 assert.deepEqual(alerts({features:[]},now),[]);
 assert.throws(()=>alerts({},now));
});
test('invalid locations, extra parameters and writes cannot reach upstream',async()=>{
 const prior=global.fetch;global.fetch=()=>{throw Error('unexpected fetch');};
 try{for(const [req,code] of [[{method:'POST'},405],[{method:'GET',query:{location:'__proto__'}},400],[{method:'GET',query:{location:['nyc']}},400],[{method:'GET',query:{url:'https://evil.example'}},400]]){
  const r=res();await handler(req,r);assert.equal(r.code,code);
 }}finally{global.fetch=prior;}
});
test('live-shaped response uses fixed public sources, exposes provenance and caches only complete fresh snapshots',async()=>{
 handler._test.clearCache();const prior=global.fetch,calls=[];
 global.fetch=async(url,options)=>{
  calls.push(url);const u=new URL(url);assert.equal(u.origin,'https://api.weather.gov');assert.equal(options.redirect,'error');assert.ok(options.signal);
  if(u.pathname.startsWith('/points/'))return response({properties:{forecastGridData:'https://api.weather.gov/gridpoints/OKX/34,45'}});
  if(u.pathname.startsWith('/gridpoints/'))return response(grid());
  if(u.pathname.startsWith('/stations/'))return response({properties:{timestamp:iso(Date.now()),temperature:{value:10,unitCode:'wmoUnit:degC'},textDescription:'Cloudy'}});
  return response({features:[]});
 };
 try{
  const r=res();await handler({method:'GET',query:{location:'nyc'}},r);assert.equal(r.code,200);assert.equal(r.body.partial,false);
  assert.equal(r.body.observation.temperature,50);assert.equal(r.body.execution_enabled,false);assert.equal(r.body.settlement_mapping_verified,false);
  assert.equal(r.body.forecast.metrics.rain.intervals[0].value,1);assert.equal(r.body.alerts.length,0);assert.ok(r.body.source_urls.forecast.includes('/gridpoints/'));
  assert.equal(r.headers['Cache-Control'],'no-store');const count=calls.length;
  await handler({method:'GET',query:{location:'nyc'}},res());assert.equal(calls.length,count);
 }finally{global.fetch=prior;handler._test.clearCache();}
});
test('unsafe point URLs cannot be fetched; observations survive a forecast outage and partial data is not cached',async()=>{
 handler._test.clearCache();const prior=global.fetch;let calls=0;
 global.fetch=async url=>{
  calls++;const u=new URL(url);assert.equal(u.origin,'https://api.weather.gov');
  if(u.pathname.startsWith('/points/'))return response({properties:{forecastGridData:'https://evil.example/gridpoints/OKX/34,45'}});
  if(u.pathname.startsWith('/stations/'))return response({properties:{timestamp:iso(Date.now()),temperature:{value:0,unitCode:'wmoUnit:degC'}}});
  throw Error('alerts outage');
 };
 try{for(let i=0;i<2;i++){
  const r=res();await handler({method:'GET',query:{location:'nyc'}},r);assert.equal(r.code,200);assert.equal(r.body.partial,true);
  assert.equal(r.body.forecast,null);assert.equal(r.body.alerts,null);assert.equal(r.body.observation.temperature,32);
 }assert.equal(calls,6);}finally{global.fetch=prior;handler._test.clearCache();}
});
test('complete outage returns 503 with no inferred weather',async()=>{
 const prior=global.fetch;global.fetch=async()=>{throw Error('offline');};
 try{const r=res();await handler({method:'GET',query:{location:'nyc'}},r);assert.equal(r.code,503);assert.equal(r.body.forecast,undefined);}finally{global.fetch=prior;}
});
