'use strict';
/* Step 2: honest scorecard for EAI chart setups.
 * Backtest: the same walk-forward setup logic over the last BACKTEST_CANDLES closed candles per
 * pair/timeframe, scored with the fixed trade rule in trades.js. Live: trades rebuilt from the
 * permanent history files, counting only setups the scanner observed in real time.
 * Headline statistics come from ops/scorecard-v1 (python), as the house rules require.
 * Usage: node scorecard.js --dry-run   (prints, writes nothing; used on pull requests)
 *        node scorecard.js             (main only: publishes data/eai-setups-v1/scorecard/) */
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {spawnSync}=require('node:child_process');
const S=require('../../assets/js/eai-setups.js');
const T=require('./trades.js');
const core=require('./core.js');
const R=require('./research.js');
const P=require('./scorecard-display.js');
const {EAI_UNIVERSE,fetchCandles}=require('../../lib/eai-market-core.js');
const BACKTEST_CANDLES=1500;
// Prospective test of the trend gate (regime-study.js, chosen 2026-12-18): only setups first seen
// live after this moment count, so the result is on data nobody had seen when the rule was fixed.
const GATE_TEST_FROM=Date.parse('2026-12-18T16:00:00Z');
const SCORECARD=path.join(__dirname,'..','scorecard-v1','scorecard.py');

function backtestSeries(pair,tf,candles,now,htfCandles){
  const step=core.TFS[tf],closed=candles.filter(k=>k.t+step<=now);
  if(closed.length<60)return [];
  const out=[],g=core.grader(tf,closed,htfCandles);
  for(const z of S.computeSetups(closed.concat([{...closed.at(-1),t:closed.at(-1).t+step}])).map(z=>S.withTargets(z,closed))){
    const tr=T.toTrade(pair,tf,z,T.simulate(z,closed),closed,'BACKTEST_WALK_FORWARD');
    if(tr)out.push({...tr,grade:g(z)});
  }
  return out;
}
// Live trades from archived events: setup observed in real time + its closing event.
function liveTrades(historyDays){
  const ev=new Map();
  for(const d of historyDays)for(const e of d.events||[]){const base=e.id.split('|').slice(0,3).join('|');if(!ev.has(base))ev.set(base,[]);ev.get(base).push(e);}
  const out=[];
  for(const list of ev.values()){
    const setup=list.find(e=>e.type==='setup');if(!setup)continue;
    const step=core.TFS[setup.tf];if(!(setup.lag_ms<=step+30*60000))continue;   // observed live, not reconstructed
    const end=list.find(e=>e.type==='stop'||e.type==='expire'||(e.type==='tp'&&e.n===3));
    if(!end||typeof end.pnl_r!=='number')continue;
    out.push({asset:setup.pair,side:setup.side,timeframe:setup.tf,grade:setup.grade||'standard',gated:setup.gated===true,
      observed_ms:Date.parse(setup.observed_at)||null,kind:setup.kind,touches:setup.touches,
      opened_at:new Date(setup.at).toISOString(),closed_at:new Date(end.at).toISOString(),
      realized_pnl:end.pnl_r,pnl_unit:'R',result:end.result,source:'LIVE_OBSERVED'});
  }
  return out;
}
function runScorecard(rows){
  if(rows.length<3)return {trades:rows.length,note:'too few closed trades to score'};
  const f=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'eai-sc-')),'trades.json');
  fs.writeFileSync(f,JSON.stringify(rows));
  const r=spawnSync('python3',[SCORECARD,f,'--json'],{encoding:'utf8',timeout:120000});
  if(r.status!==0)throw Error('SCORECARD_FAILED '+String(r.stderr).slice(0,200));
  return JSON.parse(r.stdout);
}
function hitRates(rows){
  const n=rows.length||1,c=k=>rows.filter(k).length;
  const pct=v=>Number((100*v/n).toFixed(1));
  return {trades:rows.length,
    reached_tp1_pct:pct(c(r=>/TP[123]|AFTER_TP/.test(r.result))),
    reached_tp2_pct:pct(c(r=>/TP[23]/.test(r.result))),
    reached_tp3_pct:pct(c(r=>r.result==='TP3')),
    stopped_before_tp1_pct:pct(c(r=>r.result==='STOPPED')),
    time_exit_pct:pct(c(r=>r.result.startsWith('TIME_EXIT')))};
}
// Gated sells first seen live after GATE_TEST_FROM. Headline: 4H. Counts shown even before stats are possible.
function gateTest(live){
  const rows=live.filter(t=>t.gated&&t.side==='SELL'&&t.observed_ms!==null&&t.observed_ms>=GATE_TEST_FROM);
  const part=g=>g.length>=3?{...runScorecardBrief(g),...hitRates(g)}:{trades:g.length,note:'too few closed trades to score'};
  return {rule:'SELL setup while the coin is in a downtrend on its own timeframe (close < EMA200, EMA50 < EMA200)',
    started_at:new Date(GATE_TEST_FROM).toISOString(),research_expectation:'4H out-of-sample +0.44R (95% CI +0.09 to +0.79); all timeframes +0.23R',
    headline_4h:part(rows.filter(t=>t.timeframe==='4h')),all_timeframes:part(rows),
    by_timeframe:Object.fromEntries(Object.keys(core.TFS).map(tf=>[tf,part(rows.filter(t=>t.timeframe===tf))]))};
}
function runScorecardBrief(rows){const s=runScorecard(rows);const o=s.overall||{};
  return {trades:o.trades??rows.length,expectancy_r:o.expectancy_per_trade??null,expectancy_95ci_r:o.expectancy_95ci_day_bootstrap||null,
    independent_days:o.independent_days||null,win_rate_ex_scratch:o.win_rate_ex_scratch??null,total_r:o.total_pnl??null};}
