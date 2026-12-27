'use strict';
/* Fixed, published rule for turning an EAI chart setup into a scored paper trade.
 *  - Entry at the confirming candle's close; stop and TP1/TP2/TP3 (1R/2R/3R) fixed at that moment.
 *  - Scale out in thirds: one third at each target.
 *  - The stop closes whatever is still open. Conservative: if one candle touches the stop and a
 *    target, the stop counts first.
 *  - Time limit: anything still open after MAX_HOLD candles closes at that candle's close.
 *  - Fees: FEE_RATE round trip (taker in and out), converted to R and subtracted.
 *  - Result in R (multiples of the initial risk), net of fees. Closed candles only.
 * Research only: a chart-study paper trade, not a Genesis trade, not advice. */
const MAX_HOLD=60,FEE_RATE=0.0009;
function simulate(setup,closed,{maxHold=MAX_HOLD,feeRate=FEE_RATE}={}){
  if(!setup||!setup.targets||!(setup.risk>0))return null;
  const B=setup.side==='BUY',d=B?1:-1,hits=[];let stop=null,expire=null,realized=0,open=3;
  for(let j=setup.i+1;j<closed.length;j++){
    const k=closed[j];
    if(B?k.l<=setup.stop:k.h>=setup.stop){realized-=open;open=0;stop={i:j,t:k.t,price:setup.stop};break;}
    while(hits.length<3&&(B?k.h>=setup.targets[hits.length]:k.l<=setup.targets[hits.length])){realized+=hits.length+1;open--;hits.push({n:hits.length+1,i:j,t:k.t});}
    if(!open)break;
    if(j-setup.i>=maxHold){const r=(k.c-setup.entry)*d/setup.risk;realized+=open*r;open=0;expire={i:j,t:k.t,price:k.c};break;}
  }
  const closedAt=stop?stop.i:hits.length===3?hits[2].i:expire?expire.i:null;
  const fee=feeRate*setup.entry/setup.risk;
  return {hits,stop,expire,closed:closedAt!==null,closed_i:closedAt,
    pnl_r:closedAt===null?null:Number((realized/3-fee).toFixed(4)),fee_r:Number(fee.toFixed(4)),
    result:stop?(hits.length?'STOPPED_AFTER_TP'+hits.length:'STOPPED'):hits.length===3?'TP3':expire?'TIME_EXIT'+(hits.length?'_AFTER_TP'+hits.length:''):'OPEN'};
}
// Scorecard row (Genesis closed_trades shape, unit R) for a closed simulated trade.
function toTrade(pair,tf,setup,sim,closed,source){
  if(!sim||!sim.closed)return null;
  return {asset:pair,side:setup.side,timeframe:tf,kind:setup.kind,touches:setup.touches,
    opened_at:new Date(closed[setup.i].t+stepOf(closed)).toISOString(),
    closed_at:new Date(closed[sim.closed_i].t+stepOf(closed)).toISOString(),
    realized_pnl:sim.pnl_r,pnl_unit:'R',risk_pct:Number((setup.risk/setup.entry).toFixed(6)),result:sim.result,source};
}
function stepOf(c){return c.length>1?c[1].t-c[0].t:0;}
module.exports={simulate,toTrade,MAX_HOLD,FEE_RATE};
