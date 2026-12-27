'use strict';
const {send}=require('../lib/eai-market-core.js');
const ROOT='https://raw.githubusercontent.com/5pillars5/tkempire/';
const PATH='/data/eai-setups-v1/scorecard/';
const SOURCE='EAI_SETUP_SCORECARD';
function selection(env){
  // Preview reports are published to a data-only branch, never to main.
  const preview=env.VERCEL_ENV==='preview'&&env.VERCEL_GIT_COMMIT_REF==='eai-scorecard-preview-20261210';
  return {preview,url:ROOT+(preview?'eai-scorecard-preview-data-20261210'+PATH+'PREVIEW.json':'main'+PATH+'LATEST.json'),sha:env.VERCEL_GIT_COMMIT_SHA};
}
function valid(d,sel){
  if(!d||d.schema_version!==1||d.source!==SOURCE||!Number.isFinite(Date.parse(d.generated_at))||!d.backtest?.display?.scopes?.all||!d.live?.display?.scopes?.all)return false;
  if(sel.preview){if(d.publication!=='preview_only'||!sel.sha||d.preview_head!==sel.sha)return false;}
  else if(d.publication==='preview_only')return false;
  const count=n=>Number.isInteger(n)&&n>=0;
  const pct=n=>Number.isFinite(n)&&n>=0&&n<=100;
  const finiteOrNull=n=>n===null||Number.isFinite(n);
  function metric(m,live){
    if(!m||![m.closed,m.wins,m.losses,m.scratches].every(count)||m.wins+m.losses+m.scratches!==m.closed)return false;
    const decided=m.wins+m.losses,w=decided?Number((m.wins*100/decided).toFixed(1)):null;
    if(m.win_rate_pct!==w)return false;
    const h=[m.tp1_pct,m.tp2_pct,m.tp3_pct];
    if(m.closed?(!h.every(pct)||h[0]<h[1]||h[1]<h[2]):h.some(n=>n!==null))return false;
    if(![m.total_r,m.expectancy_r,m.profit_factor].every(finiteOrNull)||m.profit_factor<0)return false;
    if(m.closed?(!Number.isFinite(m.total_r)||!Number.isFinite(m.expectancy_r)||Math.abs(m.total_r/m.closed-m.expectancy_r)>.00015):(m.total_r!==null||m.expectancy_r!==null))return false;
    return !live||(count(m.observed)&&count(m.awaiting_scored_close)&&m.closed+m.awaiting_scored_close===m.observed);
  }
  return [d.backtest,d.live].every((g,i)=>{
    const scopes=g.display.scopes,all=scopes.all,live=i===1;
    if(!Object.values(scopes).every(m=>metric(m,live)))return false;
    if(g.overall&&g.overall.trades!==all.closed)return false;
    for(const prefix of ['asset:','tf:','grade:','chart:']){
      const group=Object.entries(scopes).filter(([k])=>k.startsWith(prefix)).map(([,v])=>v);
      for(const k of ['closed','wins','losses','scratches',...(live?['observed','awaiting_scored_close']:[])])
        if(group.reduce((a,m)=>a+m[k],0)!==all[k])return false;
    }
    return true;
  });
}
// Optional section: older reports don't have it, and a malformed one is dropped, never shown.
function coinbase(c){
  const n=Number.isFinite,part=p=>{
    if(!p||!Number.isInteger(p.trades)||p.trades<0)return null;
    const a=p.all_taker;if(a===null)return {trades:p.trades,all_taker:null};
    const ci=a?.avg_usd_95ci;
    if(!a||!n(a.avg_usd)||!n(a.total_usd)||!(ci===null||(Array.isArray(ci)&&ci.length===2&&ci.every(n))))return null;
    return {trades:p.trades,all_taker:{avg_usd:a.avg_usd,avg_usd_95ci:ci,total_usd:a.total_usd}};};
  if(!c||![c.taker_rate,c.trade_usd].every(v=>n(v)&&v>0))return null;
  const backtest=part(c.backtest),live=part(c.live);
  return backtest&&live?{taker_rate:c.taker_rate,trade_usd:c.trade_usd,backtest,live}:null;
}
async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE});}
  const sel=selection(process.env);
  try{
    const r=await fetch(sel.url,{redirect:'error',signal:AbortSignal.timeout(6000),cache:'no-store'});
    if(r.status===404)return send(res,503,{status:'scorecard_not_published',source:SOURCE});
    if(!r.ok)return send(res,502,{status:'scorecard_unavailable',source:SOURCE});
    const raw=await r.text();if(Buffer.byteLength(raw)>400000)throw Error('REPORT_TOO_LARGE');
    const d=JSON.parse(raw);if(!valid(d,sel))return send(res,503,{status:'scorecard_not_qualified',source:SOURCE});
    const stale=Date.now()-Date.parse(d.generated_at)>36*3600000;
    const project=x=>({overall:x.overall||null,display:x.display});
    res.setHeader('Cache-Control','public, s-maxage=300, stale-while-revalidate=300');
    res.setHeader('X-Content-Type-Options','nosniff');
    return res.status(200).json({status:'ok',source:SOURCE,schema_version:1,generated_at:d.generated_at,stale,preview:sel.preview,method:d.method,backtest:project(d.backtest),live:project(d.live),coinbase_spot:coinbase(d.coinbase_spot),coverage:d.backtest.series?.filter(x=>x.candles>=60).length??null});
  }catch{return send(res,502,{status:'scorecard_unavailable',source:SOURCE});}
}
module.exports=handler;module.exports.selection=selection;module.exports.valid=valid;module.exports.coinbase=coinbase;