function group(rows,key){const g={};for(const r of rows)(g[r[key]]||(g[r[key]]=[])).push(r);return g;}
function summarise(rows){
  const sc=runScorecard(rows);
  const brief=s=>s&&s.overall?{trades:s.overall.trades,expectancy_r:s.overall.expectancy_per_trade,
    expectancy_95ci_r:s.overall.expectancy_95ci_day_bootstrap||null,independent_days:s.overall.independent_days||null,
    win_rate_ex_scratch:s.overall.win_rate_ex_scratch,profit_factor:s.overall.profit_factor,total_r:s.overall.total_pnl,
    max_drawdown_r:s.overall.max_drawdown_cumulative_units,verdict:s.verdict||[]}:s;
  const by=(k)=>Object.fromEntries(Object.entries(group(rows,k)).map(([v,g])=>[v,{...brief(runScorecard(g)),...hitRates(g)}]));
  return {overall:{...brief(sc),...hitRates(rows)},by_grade:by('grade'),by_timeframe:by('timeframe'),by_kind:by('kind'),
    by_asset:sc.by_asset||[],period:sc.period||null};
}
async function gatherAll(now,fetcher){
  const sets={};
  for(const pair of EAI_UNIVERSE){sets[pair]={};for(const tf of Object.keys(core.TFS)){
    try{const c=await fetcher(pair,tf,BACKTEST_CANDLES,now,2500000);if(c&&c.length>=60)sets[pair][tf]=c;}catch{}
    if(fetcher===fetchCandles)await new Promise(r=>setTimeout(r,300));}}
  return sets;
}
async function build({now=Date.now(),fetcher=fetchCandles,historyDays=[]}={}){
  const sets=await gatherAll(now,fetcher);
  const bt=[],coverage=[];
  for(const pair of EAI_UNIVERSE)for(const tf of Object.keys(core.TFS)){
    const c=sets[pair][tf];coverage.push({pair,tf,candles:c?c.length:0});
    if(c)bt.push(...backtestSeries(pair,tf,c,now,core.HTF[tf]?sets[pair][core.HTF[tf]]:null));
  }
  if(!bt.length)throw Error('NO_BACKTEST_TRADES');
  const live=liveTrades(historyDays);
  const research=R.run(sets,now,runScorecard);
  return {report:{schema_version:1,source:'EAI_SETUP_SCORECARD',generated_at:new Date(now).toISOString(),
    method:{setups:'assets/js/eai-setups.js walk-forward; confirmed levels (2+ touches); next closed candle confirms',
      trade_rule:'entry at confirming close; stop half an ATR beyond the level (0.5-2 ATR risk); scale out thirds at 1R/2R/3R; stop closes the rest (stop counts first on a shared candle); time exit after '+T.MAX_HOLD+' candles; '+(T.FEE_RATE*100)+'% round-trip fee',
      unit:'R (multiples of initial risk), net of fees',backtest_candles_per_series:BACKTEST_CANDLES,
      statistics:'ops/scorecard-v1 (expectancy with day-clustered bootstrap 95% CI)',
      caveats:['Backtest uses Hyperliquid perp candles; it ignores funding, slippage beyond the fee and order-book depth.',
        'Paper research only. Past results do not predict future results. Not advice.']},
    backtest:{series:coverage,...summarise(bt),display:P.display(bt)},
    research,
    gate_test:gateTest(live),
    live:{...(live.length?{note:'setups observed by the scanner in real time',...summarise(live)}:{trades:0,note:'live history started 2026-12-09; no closed live trades yet'}),display:P.display(live,P.archiveSummary(historyDays))}},
    trades:bt};
}
module.exports={backtestSeries,liveTrades,hitRates,runScorecard,build,gateTest,BACKTEST_CANDLES,GATE_TEST_FROM};

