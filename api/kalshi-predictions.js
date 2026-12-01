'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const weatherContracts=require('../assets/js/weather-contract-core');

// Read-only public Kalshi exchange data; no accounts or trading.
const ORIGIN = 'https://external-api.kalshi.com/trade-api/v2';
const SERIES = {btc:'KXBTCD',eth:'KXETHD',sol:'KXSOLD'};
const CATEGORIES={crypto:'Crypto',politics:'Politics',economics:'Economics',sports:'Sports',weather:'Climate and Weather'};
const TICKER = /^[A-Z0-9][A-Z0-9.\-]{0,119}$/;
const MAX_BYTES = 2400000;
const catalogCache=new Map();
const MAX_SERIES=8, MARKET_LIMIT=80;
function number(value,max=1e14){
  if(typeof value!=='string'&&typeof value!=='number')return null;
  if(typeof value==='string'&&!/^\d+(?:\.\d+)?$/.test(value))return null;
  const n=Number(value);return Number.isFinite(n)&&n>=0&&n<=max?n:null;
}
function text(value,max=240){return typeof value==='string'?value.trim().slice(0,max):'';}
function date(value){return typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;}
function normalize(m,series,now){
  if(!m||!TICKER.test(m.ticker||'')||!TICKER.test(m.event_ticker||'')||
    !m.event_ticker.startsWith(series+'-')||!m.ticker.startsWith(m.event_ticker+'-')||
    m.status!=='active'||m.market_type!=='binary')return null;
  const close=date(m.close_time),open=date(m.open_time),title=text(m.title);
  if(!title||!close||Date.parse(close)<=now||!open||Date.parse(open)>now)return null;
  const volume=number(m.volume_fp);
  const bid=number(m.yes_bid_dollars,1),ask=number(m.yes_ask_dollars,1);
  const validBook=bid!==null&&ask!==null&&bid<=ask;
  return {ticker:m.ticker,event_ticker:m.event_ticker,title,
    outcome:text(m.yes_sub_title||m.subtitle,180)||'Yes',closes_at:close,
    yes_bid:validBook&&bid>0?bid:null,yes_ask:validBook&&ask<1?ask:null,
    no_bid:number(m.no_bid_dollars,1),no_ask:number(m.no_ask_dollars,1),
    last_price:volume>0?number(m.last_price_dollars,1):null,
    volume_contracts:volume,volume_24h_contracts:number(m.volume_24h_fp),
    rules:text(m.rules_primary,2000)};
}
function send(res,status,body){
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control',status===200&&!body.partial?'public, max-age=0, s-maxage=20':'no-store');
  return res.status(status).json(body);
}
async function readPublic(path,signal,maxBytes=MAX_BYTES){
  const options={method:'GET',headers:{Accept:'application/json'},redirect:'error',cache:'no-store',signal};
  let upstream=await fetch(ORIGIN+path,options);
  if(upstream.status===429){
    const header=upstream.headers.get('retry-after');
    const retry=header?(Number.isFinite(Number(header))?Number(header)*1000:Date.parse(header)-Date.now()):1000;
    if(!Number.isFinite(retry)||retry>2000)throw Error('upstream_rate_limit');
    await upstream.body?.cancel();
    await delay(Math.max(100,retry),undefined,{signal});upstream=await fetch(ORIGIN+path,options);
  }
  if(!upstream.ok)throw Error('upstream_http');
  if(Number(upstream.headers.get('content-length'))>maxBytes)throw Error('upstream_size');
  const body=await upstream.text();if(Buffer.byteLength(body)>maxBytes)throw Error('upstream_size');
  return JSON.parse(body);
}
async function limitedReads(items,read){
  const results=new Array(items.length);let next=0;
  await Promise.all(Array.from({length:Math.min(2,items.length)},async()=>{
    while(next<items.length){const index=next++;
      try{results[index]={status:'fulfilled',value:await read(items[index])};}
      catch(reason){results[index]={status:'rejected',reason};}
    }
  }));return results;
}
function categorySeries(raw,label){
  if(!raw||!Array.isArray(raw.series)||raw.series.length>10000)throw Error('catalog_schema');
  const seen=new Set();
  return raw.series.filter(s=>{
    if(!s||!TICKER.test(s.ticker||'')||seen.has(s.ticker)||
      !(Array.isArray(s.categories)?s.categories.includes(label):s.category===label))return false;
    seen.add(s.ticker);return true;
  }).map(s=>({ticker:s.ticker,title:text(s.title)||s.ticker,volume:number(s.volume_fp)??0}))
    .sort((a,b)=>b.volume-a.volume||a.ticker.localeCompare(b.ticker));
}
async function discover(category,signal){
  const cached=catalogCache.get(category);
  if(cached&&Date.now()-cached.at<300000)return cached.series;
  const raw=await readPublic('/series?category='+encodeURIComponent(CATEGORIES[category])+'&include_volume=true',signal,12000000);
  const series=categorySeries(raw,CATEGORIES[category]);
  catalogCache.set(category,{at:Date.now(),series});return series;
}
module.exports=async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  const category=req.query?.category??'crypto',asset=category==='crypto'?(req.query?.asset??'btc'):null;
  if(typeof category!=='string'||!Object.hasOwn(CATEGORIES,category))return send(res,400,{status:'invalid_category'});
  if(category==='crypto'?(typeof asset!=='string'||!Object.hasOwn(SERIES,asset)):req.query?.asset!==undefined)return send(res,400,{status:'invalid_asset'});
  try{
    const signal=AbortSignal.timeout(10000);
    const available=category==='crypto'?[{ticker:SERIES[asset],title:asset.toUpperCase()}]:await discover(category,signal);
    const selected=available.slice(0,MAX_SERIES),limit=category==='crypto'?200:MARKET_LIMIT;
    const results=await limitedReads(selected,async series=>{
      const raw=await readPublic('/markets?status=open&series_ticker='+series.ticker+'&limit='+limit,signal);
      if(!raw||!Array.isArray(raw.markets)||raw.markets.length>limit||typeof raw.cursor!=='string')throw Error('upstream_schema');
      return {series,raw};
    });
    const successful=results.filter(r=>r.status==='fulfilled').map(r=>r.value);
    if(selected.length&&!successful.length)throw Error('upstream_unavailable');
    const now=Date.now(),seen=new Set();
    const markets=successful.flatMap(({series,raw})=>raw.markets.map(m=>{
      const normalized=normalize(m,series.ticker,now);
      return normalized?{...normalized,category,series_ticker:series.ticker,series_title:series.title,...(category==='weather'?{weather_contract:weatherContracts.match(m,series.ticker)}:{})}:null;
    })).filter(m=>{
      if(!m||seen.has(m.ticker))return false;seen.add(m.ticker);return true;
    }).sort((a,b)=>(b.volume_24h_contracts??0)-(a.volume_24h_contracts??0)||a.closes_at.localeCompare(b.closes_at));
    return send(res,200,{schema_version:2,status:'ok',source:'Kalshi public market data',
      category,category_label:CATEGORIES[category],asset,series_ticker:category==='crypto'?SERIES[asset]:null,
      series_sampled:successful.length,series_available:available.length,
      partial:successful.length<selected.length,unavailable_series:selected.length-successful.length,
      snapshot_fetched_at:new Date(now).toISOString(),
      sampled:true,more_available:available.length>selected.length||successful.some(s=>!!s.raw.cursor)||markets.length>60,markets:markets.slice(0,60),
      execution_enabled:false});
  }catch{
    return send(res,503,{schema_version:2,status:'upstream_unavailable',markets:[],
      error:'Market data is unavailable. No prices have been inferred.'});
  }
};
module.exports._test={normalize,number,categorySeries,clearCatalog:()=>catalogCache.clear()};
