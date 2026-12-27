'use strict';
/* What the setups would net at Coinbase SPOT fees, which are far above the 0.09% perp fee in trades.js.
 * Additive: the 0.09% record and the permanent history are left exactly as they were.
 * Scope matches the live trader's filter (ops/coinbase-live-v1): B+ buys only, $50 each.
 * Every qualifying setup is counted; the trader's position and daily limits are not applied.
 * Rates checked against Colby's Coinbase account on 2026-12-26. Update them if the fee tier changes. */
const T=require('./trades.js');
const TAKER=0.0075,MAKER=0.0035,TRADE_USD=50;
const eligible=r=>r.side==='BUY'&&r.grade==='plus';
// Thirds that closed at a target. Those are limit prices, so at best they earn the maker rate.
function targetThirds(result){if(result==='TP3')return 3;const m=/AFTER_TP([12])$/.exec(result||'');return m?Number(m[1]):0;}
function costRate(result,targetRate=TAKER){const n=targetThirds(result);return TAKER+(n*targetRate+(3-n)*TAKER)/3;}
// Re-price one closed trade in dollars per TRADE_USD position. Null when its risk size is unknown.
function reprice(row,targetRate=TAKER){
  if(!(row.risk_pct>0)||!Number.isFinite(row.realized_pnl))return null;
  const gross=row.realized_pnl*row.risk_pct+T.FEE_RATE;   // undo the modeled perp fee
  return {...row,realized_pnl:Number((TRADE_USD*(gross-costRate(row.result,targetRate))).toFixed(4)),pnl_unit:'USD'};
}
function summary(rows,score){
  const pool=rows.filter(eligible),known=pool.filter(r=>reprice(r));
  const brief=rate=>{const o=known.length>=3?score(known.map(r=>reprice(r,rate))).overall:null;
    return o?{avg_usd:o.expectancy_per_trade,avg_usd_95ci:o.expectancy_95ci_day_bootstrap||null,total_usd:o.total_pnl,win_rate_ex_scratch:o.win_rate_ex_scratch}:null;};
  return {trades:known.length,excluded_unknown_risk:pool.length-known.length,all_taker:brief(TAKER),best_case_maker_targets:brief(MAKER)};
}
function report(backtest,live,score){
  return {scope:'B+ buys only, $'+TRADE_USD+' per setup; position and daily limits not applied',
    taker_rate:TAKER,maker_rate:MAKER,trade_usd:TRADE_USD,rates_checked:'2026-12-26',
    caveats:['Prices are Hyperliquid perp candles, not Coinbase spot; slippage is not included.','Paper research only. Past results do not predict future results.'],
    backtest:summary(backtest,score),live:summary(live,score)};
}
module.exports={TAKER,MAKER,TRADE_USD,eligible,costRate,reprice,summary,report};
