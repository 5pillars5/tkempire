'use strict';
// Public, read-only candles for one pair of EAI's fixed universe, at a whitelisted timeframe.
const {EAI_UNIVERSE,INTERVALS,send,fetchCandles}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CANDLES';
module.exports=async function eaiCandles(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,candles:[]});}
  let coin='',interval='5m';
  try{const q=new URL(req.url||'/','https://www.tkempire.io').searchParams;coin=(q.get('coin')||'').toUpperCase();interval=(q.get('interval')||'5m').toLowerCase();}catch{coin='';}
  if(!EAI_UNIVERSE.includes(coin))return send(res,400,{status:'unsupported_asset',source:SOURCE,candles:[]});
  if(!Object.hasOwn(INTERVALS,interval))return send(res,400,{status:'unsupported_interval',source:SOURCE,candles:[]});
  try{
    const out=await fetchCandles(coin,interval,300);
    if(!out||out.length<10)return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});
    return send(res,200,{status:'ok',source:SOURCE,coin,interval,step_ms:INTERVALS[interval],retrieved_at:new Date().toISOString(),
      candles:out,disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
  }catch{return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});}
};
module.exports.INTERVALS=INTERVALS;
