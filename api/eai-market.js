'use strict';
// Public, read-only market context for the EAI Live Deck: indicative mark price,
// prior-day price, 24h notional volume, funding and open interest for EAI's fixed universe.
const {EAI_UNIVERSE,EXTRA_MARKETS,num,positive,nonNegative,send,postInfo}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CONTEXT';
module.exports=async function eaiMarket(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,assets:{}});}
  try{
    const extraDexes=[...new Set(Object.values(EXTRA_MARKETS).map(m=>m.dex))];
    const [main,...extra]=await Promise.allSettled([postInfo({type:'metaAndAssetCtxs'},3000000),...extraDexes.map(dex=>postInfo({type:'metaAndAssetCtxs',dex},3000000))]);
    const data=main.status==='fulfilled'?main.value:null;
    if(!Array.isArray(data)||data.length<2||!data[0]||!Array.isArray(data[0].universe)||
      !Array.isArray(data[1])||data[1].length!==data[0].universe.length)
      return send(res,502,{status:'market_data_unavailable',source:SOURCE,assets:{}});
    const assets=Object.create(null),unavailable=[];
    const lookup=(d,name)=>{if(!Array.isArray(d)||!d[0]||!Array.isArray(d[0].universe)||!Array.isArray(d[1])||d[1].length!==d[0].universe.length)return null;const i=d[0].universe.findIndex(u=>u&&u.name===name);return i>=0?d[1][i]:null;};
    const targets=[...EAI_UNIVERSE.map(n=>[n,data,n]),...Object.entries(EXTRA_MARKETS).map(([n,m])=>{const r=extra[extraDexes.indexOf(m.dex)];return [n,r&&r.status==='fulfilled'?r.value:null,m.hl];})];
    for(const [name,src,hl] of targets){
      const ctx=lookup(src,hl)||(hl!==name?lookup(src,name):null);
      const mark=ctx&&positive(ctx.markPx),prev=ctx&&positive(ctx.prevDayPx);
      if(!mark||!prev){unavailable.push(name);continue;}
      const f=num(ctx.funding),oi=nonNegative(ctx.openInterest),vol=nonNegative(ctx.dayNtlVlm);
      assets[name]={mark,prev_day:prev,day_volume_usd:vol,
        funding_hourly:f!==null&&Math.abs(f)<1?f:null,
        open_interest_usd:oi!==null?Number((oi*mark).toFixed(2)):null};
    }
    if(!Object.keys(assets).length)return send(res,502,{status:'market_data_unavailable',source:SOURCE,assets:{}});
    return send(res,200,{status:'ok',source:SOURCE,market:'hyperliquid_mainnet_perpetuals',
      retrieved_at:new Date().toISOString(),assets,unavailable,
      disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
  }catch{return send(res,502,{status:'market_data_unavailable',source:SOURCE,assets:{}});}
};
