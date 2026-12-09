'use strict';
// Public, read-only candles for one pair of EAI's fixed universe, at a whitelisted timeframe.
const {EAI_UNIVERSE,positive,nonNegative,send,postInfo}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CANDLES';
const INTERVALS=Object.freeze({'1m':60000,'5m':300000,'15m':900000,'1h':3600000,'4h':14400000,'1d':86400000});
const COUNT=300;
module.exports=async function eaiCandles(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,candles:[]});}
  let coin='',interval='5m';
  try{const q=new URL(req.url||'/','https://www.tkempire.io').searchParams;coin=(q.get('coin')||'').toUpperCase();interval=(q.get('interval')||'5m').toLowerCase();}catch{coin='';}
  if(!EAI_UNIVERSE.includes(coin))return send(res,400,{status:'unsupported_asset',source:SOURCE,candles:[]});
  if(!Object.hasOwn(INTERVALS,interval))return send(res,400,{status:'unsupported_interval',source:SOURCE,candles:[]});
  const STEP=INTERVALS[interval];
  try{
    const endTime=Date.now(),startTime=endTime-(COUNT+5)*STEP;
    const rows=await postInfo({type:'candleSnapshot',req:{coin,interval,startTime,endTime}},600000);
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
    return send(res,200,{status:'ok',source:SOURCE,coin,interval,step_ms:STEP,retrieved_at:new Date().toISOString(),
      candles:out,disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
  }catch{return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});}
};
module.exports.INTERVALS=INTERVALS;