if(require.main===module)(async()=>{
  const dry=process.argv.includes('--dry-run');
  let historyDays=[],gh=null;
  if(!dry){gh=require('./scan.js')._gh;historyDays=await gh.readHistory(process.env);}
  else if(process.argv.includes('--preview-report')){
    const dir=path.join(__dirname,'../../data/eai-setups-v1/history');
    if(fs.existsSync(dir))historyDays=fs.readdirSync(dir).filter(n=>/^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().map(n=>JSON.parse(fs.readFileSync(path.join(dir,n),'utf8')));
  }
  const {report,trades}=await build({historyDays});
  const o=report.backtest.overall;
  {const g=report.gate_test;console.log('EAI_GATE_TEST since '+g.started_at+' '+JSON.stringify({h4:g.headline_4h,all:g.all_timeframes}));}
  console.log('EAI_SCORECARD backtest '+JSON.stringify({trades:o.trades,expectancy_r:o.expectancy_r,ci:o.expectancy_95ci_r,days:o.independent_days,tp1:o.reached_tp1_pct,tp3:o.reached_tp3_pct,stop_first:o.stopped_before_tp1_pct}));
  for(const [k,v] of Object.entries(report.backtest.by_timeframe))console.log('  '+k+' '+JSON.stringify({n:v.trades,exp_r:v.expectancy_r,ci:v.expectancy_95ci_r,tp1:v.reached_tp1_pct,stop_first:v.stopped_before_tp1_pct}));
  for(const [k,v] of Object.entries(report.backtest.by_grade))console.log('  GRADE '+k+' '+JSON.stringify({n:v.trades,exp_r:v.expectancy_r,ci:v.expectancy_95ci_r}));
  for(const [k,v] of Object.entries(report.backtest.by_kind))console.log('  '+k+' '+JSON.stringify({n:v.trades,exp_r:v.expectancy_r,ci:v.expectancy_95ci_r}));
  for(const line of o.verdict||[])console.log('  VERDICT '+line);
  const rs=report.research;console.log('RESEARCH trend filters ('+rs.design.split+')');
  for(const [k,v] of Object.entries(rs.variants))console.log('  '+(v.control?'[control] ':'')+k+' kept '+v.kept_pct+'% IS '+JSON.stringify([v.in_sample.n,v.in_sample.expectancy_r,v.in_sample.ci95_r])+' OOS '+JSON.stringify([v.out_of_sample.n,v.out_of_sample.expectancy_r,v.out_of_sample.ci95_r]));
  console.log('  CHOSEN '+rs.chosen+' OOS '+JSON.stringify(rs.chosen_out_of_sample)+' EDGE_CONFIRMED='+rs.edge_confirmed_out_of_sample);
  for(const [k,v] of Object.entries(rs.baseline_by_side_and_regime))console.log('  REGIME '+k+' '+JSON.stringify([v.n,v.expectancy_r,v.ci95_r]));
  if(dry){
    if(process.argv.includes('--preview-report')){
      const preview={schema_version:report.schema_version,source:report.source,generated_at:report.generated_at,publication:'preview_only',preview_head:process.env.EAI_PREVIEW_HEAD||null,preview_checkout:process.env.GITHUB_SHA||null,method:report.method,backtest:{series:report.backtest.series,overall:report.backtest.overall,display:report.backtest.display},live:{overall:report.live.overall||null,display:report.live.display}};
      console.log('EAI_PREVIEW_REPORT='+JSON.stringify(preview));
    }
    console.log('DRY_RUN=NO_WRITE');return;
  }
  await gh.publish(process.env,report,zlib.gzipSync(Buffer.from(JSON.stringify(trades)),{level:9,mtime:0}));
  console.log('EAI_SCORECARD=PUBLISHED');
})().catch(e=>{console.error('EAI_SCORECARD=FAIL '+String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190));process.exitCode=1;});
