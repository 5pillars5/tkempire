'use strict';
/* Step 4: do B+ sell setups have an edge of their own, or do they only pay when crypto falls?
 * Pre-registered before looking at results (2026-12-18):
 *  - Population: SELL setups (all grades and B+), same setup logic and trade rule as the scorecard.
 *  - Gates, each using only data available when the setup confirmed:
 *      none        every sell
 *      pair_down   the pair's close < EMA200 and EMA50 < EMA200 on the setup's timeframe
 *      btc_down    BTC's last closed daily candle < BTC daily EMA50 (whole market falling)
 *      both        pair_down and btc_down
 *  - Split by time per series: first 60% in-sample (IS), last 40% out-of-sample (OOS).
 *    The gate is chosen on IS only (highest expectancy, at least 200 IS trades), then judged on OOS.
 *  - Benchmark ("gate only"): a plain short opened every 6th candle while the same gate is on,
 *    stop about 1 ATR away, same 1R/2R/3R exits and fees. If setups do no better than this, the setups add
 *    nothing beyond "short when it's falling".
 * Statistics from ops/scorecard-v1 (day-clustered 95% CI). Research only: changes nothing live.
 * Usage: node regime-study.js   (fetches public candles, prints REGIME_STUDY lines) */
const S=require('../../assets/js/eai-setups.js');
const T=require('./trades.js');
const core=require('./core.js');
const SC=require('./scorecard.js');
const {EAI_UNIVERSE,fetchCandles}=require('../../lib/eai-market-core.js');
const WARMUP=200,SPLIT=0.6,MIN_IS=200,BENCH_EVERY=6;
const GATES=['none','pair_down','btc_down','both'];

function btcDownAt(btcDaily,btcEma,t){
  // last daily candle fully closed at time t
  let k=-1;for(let j=0;j<btcDaily.length;j++){if(btcDaily[j].t+core.TFS['1d']<=t)k=j;else break;}
  if(k<50)return null;
  return btcDaily[k].c<btcEma[k];
}
function seriesRows(pair,tf,candles,htf,btc,now){
  const step=core.TFS[tf],closed=candles.filter(k=>k.t+step<=now);
  if(closed.length<WARMUP+60)return {setups:[],bench:[]};
  const e50=S.ema(closed,50),e200=S.ema(closed,200),cut=Math.floor(closed.length*SPLIT);
  const g=core.grader(tf,closed,htf);
  const gateAt=i=>{const t=closed[i].t+step,pd=closed[i].c<e200[i]&&e50[i]<e200[i],bd=btcDownAt(btc.c,btc.ema,t);
    if(bd===null)return null;return {none:true,pair_down:pd,btc_down:bd,both:pd&&bd};};
  const setups=[],bench=[];
  for(const z0 of S.computeSetups(closed.concat([{...closed.at(-1),t:closed.at(-1).t+step}]))){
    if(z0.side!=='SELL'||z0.i<WARMUP)continue;
    const z=S.withTargets(z0,closed);const tr=T.toTrade(pair,tf,z,T.simulate(z,closed),closed,'BACKTEST_WALK_FORWARD');
    const gate=gateAt(z.i);if(!tr||!gate)continue;
    setups.push({trade:{...tr,grade:g(z)},gate,oos:z.i>=cut});
  }
  for(let i=WARMUP;i<closed.length-1;i+=BENCH_EVERY){
    const gate=gateAt(i);if(!gate)continue;
    const atr=closed[i].c>0?Math.abs(closed[i].h-closed[i].l):0;
    const z=S.withTargets({side:'SELL',i,price:closed[i].c,level:closed[i].c+0.5*(atr||1),t:closed[i].t,kind:'benchmark'},closed);
    if(!(z.risk>0))continue;
    const tr=T.toTrade(pair,tf,z,T.simulate(z,closed),closed,'BENCHMARK_GATE_ONLY');
    if(tr)bench.push({trade:tr,gate,oos:i>=cut});
  }
  return {setups,bench};
}
function brief(rows){
  if(rows.length<3)return {n:rows.length};
  const o=SC.runScorecard(rows.map(r=>r.trade)).overall||{};
  return {n:rows.length,exp_r:o.expectancy_per_trade??null,ci95:o.expectancy_95ci_day_bootstrap||null,days:o.independent_days||null};
}
function study(sets,now){
  const btcD=sets.BTC&&sets.BTC['1d'];if(!btcD)throw Error('NO_BTC_DAILY');
  const btcC=btcD.filter(k=>k.t+core.TFS['1d']<=now),btc={c:btcC,ema:S.ema(btcC,50)};
  const all={setups:[],bench:[]};
  for(const pair of Object.keys(sets))for(const tf of Object.keys(core.TFS)){
    const c=sets[pair][tf];if(!c)continue;
    const r=seriesRows(pair,tf,c,core.HTF[tf]?sets[pair][core.HTF[tf]]:null,btc,now);
    all.setups.push(...r.setups);all.bench.push(...r.bench);
  }
  const out={};
  for(const pop of ['all','plus']){
    const P=all.setups.filter(r=>pop==='all'||r.trade.grade==='plus');
    const gates={};
    for(const gname of GATES){
      const k=P.filter(r=>r.gate[gname]),b=all.bench.filter(r=>r.gate[gname]);
      gates[gname]={is:brief(k.filter(r=>!r.oos)),oos:brief(k.filter(r=>r.oos)),
        bench_is:brief(b.filter(r=>!r.oos)),bench_oos:brief(b.filter(r=>r.oos)),
        oos_by_tf:Object.fromEntries(Object.keys(core.TFS).map(tf=>[tf,brief(k.filter(r=>r.oos&&r.trade.timeframe===tf))]))};
    }
    const cands=GATES.filter(g=>gates[g].is.n>=MIN_IS&&gates[g].is.exp_r!=null).sort((a,b)=>gates[b].is.exp_r-gates[a].is.exp_r);
    const chosen=cands[0]||'none',c=gates[chosen];
    out[pop]={gates,chosen,
      edge_confirmed_oos:!!(c.oos.ci95&&c.oos.ci95[0]>0),
      beats_gate_only_oos:c.oos.exp_r!=null&&c.bench_oos.exp_r!=null&&c.oos.exp_r>c.bench_oos.exp_r};
  }
  return out;
}
async function gather(now,fetcher){
  const sets={};
  for(const pair of EAI_UNIVERSE){sets[pair]={};for(const tf of Object.keys(core.TFS)){
    try{const c=await fetcher(pair,tf,SC.BACKTEST_CANDLES,now,2500000);if(c&&c.length>=60)sets[pair][tf]=c;}catch{}
    if(fetcher===fetchCandles)await new Promise(r=>setTimeout(r,300));}}
  return sets;
}
module.exports={study,gather,seriesRows,btcDownAt,GATES};

if(require.main===module)(async()=>{
  const now=Date.now(),res=study(await gather(now,fetchCandles),now);
  for(const [pop,r] of Object.entries(res)){
    for(const [g,v] of Object.entries(r.gates))console.log('REGIME_STUDY '+pop+' '+g.padEnd(9)+' '+JSON.stringify(v));
    console.log('REGIME_STUDY '+pop+' CHOSEN='+r.chosen+' EDGE_CONFIRMED_OOS='+r.edge_confirmed_oos+' BEATS_GATE_ONLY_OOS='+r.beats_gate_only_oos);
  }
})().catch(e=>{console.error('REGIME_STUDY=FAIL '+String(e.message||e).slice(0,200));process.exitCode=1;});
