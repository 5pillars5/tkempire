'use strict';
// Presentation-only statistics from the canonical closed trade rows; does not alter strategy.
const TFS={'1h':3600000,'4h':14400000,'1d':86400000};
const round=(x,n=3)=>Number(x.toFixed(n));
const pct=(n,d)=>d?round(n*100/d,1):null;
const keys=x=>['all','asset:'+x.asset,'tf:'+x.timeframe,'grade:'+(x.grade||'standard'),'chart:'+x.asset+'|'+x.timeframe];
function metrics(rows,observed=null){
  const p=rows.map(r=>r.realized_pnl);
  if(p.some(x=>!Number.isFinite(x)))throw Error('NONFINITE_SCORECARD_ROW');
  const wins=p.filter(x=>x>0).length,losses=p.filter(x=>x<0).length,scratches=p.length-wins-losses;
  const grossWin=p.filter(x=>x>0).reduce((s,x)=>s+x,0),grossLoss=-p.filter(x=>x<0).reduce((s,x)=>s+x,0),n=p.length;
  const hits=k=>rows.filter(r=>r.result==='TP3'||new RegExp('AFTER_TP['+k+'-3]$').test(r.result)).length;
  return {closed:n,wins,losses,scratches,win_rate_pct:pct(wins,wins+losses),tp1_pct:pct(hits(1),n),tp2_pct:pct(hits(2),n),tp3_pct:pct(hits(3),n),
    total_r:n?round(grossWin-grossLoss,4):null,expectancy_r:n?round((grossWin-grossLoss)/n,4):null,
    profit_factor:grossLoss?round(grossWin/grossLoss):null,
    ...(observed===null?{}:{observed,awaiting_scored_close:observed-n})};
}
function archiveSummary(days){
  const groups=new Map();let through=null;
  for(const d of days){
    if(Number.isFinite(Date.parse(d.updated_at))&&(!through||Date.parse(d.updated_at)>Date.parse(through)))through=d.updated_at;
    for(const e of d.events||[]){const key=e.id.split('|').slice(0,3).join('|');if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e);}
  }
  const setups=[];let unmatched_terminal=0,reconstructed=0;
  for(const es of groups.values()){
    const s=es.find(e=>e.type==='setup'),terminal=es.some(e=>e.type==='stop'||e.type==='expire'||(e.type==='tp'&&e.n===3));
    if(!s){if(terminal)unmatched_terminal++;continue;}
    if(!(s.lag_ms<=TFS[s.tf]+1800000)){reconstructed++;continue;}
    setups.push({asset:s.pair,timeframe:s.tf,grade:s.grade||'standard'});
  }
  return {setups,archive_through:through,unmatched_terminal,reconstructed};
}
function display(rows,archive=null){
  const g=new Map([['all',[]]]),obs=new Map([['all',0]]);
  for(const r of rows)for(const k of keys(r)){if(!g.has(k))g.set(k,[]);g.get(k).push(r);}
  if(archive)for(const r of archive.setups)for(const k of keys(r))obs.set(k,(obs.get(k)||0)+1);
  const scopes={};
  for(const k of new Set([...g.keys(),...obs.keys()])){
    scopes[k]=metrics(g.get(k)||[],archive?(obs.get(k)||0):null);
    if(archive&&scopes[k].awaiting_scored_close<0)throw Error('ARCHIVE_COUNT_MISMATCH');
  }
  return {scopes,...(archive?{archive_through:archive.archive_through,unmatched_terminal:archive.unmatched_terminal,reconstructed:archive.reconstructed}:{})};
}
module.exports={metrics,archiveSummary,display};
