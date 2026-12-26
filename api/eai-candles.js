'use strict';
// Public, read-only candles for one pair of EAI's fixed universe, at a whitelisted timeframe.
const {CHART_COINS,INTERVALS,send,fetchCandles,TP15_COINS,fetchVerifiedTp15Candles}=require('../lib/eai-market-core.js');
const SOURCE='HYPERLIQUID_PERP_CANDLES';
module.exports=async function eaiCandles(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,candles:[]});}
  let coin='',interval='5m',provenance='';
  try{const q=new URL(req.url||'/','https://www.tkempire.io').searchParams;coin=(q.get('coin')||'').toUpperCase();interval=(q.get('interval')||'5m').toLowerCase();provenance=q.get('provenance')||'';}catch{coin='';}
  if(!CHART_COINS.includes(coin))return send(res,400,{status:'unsupported_asset',source:SOURCE,candles:[]});
  if(!Object.hasOwn(INTERVALS,interval))return send(res,400,{status:'unsupported_interval',source:SOURCE,candles:[]});
  if(provenance&&(provenance!=='tp15-v1'||interval!=='15m'||!TP15_COINS.includes(coin)))return send(res,400,{status:'unsupported_provenance',source:SOURCE,candles:[]});
  try{
    if(provenance==='tp15-v1'){
      const out=await fetchVerifiedTp15Candles(coin);
      if(!out||out.candles.length<10)return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});
      return send(res,200,{status:'ok',source:SOURCE,coin,interval,step_ms:INTERVALS[interval],retrieved_at:new Date().toISOString(),...out,disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
    }
    const out=await fetchCandles(coin,interval,300);
    if(!out||out.length<10)return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});
    return send(res,200,{status:'ok',source:SOURCE,coin,interval,step_ms:INTERVALS[interval],retrieved_at:new Date().toISOString(),
      candles:out,disclosure:'MARKET_INDICATION_NOT_EXECUTABLE_PRICE'});
  }catch{return send(res,502,{status:'market_data_unavailable',source:SOURCE,candles:[]});}
};
module.exports.INTERVALS=INTERVALS;
