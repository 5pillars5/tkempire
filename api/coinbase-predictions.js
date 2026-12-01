'use strict';

// Public exchange data only. Coinbase availability and Coinbase quotes are not inferred.
const ORIGIN = 'https://external-api.kalshi.com/trade-api/v2';
const SERIES = {btc:'KXBTCD',eth:'KXETHD',sol:'KXSOLD'};
const TICKER = /^[A-Z0-9][A-Z0-9.\-]{0,119}$/;
const MAX_BYTES = 2400000;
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
    rules:text(m.rules_primary,2000),coinbase_availability:'unverified'};
}
function send(res,status,body){
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control',status===200?'public, max-age=0, s-maxage=20':'no-store');
  return res.status(status).json(body);
}
module.exports=async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  const asset=req.query?.asset??'btc';
  if(typeof asset!=='string'||!Object.hasOwn(SERIES,asset))return send(res,400,{status:'invalid_asset'});
  const series=SERIES[asset];
  try{
    const upstream=await fetch(ORIGIN+'/markets?status=open&series_ticker='+series+'&limit=200',{
      method:'GET',headers:{Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8500)
    });
    if(!upstream.ok)throw Error('upstream_http');
    if(Number(upstream.headers.get('content-length'))>MAX_BYTES)throw Error('upstream_size');
    const body=await upstream.text();if(Buffer.byteLength(body)>MAX_BYTES)throw Error('upstream_size');
    const raw=JSON.parse(body);
    if(!raw||!Array.isArray(raw.markets)||raw.markets.length>200||typeof raw.cursor!=='string')throw Error('upstream_schema');
    const now=Date.now(),seen=new Set();
    const markets=raw.markets.map(m=>normalize(m,series,now)).filter(m=>{
      if(!m||seen.has(m.ticker))return false;seen.add(m.ticker);return true;
    }).sort((a,b)=>(b.volume_24h_contracts??0)-(a.volume_24h_contracts??0)||a.closes_at.localeCompare(b.closes_at));
    return send(res,200,{schema_version:1,status:'ok',source:'Kalshi public market data',
      asset,series_ticker:series,snapshot_fetched_at:new Date(now).toISOString(),
      sampled:true,more_available:!!raw.cursor||markets.length>60,markets:markets.slice(0,60),
      coinbase_availability:'unverified',execution_enabled:false,
      coinbase_url:'https://www.coinbase.com/predictions'});
  }catch{
    return send(res,503,{schema_version:1,status:'upstream_unavailable',markets:[],
      error:'Market data is unavailable. No prices have been inferred.'});
  }
};
module.exports._test={normalize,number};
