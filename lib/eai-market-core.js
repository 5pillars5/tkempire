'use strict';
// Shared, read-only helpers for the EAI Live Deck market routes.
// Public Hyperliquid info endpoint only: no keys, no wallets, no order methods.
const UPSTREAM='https://api.hyperliquid.xyz/info';
// The 15 pairs EAI tracks (data/eai_state.json coin_memory). Fixed: callers can never add symbols.
const EAI_UNIVERSE=Object.freeze(['BTC','ETH','SOL','XRP','DOGE','ADA','AVAX','LINK','DOT','BNB','APT','ARB','OP','INJ','TIA']);
// Extra chart-only markets (not part of EAI's universe, never scanned or alerted).
// GOLD = trade[XYZ]'s HIP-3 gold perpetual on Hyperliquid; references XAU/USD spot gold (USD/troy oz).
// The API returns perpetual market candles, not broker spot quotes. See trade[XYZ] Specification Index.
const EXTRA_MARKETS=Object.freeze({
  GOLD:Object.freeze({hl:'xyz:GOLD',dex:'xyz',label:'Gold perp (trade[XYZ] on Hyperliquid)'}),
  // FX: trade[XYZ] perps. EUR is quoted as EUR/USD; JPY is quoted as USD/JPY.
  EUR:Object.freeze({hl:'xyz:EUR',dex:'xyz',label:'EUR/USD perp (trade[XYZ] on Hyperliquid)'}),
  JPY:Object.freeze({hl:'xyz:JPY',dex:'xyz',label:'USD/JPY perp (trade[XYZ] on Hyperliquid)'})
});
const CHART_COINS=Object.freeze([...EAI_UNIVERSE,...Object.keys(EXTRA_MARKETS)]);
const NUM=/^-?(?:\d+)(?:\.\d+)?(?:e-?\d+)?$/i;
function num(v){
  if(typeof v==='number')return Number.isFinite(v)?v:null;
  if(typeof v!=='string'||!NUM.test(v))return null;
  const n=Number(v);return Number.isFinite(n)?n:null;
}
function positive(v,max=1e9){const n=num(v);return n!==null&&n>0&&n<=max?n:null;}
function nonNegative(v,max=1e13){const n=num(v);return n!==null&&n>=0&&n<=max?n:null;}
function send(res,code,body){
  res.setHeader('Cache-Control','no-store, max-age=0');
  res.setHeader('X-Content-Type-Options','nosniff');
  return res.status(code).json({schema_version:1,...body});
}
async function postInfo(body,maxBytes){
  const response=await fetch(UPSTREAM,{method:'POST',redirect:'error',cache:'no-store',
    headers:{'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(4500)});
  if(!response.ok)return null;
  const size=Number(response.headers.get('content-length'));
  if(Number.isFinite(size)&&size>maxBytes)return null;
  const raw=await response.text();
  if(Buffer.byteLength(raw,'utf8')>maxBytes)return null;
  return JSON.parse(raw);
}
const INTERVALS=Object.freeze({'1m':60000,'5m':300000,'15m':900000,'1h':3600000,'4h':14400000,'1d':86400000});
// Fetch and validate up to `count` candles for one EAI coin. Returns null on any upstream problem.
async function fetchCandles(coin,interval,count=300,now=Date.now(),maxBytes=600000){
  if(!CHART_COINS.includes(coin)||!Object.hasOwn(INTERVALS,interval))return null;
  const STEP=INTERVALS[interval],endTime=now,startTime=endTime-(count+5)*STEP;
  const hl=Object.hasOwn(EXTRA_MARKETS,coin)?EXTRA_MARKETS[coin].hl:coin;
  const rows=await postInfo({type:'candleSnapshot',req:{coin:hl,interval,startTime,endTime}},maxBytes);
  if(!Array.isArray(rows))return null;
  const candles=[];
  for(const r of rows){
    if(!r||typeof r!=='object')continue;
    const t=Number(r.t),o=positive(r.o),h=positive(r.h),l=positive(r.l),c=positive(r.c),v=nonNegative(r.v);
    if(!Number.isSafeInteger(t)||t<startTime-STEP||t>endTime+STEP||!o||!h||!l||!c||v===null)continue;
    if(h<l||h<Math.max(o,c)||l>Math.min(o,c))continue;
    candles.push({t,o,h,l,c,v});
  }
  candles.sort((a,b)=>a.t-b.t);
  const out=[];for(const k of candles)if(!out.length||out.at(-1).t!==k.t)out.push(k);
  return out.slice(-count);
}
// Opt-in, chart-only TP15 source contract. The existing candle consumers keep their exact path.
const TP15_COINS=Object.freeze(['BTC','ETH','SOL','XRP','GOLD','EUR','JPY']);
const TP15_PROVENANCE='HL_CANDLE_IDENTITY_V1';
async function fetchVerifiedTp15Candles(coin,now=Date.now(),maxBytes=600000){
  if(!TP15_COINS.includes(coin)||!Number.isSafeInteger(now)||now<0)return null;
  const STEP=INTERVALS['15m'],count=300,startTime=now-(count+5)*STEP;
  const hl=Object.hasOwn(EXTRA_MARKETS,coin)?EXTRA_MARKETS[coin].hl:coin;
  const rows=await postInfo({type:'candleSnapshot',req:{coin:hl,interval:'15m',startTime,endTime:now}},maxBytes);
  if(!Array.isArray(rows)||rows.length>count+6)return null;
  const seen=new Set(),candles=[];
  for(const r of rows){
    // Never silently discard ambiguous or mismatched evidence. Freeze the request
    // cutoff before the upstream call, not after a candle boundary may have passed.
    if(!r||typeof r!=='object'||r.s!==hl||r.i!=='15m'||!Number.isSafeInteger(r.t)||r.t%STEP||r.t<Math.max(0,startTime-STEP)||r.t>now||r.T!==r.t+STEP-1||seen.has(r.t))return null;
    const o=positive(r.o),h=positive(r.h),l=positive(r.l),c=positive(r.c),v=nonNegative(r.v);
    if(!o||!h||!l||!c||v===null||h<Math.max(o,c,l)||l>Math.min(o,c))return null;
    seen.add(r.t);candles.push({t:r.t,T:r.T,s:r.s,i:r.i,o,h,l,c,v});
  }
  candles.sort((a,b)=>a.t-b.t);
  return {candles:candles.slice(-count),provenance:TP15_PROVENANCE,source_cutoff_ms:now};
}
module.exports={EAI_UNIVERSE,EXTRA_MARKETS,CHART_COINS,INTERVALS,num,positive,nonNegative,send,postInfo,fetchCandles,TP15_COINS,fetchVerifiedTp15Candles};
