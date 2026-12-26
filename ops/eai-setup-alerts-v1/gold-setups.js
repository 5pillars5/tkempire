'use strict';
/* Empire setup rules on GOLD, for a fair head-to-head with gold signal channels.
 * Same walk-forward setup logic and trade rule as the crypto scorecard (scorecard.js / trades.js),
 * applied to Hyperliquid's xyz:GOLD perpetual on 1H, 4H and 1D. Paper research only.
 * Usage: node gold-setups.js --dry-run   (prints, writes nothing; used on pull requests)
 *        node gold-setups.js             (writes data/eai-setups-v1/gold/) */
const fs=require('node:fs'),path=require('node:path');
const SC=require('./scorecard.js');
const core=require('./core.js');
const {fetchCandles}=require('../../lib/eai-market-core.js');
const OUT=path.join(__dirname,'..','..','data','eai-setups-v1','gold');

async function build({now=Date.now(),fetcher=fetchCandles}={}){
  const sets={};
  for(const tf of Object.keys(core.TFS)){
    try{const c=await fetcher('GOLD',tf,SC.BACKTEST_CANDLES,now,2500000);if(c&&c.length>=60)sets[tf]=c;}catch{}
  }
  const trades=[],coverage=[];
  for(const tf of Object.keys(core.TFS)){
    const c=sets[tf];coverage.push({tf,candles:c?c.length:0});
    if(c)trades.push(...SC.backtestSeries('GOLD',tf,c,now,core.HTF[tf]?sets[core.HTF[tf]]:null));
  }
  if(!trades.length)throw Error('NO_GOLD_TRADES');
  trades.sort((a,b)=>a.opened_at<b.opened_at?-1:1);
  const plus=trades.filter(t=>t.grade==='plus');
  const brief=rows=>{if(rows.length<3)return {trades:rows.length,note:'too few trades'};
    const s=SC.runScorecard(rows).overall;
    return {trades:s.trades,expectancy_r:s.expectancy_per_trade,expectancy_95ci_r:s.expectancy_95ci_day_bootstrap||null,
      win_rate_ex_scratch:s.win_rate_ex_scratch,total_r:s.total_pnl};};
  const report={schema_version:1,source:'EAI_GOLD_SETUPS',generated_at:new Date(now).toISOString(),
    market:'xyz:GOLD perpetual on Hyperliquid (tracks XAU/USD spot; not a broker quote)',
    method:'same setup logic and trade rule as data/eai-setups-v1/scorecard (thirds at 1R/2R/3R, stop first on shared candle, 60-candle time exit, fee included); walk-forward backtest',
    coverage,overall:brief(trades),plus:brief(plus),
    disclosure:'PAPER_RESEARCH_BACKTEST_NOT_LIVE_NOT_ADVICE'};
  return {report,trades};
}
module.exports={build};

if(require.main===module)(async()=>{
  const {report,trades}=await build();
  console.log('GOLD_SETUPS '+JSON.stringify({coverage:report.coverage,overall:report.overall,plus:report.plus}));
  const since=Date.now()-16*86400000,recent=trades.filter(t=>Date.parse(t.opened_at)>=since);
  const avg=xs=>xs.length?Number((xs.reduce((a,t)=>a+t.realized_pnl,0)/xs.length).toFixed(3)):null;
  console.log('GOLD_LAST_16D '+JSON.stringify({all:[recent.length,avg(recent)],plus:[recent.filter(t=>t.grade==='plus').length,avg(recent.filter(t=>t.grade==='plus'))]}));
  if(process.argv.includes('--dry-run')){console.log('DRY_RUN=NO_WRITE');return;}
  fs.mkdirSync(OUT,{recursive:true});
  fs.writeFileSync(path.join(OUT,'LATEST.json'),JSON.stringify(report,null,1)+'\n');
  fs.writeFileSync(path.join(OUT,'trades.json'),JSON.stringify(trades)+'\n');
  console.log('GOLD_SETUPS=WRITTEN');
})().catch(e=>{console.error('GOLD_SETUPS=FAIL '+String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190));process.exitCode=1;});
