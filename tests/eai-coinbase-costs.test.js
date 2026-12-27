'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const C=require('../ops/eai-setup-alerts-v1/coinbase-costs.js'),T=require('../ops/eai-setup-alerts-v1/trades.js');
const SC=require('../ops/eai-setup-alerts-v1/scorecard.js'),api=require('../api/eai-scorecard.js');
const near=(a,b)=>assert.ok(Math.abs(a-b)<.001,a+' vs '+b);
// 2% risk trade; realized_pnl is net of the modeled perp fee, as trades.js writes it
const row=(grossR,result,o={})=>({asset:'BTC',side:'BUY',grade:'plus',timeframe:'1h',risk_pct:.02,realized_pnl:grossR-T.FEE_RATE/.02,pnl_unit:'R',result,opened_at:'2026-12-10T00:00:00Z',closed_at:'2026-12-10T05:00:00Z',...o});
test('re-pricing swaps the perp fee for Coinbase fees',()=>{
  near(C.reprice(row(2,'TP3')).realized_pnl,50*(.04-.015));
  near(C.reprice(row(-1,'STOPPED')).realized_pnl,50*(-.02-.015));
  near(C.reprice(row(2,'TP3'),C.MAKER).realized_pnl,50*(.04-.011));
  near(C.costRate('STOPPED_AFTER_TP1',C.MAKER),.0075+(.0035+.015)/3);
  near(C.costRate('TIME_EXIT_AFTER_TP2',C.MAKER),.0075+(.007+.0075)/3);
  near(C.costRate('TIME_EXIT',C.MAKER),.015);
});
test('only B+ buys count, and unknown risk is reported rather than guessed',()=>{
  const rows=[row(2,'TP3'),row(-1,'STOPPED'),row(-1,'STOPPED'),row(2,'TP3',{side:'SELL'}),row(2,'TP3',{grade:'standard'}),row(2,'TP3',{risk_pct:null})];
  const s=C.summary(rows,SC.runScorecard);
  assert.equal(s.trades,3);assert.equal(s.excluded_unknown_risk,1);
  near(s.all_taker.avg_usd,(1.25-1.75-1.75)/3);assert.ok(s.best_case_maker_targets.avg_usd>s.all_taker.avg_usd);
  assert.equal(C.summary([],SC.runScorecard).all_taker,null);
});
test('live trades take their risk from the archived entry and stop',()=>{
  const live=SC.liveTrades([{events:[{id:'BTC|1h|1|setup',type:'setup',grade:'plus',pair:'BTC',tf:'1h',side:'BUY',kind:'breakout',touches:2,at:1e12,lag_ms:1,entry:100,stop:98},{id:'BTC|1h|1|stop',type:'stop',at:1e12+36e5,pnl_r:-1.045,result:'STOPPED'}]}]);
  assert.equal(live[0].risk_pct,.02);near(C.reprice(live[0]).realized_pnl,-1.75);
});
test('API passes a good section through and drops missing or malformed ones',()=>{
  const c=C.report([row(2,'TP3'),row(-1,'STOPPED'),row(-1,'STOPPED')],[],SC.runScorecard);
  assert.equal(api.coinbase(c).backtest.trades,3);assert.equal(api.coinbase(c).live.all_taker,null);
  assert.equal(api.coinbase(undefined),null);
  const bad=JSON.parse(JSON.stringify(c));bad.backtest.all_taker.avg_usd='x';assert.equal(api.coinbase(bad),null);
});
