'use strict';
// Shared, read-only helpers for the EAI Live Deck market routes.
// Public Hyperliquid info endpoint only: no keys, no wallets, no order methods.
const UPSTREAM='https://api.hyperliquid.xyz/info';
// The 15 pairs EAI tracks (data/eai_state.json coin_memory). Fixed: callers can never add symbols.
const EAI_UNIVERSE=Object.freeze(['BTC','ETH','SOL','XRP','DOGE','ADA','AVAX','LINK','DOT','BNB','APT','ARB','OP','INJ','TIA']);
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
module.exports={EAI_UNIVERSE,num,positive,nonNegative,send,postInfo};
