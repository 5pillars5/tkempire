'use strict';
const sources=require('../lib/weather-forecast-sources');
const rainfall=require('../lib/rainfall-observations');
const contracts=require('../assets/js/weather-contract-core');

// Public research only. Coordinates are research locations, not verified settlement mappings.
const LOCATIONS = {
  seattle: {name:"Seattle · KSEA",lat:47.4447,lon:-122.3136,station:'KSEA',timezone:'America/Los_Angeles'},
  tampa: {name:"Tampa · KTPA",lat:27.9614,lon:-82.5403,station:'KTPA',timezone:'America/New_York'},
  west_palm_beach: {name:"West Palm Beach · KDJT",lat:26.6851,lon:-80.0992,station:'KDJT',timezone:'America/New_York'},
  las_vegas: {name:"Las Vegas · KLAS",lat:36.0719,lon:-115.1634,station:'KLAS',timezone:'America/Los_Angeles'},
  minneapolis: {name:"Minneapolis · KMSP",lat:44.8831,lon:-93.2289,station:'KMSP',timezone:'America/Chicago'},
  albuquerque: {name:"Albuquerque · KABQ",lat:35.0417,lon:-106.6147,station:'KABQ',timezone:'America/Denver'},
  san_diego: {name:"San Diego · KSAN",lat:32.7336,lon:-117.1831,station:'KSAN',timezone:'America/Los_Angeles'},
  houston: {name:"Houston · KHOU",lat:29.6375,lon:-95.2825,station:'KHOU',timezone:'America/Chicago'},
  st_louis: {name:"St. Louis · KSTL",lat:38.7525,lon:-90.3736,station:'KSTL',timezone:'America/Chicago'},
  oklahoma_city: {name:"Oklahoma City · KOKC",lat:35.3886,lon:-97.6003,station:'KOKC',timezone:'America/Chicago'},
  columbus: {name:"Columbus · KCMH",lat:39.9907,lon:-82.8769,station:'KCMH',timezone:'America/New_York'},
  san_antonio: {name:"San Antonio · KSAT",lat:29.5328,lon:-98.4636,station:'KSAT',timezone:'America/Chicago'},
  nyc: {name:'New York · Central Park',lat:40.7789,lon:-73.9692,station:'KNYC',timezone:'America/New_York'},
  chicago: {name:'Chicago · Midway',lat:41.7868,lon:-87.7522,station:'KMDW',timezone:'America/Chicago'},
  chicago_ohare: {name:'Chicago · O’Hare',lat:41.9742,lon:-87.9073,station:'KORD',timezone:'America/Chicago'},
  miami: {name:'Miami International',lat:25.7959,lon:-80.2870,station:'KMIA',timezone:'America/New_York'},
  austin: {name:'Austin · Bergstrom',lat:30.1945,lon:-97.6699,station:'KAUS',timezone:'America/Chicago'},
  denver: {name:'Denver International',lat:39.8561,lon:-104.6737,station:'KDEN',timezone:'America/Denver'},
  la: {name:'Los Angeles International',lat:33.9416,lon:-118.4085,station:'KLAX',timezone:'America/Los_Angeles'},
  sf: {name:'San Francisco International',lat:37.6213,lon:-122.3790,station:'KSFO',timezone:'America/Los_Angeles'},
  boston: {name:'Boston · Logan',lat:42.3656,lon:-71.0096,station:'KBOS',timezone:'America/New_York'},
  dc: {name:'Washington · Reagan National',lat:38.8512,lon:-77.0402,station:'KDCA',timezone:'America/New_York'},
  philadelphia: {name:'Philadelphia International',lat:39.8744,lon:-75.2424,station:'KPHL',timezone:'America/New_York'}
};
const METRICS = {
  high:{field:'maxTemperature',label:'Maximum temperature',unit:'°F',kind:'temperature'},
  low:{field:'minTemperature',label:'Minimum temperature',unit:'°F',kind:'temperature'},
  temperature:{field:'temperature',label:'Temperature',unit:'°F',kind:'temperature'},
  rain:{field:'quantitativePrecipitation',label:'Liquid precipitation (includes melted snow/ice)',unit:'in',kind:'amount'},
  snow:{field:'snowfallAmount',label:'Snowfall',unit:'in',kind:'amount'},
  ice:{field:'iceAccumulation',label:'Ice accumulation',unit:'in',kind:'amount'},
  wind:{field:'windSpeed',label:'Sustained wind',unit:'mph',kind:'wind'},
  gust:{field:'windGust',label:'Wind gust',unit:'mph',kind:'wind'},
  precipitation_probability:{field:'probabilityOfPrecipitation',label:'NWS precipitation probability',unit:'%',kind:'probability'}
};
const ORIGIN='https://api.weather.gov',MAX_AGE=12*3600000;
const cache=new Map();
function stamp(value){const n=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(n)?n:null;}
function fresh(value,now,maxAge=MAX_AGE){const n=stamp(value);return n!==null&&now-n>=-300000&&now-n<=maxAge;}
function convert(value,unit,kind){
  if(typeof value!=='number'||!Number.isFinite(value))return null;
  const u=typeof unit==='string'?unit.split(':').pop():'';
  let n=null;
  if(kind==='temperature')n=u==='degC'?value*9/5+32:u==='degF'?value:null;
  if(kind==='amount')n=u==='mm'?value/25.4:u==='cm'?value/2.54:u==='m'?value/0.0254:u==='in'?value:null;
  if(kind==='wind')n=['km_h','km_h-1'].includes(u)?value/1.609344:u==='m_s-1'?value*2.236936292:u==='kn'?value*1.150779448:['mi_h','mi_h-1'].includes(u)?value:null;
  if(kind==='probability')n=u==='percent'?value:null;
  if(n===null||!Number.isFinite(n)||kind!=='temperature'&&n<0||kind==='probability'&&n>100)return null;
  return n;
}
function interval(value){
  if(typeof value!=='string')return null;
  const [start,duration,...rest]=value.split('/'),from=stamp(start);
  // NWS ISO-8601 durations use days, hours, minutes and seconds; reject unsupported forms.
  const m=typeof duration==='string'&&/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
  if(rest.length||from===null||!m)return null;
  const ms=((Number(m[1]||0)*24+Number(m[2]||0))*3600+Number(m[3]||0)*60+Number(m[4]||0))*1000;
  return ms>0&&ms<=7*86400000?{starts_at:new Date(from).toISOString(),ends_at:new Date(from+ms).toISOString()}:null;
}
function normalizeGrid(raw,now){
  const p=raw?.properties;
  if(!p||!fresh(p.updateTime,now))throw Error('stale_forecast');
  const metrics={};
  for(const [id,m] of Object.entries(METRICS)){
    const data=p[m.field],values=Array.isArray(data?.values)?data.values:[];
    metrics[id]={label:m.label,unit:m.unit,intervals:values.slice(0,500).flatMap(row=>{
      const range=interval(row?.validTime),value=convert(row?.value,data?.uom,m.kind);
      return range&&value!==null&&Date.parse(range.ends_at)>now&&Date.parse(range.starts_at)<now+7*86400000?[{...range,value}]:[];
    }).sort((a,b)=>a.starts_at.localeCompare(b.starts_at))};
  }
  return {issued_at:new Date(p.updateTime).toISOString(),valid_until:new Date(Date.parse(p.updateTime)+MAX_AGE).toISOString(),metrics};
}
async function read(url,signal){
  const u=new URL(url);
  if(u.origin!==ORIGIN||u.username||u.password)throw Error('invalid_source');
  const r=await fetch(u.href,{headers:{Accept:'application/geo+json','User-Agent':'TK-Empire-Weather-Research (https://www.tkempire.io)'},redirect:'error',signal});
  if(!r.ok||Number(r.headers.get('content-length'))>2000000)throw Error('weather_unavailable');
  const body=await r.text();if(Buffer.byteLength(body)>2000000)throw Error('weather_size');
  return JSON.parse(body);
}
function observation(raw,now){
  const p=raw?.properties;
  if(!p||!fresh(p.timestamp,now,2*3600000))return null;
  const temperature=convert(p.temperature?.value,p.temperature?.unitCode,'temperature');
  return {observed_at:new Date(p.timestamp).toISOString(),temperature,unit:'°F',description:typeof p.textDescription==='string'?p.textDescription.slice(0,200):''};
}
function alerts(raw,now){
  if(!Array.isArray(raw?.features))throw Error('alerts_schema');
  return raw.features.slice(0,100).flatMap(f=>{
    const p=f?.properties;
    if(!p||p.status!=='Actual'||!fresh(p.sent,now,7*86400000)||stamp(p.expires)===null||Date.parse(p.expires)<=now)return [];
    return [{event:String(p.event||'Weather alert').slice(0,160),severity:String(p.severity||'Unknown').slice(0,40),headline:String(p.headline||'').slice(0,500),expires_at:new Date(p.expires).toISOString()}];
  });
}
function send(res,code,body){res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','no-store');return res.status(code).json(body);}
module.exports=async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  const id=req.query?.location??'nyc';
  if(typeof id!=='string'||!Object.hasOwn(LOCATIONS,id)||Object.keys(req.query||{}).some(k=>k!=='location'))return send(res,400,{status:'invalid_location'});
  const location=LOCATIONS[id],now=Date.now(),cached=cache.get(id);
  if(cached&&now-cached.at<60000)return send(res,200,cached.body);
  try{
    const signal=AbortSignal.timeout(10000);
    const pointRead=read(`${ORIGIN}/points/${location.lat},${location.lon}`,signal);
    const hourlyRead=async()=>{
      const point=await pointRead,url=point?.properties?.forecastHourly;
      if(typeof url!=='string'||!/^https:\/\/api\.weather\.gov\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}\/forecast\/hourly$/.test(url))throw Error('hourly_source');
      return sources.normalizeHourly(await read(url,signal),{id,...location},Date.now());
    };
    let grid=null;
    const forecastRead=async()=>{
      const point=await pointRead;
      grid=point?.properties?.forecastGridData;
      if(typeof grid!=='string'||!/^https:\/\/api\.weather\.gov\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}$/.test(grid))throw Error('point_schema');
      return read(grid,signal);
    };
    const results=await Promise.allSettled([
      forecastRead(),
      read(`${ORIGIN}/stations/${location.station}/observations/latest`,signal),
      read(`${ORIGIN}/alerts/active?point=${location.lat},${location.lon}`,signal),
      hourlyRead(),sources.metForecast({id,...location},signal),
      rainfall.read({id,...location,report_code:contracts.reportCode(id)},read,signal)
    ]);
    let forecast=null,observed=null,activeAlerts=null;
    try{if(results[0].status==='fulfilled')forecast=normalizeGrid(results[0].value,now);}catch{}
    try{if(results[1].status==='fulfilled')observed=observation(results[1].value,now);}catch{}
    try{if(results[2].status==='fulfilled')activeAlerts=alerts(results[2].value,now);}catch{}
    const comparisonSources=[
      results[3].status==='fulfilled'?results[3].value:{id:'nws_hourly',provider_id:'nws',name:'NWS hourly · same NOAA provider',status:'unavailable',reason:'NWS hourly forecast unavailable.'},
      results[4].status==='fulfilled'?results[4].value:{id:'met_no',provider_id:'met_no',name:'MET Norway · ECMWF global',status:'unavailable',reason:'MET Norway forecast unavailable.'}
    ];
    const observedRain=results[5].status==='fulfilled'?results[5].value:{status:'unavailable',reason:'Station precipitation report unavailable.'};
    if(!forecast&&!observed&&activeAlerts===null&&observedRain.status!=='ok')throw Error('all_unavailable');
    const body={schema_version:1,status:'ok',source:'NOAA / National Weather Service',location:{id,...location},
      snapshot_fetched_at:new Date().toISOString(),expires_at:new Date(now+60000).toISOString(),forecast,observation:observed,alerts:activeAlerts,
      source_urls:{forecast:forecast?grid:null,observation:`${ORIGIN}/stations/${location.station}/observations/latest`,alerts:`${ORIGIN}/alerts/active?point=${location.lat},${location.lon}`},
      rainfall_observation:observedRain,
      comparison_sources:comparisonSources,comparison_partial:comparisonSources.some(s=>s.status==='unavailable'),
      partial:!forecast||!observed||activeAlerts===null,execution_enabled:false,settlement_mapping_verified:false};
    if(!body.partial)cache.set(id,{at:now,body});
    return send(res,200,body);
  }catch{return send(res,503,{schema_version:1,status:'upstream_unavailable',error:'Weather data is unavailable. No forecast or signal has been inferred.'});}
};
module.exports._test={convert,interval,normalizeGrid,observation,alerts,clearCache:()=>cache.clear()};
