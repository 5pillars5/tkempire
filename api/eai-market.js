'use strict';
// Public, read-only market context for the EAI Live Deck: indicative mark price,
// prior-day price, 24h notional volume, funding and open interest for EAI's fixed universe.
const {EAI_UNIVERSE,num,positive,nonNegative,send,postInfo}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CONTEXT';
module.exports=async function eaiMarket(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,assets:{}});}
  try{
    const data=await postInfo({type:'metaAndAssetCtxs'},3000000);
    if(!Array.isArray(data)||data.length<2||!data[0]||!Array.isArray(data[0].universe)||
      !Array.isArray(data[1])||data[1].length!==data[0].universe.length)
      return send(res,502,{status:'market_data_unavailable',source:SOURCE,assets:{}});
    const assets=Object.create(null),unavailable=[];
    for(const name of EAI_UNIVERSE){
      const i=data[0].universe.findIndex(u=>u&&u.name===name);
      const ctx=i>=0?data[1][i]:null;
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
