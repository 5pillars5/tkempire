'use strict';
/* Step 3: does a trend filter turn the setups into a real edge?
 * Honest design:
 *  - Every filter uses only data available when the setup confirmed (walk-forward).
 *  - Each pair/timeframe series is split by time: first 60% = in-sample (IS), last 40% = out-of-sample (OOS).
 *    A filter is chosen on IS only, then judged on OOS, which it never saw.
 *  - Setups before candle 200 are skipped for every variant (indicator warm-up), so all variants
 *    compare the same population.
 *  - "sells_only" is a control to expose market-direction bias; it is never a candidate.
 * Statistics from ops/scorecard-v1. Research only: changes nothing live. */
const S=require('../../assets/js/eai-setups.js');
const T=require('./trades.js');
const core=require('./core.js');
const WARMUP=200,SPLIT=0.6,MIN_IS=300;
const HTF={'1h':'4h','4h':'1d','1d':null};

function ema(c,n){const k=2/(n+1),o=new Array(c.length);let e=c[0].c;for(let i=0;i<c.length;i++){e=i?e+(c[i].c-e)*k:c[i].c;o[i]=e;}return o;}
function adx(c,n=14){
  const o=new Array(c.length).fill(null);let tr=0,pdm=0,mdm=0,dx=null;
  for(let i=1;i<c.length;i++){
    const up=c[i].h-c[i-1].h,dn=c[i-1].l-c[i].l,t=Math.max(c[i].h-c[i].l,Math.abs(c[i].h-c[i-1].c),Math.abs(c[i].l-c[i-1].c));
    const p=up>dn&&up>0?up:0,m=dn>up&&dn>0?dn:0;
    if(i<=n){tr+=t;pdm+=p;mdm+=m;}else{tr=tr-tr/n+t;pdm=pdm-pdm/n+p;mdm=mdm-mdm/n+m;}
    if(i>=n&&tr>0){const pdi=100*pdm/tr,mdi=100*mdm/tr,x=pdi+mdi?100*Math.abs(pdi-mdi)/(pdi+mdi):0;dx=dx===null?x:(dx*(n-1)+x)/n;o[i]=dx;}
  }
  return o;
}
// Higher-timeframe trend at time ms: last HTF candle CLOSED by ms, close vs its EMA50.
function htfTrend(htf,htfEma,step,ms){
  let lo=0,hi=htf.length-1,idx=-1;
  while(lo<=hi){const mid=(lo+hi)>>1;if(htf[mid].t+step<=ms){idx=mid;lo=mid+1;}else hi=mid-1;}
  if(idx<50)return 0;return htf[idx].c>htfEma[idx]?1:-1;
}
const VARIANTS={
  baseline:()=>true,
  ema200:(z,x)=>z.side==='BUY'?x.close>x.e200:x.close<x.e200,
  ema_stack:(z,x)=>z.side==='BUY'?x.e50>x.e200&&x.close>x.e50:x.e50<x.e200&&x.close<x.e50,
  ema200_adx20:(z,x)=>(z.side==='BUY'?x.close>x.e200:x.close<x.e200)&&x.adx>=20,
  higher_tf:(z,x)=>x.htf===0?false:z.side==='BUY'?x.htf>0:x.htf<0,
  higher_tf_and_ema200:(z,x)=>x.htf!==0&&(z.side==='BUY'?x.htf>0&&x.close>x.e200:x.htf<0&&x.close<x.e200),
  sells_only:(z)=>z.side==='SELL'
};
const CONTROLS=new Set(['sells_only']);

// All scored trades for one series, tagged with context and IS/OOS.
function seriesRows(pair,tf,candles,sets,now){
  const step=core.TFS[tf],closed=candles.filter(k=>k.t+step<=now);
  if(closed.length<WARMUP+60)return [];
  const e50=ema(closed,50),e200=ema(closed,200),ax=adx(closed);
  const h=HTF[tf],hc=h&&sets[pair]?.[h]?sets[pair][h].filter(k=>k.t+core.TFS[h]<=now):null,hEma=hc?ema(hc,50):null;
  const cut=Math.floor(closed.length*SPLIT),rows=[];
  const setups=S.computeSetups(closed.concat([{...closed.at(-1),t:closed.at(-1).t+step}])).map(z=>S.withTargets(z,closed));
  for(const z of setups){
    if(z.i<WARMUP)continue;
    const tr=T.toTrade(pair,tf,z,T.simulate(z,closed),closed,'BACKTEST_WALK_FORWARD');
    if(!tr)continue;
    const x={close:closed[z.i].c,e50:e50[z.i],e200:e200[z.i],adx:ax[z.i]??0,
      htf:h?(hc?htfTrend(hc,hEma,core.TFS[h],closed[z.i].t+step):0):(closed[z.i].c>e200[z.i]?1:-1)};
    rows.push({trade:tr,z,x,oos:z.i>=cut,regime:x.close>x.e200?'uptrend':'downtrend'});
  }
  return rows;
}
function run(sets,now,score){
  const rows=[];
  for(const pair of Object.keys(sets))for(const tf of Object.keys(core.TFS))if(sets[pair][tf])rows.push(...seriesRows(pair,tf,sets[pair][tf],sets,now));
  const brief=g=>{const s=score(g.map(r=>r.trade));const o=s.overall||{};return {n:g.length,expectancy_r:o.expectancy_per_trade??null,ci95_r:o.expectancy_95ci_day_bootstrap||null,days:o.independent_days||null};};
  const variants={};
  for(const [name,f] of Object.entries(VARIANTS)){
    const kept=rows.filter(r=>f(r.z,r.x));
    variants[name]={control:CONTROLS.has(name),kept_pct:rows.length?Number((100*kept.length/rows.length).toFixed(1)):0,
      in_sample:brief(kept.filter(r=>!r.oos)),out_of_sample:brief(kept.filter(r=>r.oos)),
      oos_by_timeframe:Object.fromEntries(Object.keys(core.TFS).map(tf=>[tf,brief(kept.filter(r=>r.oos&&r.trade.timeframe===tf))]))};
  }
  const candidates=Object.entries(variants).filter(([n,v])=>!v.control&&v.in_sample.n>=MIN_IS&&v.in_sample.expectancy_r!==null);
  candidates.sort((a,b)=>b[1].in_sample.expectancy_r-a[1].in_sample.expectancy_r);
  const chosen=candidates.length?candidates[0][0]:'baseline';
  const oos=variants[chosen].out_of_sample;
  const regime={};
  for(const side of ['BUY','SELL'])for(const rg of ['uptrend','downtrend'])regime[side+' in '+rg]=brief(rows.filter(r=>r.z.side===side&&r.regime===rg));
  return {design:{split:'first 60% of each series in-sample, last 40% out-of-sample',warmup_candles:WARMUP,selection:'highest in-sample expectancy with at least '+MIN_IS+' in-sample trades',controls:[...CONTROLS]},
    trades_considered:rows.length,variants,chosen,
    chosen_out_of_sample:oos,
    edge_confirmed_out_of_sample:!!(oos.ci95_r&&oos.ci95_r[0]>0),
    baseline_by_side_and_regime:regime};
}
module.exports={run,ema,adx,htfTrend,seriesRows,VARIANTS,WARMUP,SPLIT};
