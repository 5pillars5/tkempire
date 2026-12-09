'use strict';
// Public, read-only 5-minute candles for one pair of EAI's fixed universe.
const {EAI_UNIVERSE,positive,nonNegative,send,postInfo}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CANDLES';
const STEP=5*60000,COUNT=50;
module.exports=async function eaiCandles(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,candles:[]});}
  let coin='';
  try{coin=new URL(req.url||'/','https://www.tkempire.io').searchParams.get('coin')||'';}catch{coin='';}
  coin=coin.toUpperCase();
  if(!EAI_UNIVERSE.includes(coin))return send(res,400,{status:'unsupported_asset',source:SOURCE,candles:[]});
  try{
    const endTime=Date.now(),startTime=endTime-(COUNT+5)*STEP;
    const rows=await postInfo({type:'candleSnapshot',req:{coin,interval:'5m',startTime,endTime}},500000);
    if(!Array.isArray(rows))return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});
    const candles=[];
    for(const r of rows){
      if(!r||typeof r!=='object')continue;
      const t=Number(r.t),o=positive(r.o),h=positive(r.h),l=positive(r.l),c=positive(r.c),v=nonNegative(r.v);
      if(!Number.isSafeInteger(t)||t<startTime-STEP||t>endTime+STEP||!o||!h||!l||!c||v===null)continue;
      if(h<l||h<Math.max(o,c)||l>Math.min(o,c))continue;
      candles.push({t,o,h,l,c,v});
    }
    candles.sort((a,b)=>a.t-b.t);
    const out=candles.slice(-COUNT);
    if(out.length<10)return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});
    return send(res,200,{status:'ok',source:SOURCE,coin,interval:'5m',retrieved_at:new Date().toISOString(),
      candles:out,disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
  }catch{return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});}
};
