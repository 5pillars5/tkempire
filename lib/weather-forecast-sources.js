'use strict';
const config=require('../data/weather-source-config.json');
const META={id:'met_no',provider_id:'met_no',name:'MET Norway · ECMWF global',model_family:'ECMWF IFS',attribution:'Derived from MET Norway data (CC BY 4.0); calculations by TK Empire.',url:'https://docs.api.met.no/doc/License'};
const memory=new Map(),pending=new Map(),MIN_INTERVAL=3*3600000,MAX_AGE=12*3600000;
let testCache;
function validStamp(value,now){const n=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(n)&&n<=now+300000&&now-n<=MAX_AGE;}
function normalizeMet(raw,location,now){
  const p=raw?.properties,meta=p?.meta,rows=p?.timeseries;
  if(!validStamp(meta?.updated_at,now)||meta?.units?.air_temperature!=='celsius'||meta?.units?.precipitation_amount!=='mm'||!Array.isArray(rows)||rows.length>500)throw Error('met_schema');
  const points=[],rain=[];let previous=-Infinity;
  for(const row of rows){
    const at=Date.parse(row?.time);if(!Number.isFinite(at)||at<=previous)throw Error('met_times');previous=at;
    const temp=row.data?.instant?.details?.air_temperature;
    if(typeof temp==='number'&&Number.isFinite(temp)&&temp>=-100&&temp<=70)points.push({at:new Date(at).toISOString(),value:temp*9/5+32});
    const hours=row.data?.next_1_hours?1:row.data?.next_6_hours?6:null;
    const amount=hours&&row.data['next_'+hours+'_hours']?.details?.precipitation_amount;
    if(typeof amount==='number'&&Number.isFinite(amount)&&amount>=0)rain.push({starts_at:new Date(at).toISOString(),ends_at:new Date(at+hours*3600000).toISOString(),value:amount/25.4});
  }
  return {...META,status:'ok',location_id:location.id,issued_at:new Date(meta.updated_at).toISOString(),valid_until:new Date(Date.parse(meta.updated_at)+MAX_AGE).toISOString(),temperature:{unit:'°F',points},rain:{unit:'in',intervals:rain}};
}
function normalizeHourly(raw,location,now){
  const meta={id:'nws_hourly',provider_id:'nws',name:'NWS hourly · same NOAA provider',model_family:'NWS forecast grid',url:'https://www.weather.gov/documentation/services-web-api'};
  const p=raw?.properties;
  if(!validStamp(p?.updateTime,now)||!Array.isArray(p?.periods)||p.periods.length>500)throw Error('hourly_schema');
  const points=[];let previous=-Infinity;
  for(const row of p.periods){
    const at=Date.parse(row?.startTime),end=Date.parse(row?.endTime);
    if(!Number.isFinite(at)||at<=previous||end-at!==3600000)throw Error('hourly_times');previous=at;
    if(typeof row.temperature==='number'&&Number.isFinite(row.temperature)&&['F','C'].includes(row.temperatureUnit))points.push({at:new Date(at).toISOString(),value:row.temperatureUnit==='F'?row.temperature:row.temperature*9/5+32});
  }
  return {...meta,status:'ok',location_id:location.id,issued_at:new Date(p.updateTime).toISOString(),valid_until:new Date(Date.parse(p.updateTime)+MAX_AGE).toISOString(),temperature:{unit:'°F',points}};
}
function durableCache(){
  if(testCache)return testCache;
  if(process.env.VERCEL!=='1')return null;
  return require('@vercel/functions').getCache({namespace:'tkempire-weather-met-v1'});
}
async function metForecast(location,signal){
  if(config.met_no.enabled!==true||!config.met_no.terms_accepted_at)return {...META,status:'disabled',reason:'MET Norway is not enabled; human acceptance of provider terms is required.'};
  const key=location.id;
  if(pending.has(key))return pending.get(key);
  const task=(async()=>{
    let cache;
    try{cache=durableCache();}catch{return {...META,status:'unavailable',reason:'Shared provider cache unavailable.'};}
    // Production requests require a shared cache to preserve the provider refresh interval.
    if(process.env.VERCEL==='1'&&!cache)return {...META,status:'unavailable',reason:'Shared provider cache unavailable.'};
    const now=Date.now();let record=memory.get(key);
    try{if(!record&&cache)record=await cache.get(key);}catch{return {...META,status:'unavailable',reason:'Shared provider cache unavailable.'};}
    if(record&&now<record.retry_at)return record.forecast&&validStamp(record.forecast.issued_at,now)?record.forecast:{...META,status:'unavailable',reason:'Provider retry window active; no fresh forecast.'};
    const retryAt=now+MIN_INTERVAL;
    // Reserve a backoff record before contacting the upstream service. Fail closed if shared writes fail.
    const reservation={retry_at:retryAt,forecast:null,last_modified:record?.last_modified||null};
    try{if(cache)await cache.set(key,reservation,{ttl:86400,name:'met-forecast'});}catch{return {...META,status:'unavailable',reason:'Shared provider cache unavailable.'};}
    memory.set(key,reservation);
    const url=new URL('https://api.met.no/weatherapi/locationforecast/2.0/compact');
    url.searchParams.set('lat',String(Math.trunc(location.lat*10000)/10000));url.searchParams.set('lon',String(Math.trunc(location.lon*10000)/10000));
    const headers={Accept:'application/json','User-Agent':'TK-Empire-Weather/1.0 (https://www.tkempire.io; signals@tkempire.io)'};
    if(record?.forecast&&record.last_modified)headers['If-Modified-Since']=record.last_modified;
    try{
      const r=await fetch(url,{headers,redirect:'error',signal});
      const expires=Date.parse(r.headers.get('expires')),retryHeader=r.headers.get('retry-after');
      const retryAfter=retryHeader?(Number.isFinite(Number(retryHeader))?Number(retryHeader)*1000:Date.parse(retryHeader)-now):0;
      const next=Math.max(retryAt,Number.isFinite(expires)?expires:0,r.status===429&&Number.isFinite(retryAfter)?now+retryAfter:0);
      reservation.retry_at=next;
      let forecast;
      if(r.status===304&&record?.forecast){forecast=record.forecast;if(!validStamp(forecast.issued_at,Date.now()))throw Error('stale_met');}
      else{
        if(r.status!==200||Number(r.headers.get('content-length'))>1500000)throw Error('met_unavailable');
        const body=await r.text();if(Buffer.byteLength(body)>1500000)throw Error('met_size');
        forecast=normalizeMet(JSON.parse(body),location,Date.now());
      }
      const updated={retry_at:next,forecast,last_modified:r.headers.get('last-modified')||record?.last_modified||null};
      memory.set(key,updated);if(cache)await cache.set(key,updated,{ttl:Math.max(86400,Math.ceil((next-now)/1000)),name:'met-forecast'});
      return forecast;
    }catch{
      try{if(cache)await cache.set(key,reservation,{ttl:Math.max(86400,Math.ceil((reservation.retry_at-now)/1000)),name:'met-forecast'});}catch{}
      return {...META,status:'unavailable',reason:'MET Norway forecast unavailable; retry is delayed to respect provider limits.'};
    }
  })();
  pending.set(key,task);try{return await task;}finally{pending.delete(key);}
}
module.exports={metForecast,normalizeHourly};
module.exports._test={normalizeMet,normalizeHourly,setCache:value=>{testCache=value;},clear:()=>{memory.clear();pending.clear();testCache=undefined;},config};
