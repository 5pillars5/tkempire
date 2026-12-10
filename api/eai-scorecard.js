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
  return [d.backtest,d.live].every(g=>Object.values(g.display.scopes).every(m=>Number.isInteger(m.closed)&&m.closed>=0&&m.wins+m.losses+m.scratches===m.closed&&[m.wins,m.losses,m.scratches].every(n=>Number.isInteger(n)&&n>=0)&&[m.win_rate_pct,m.tp1_pct,m.tp2_pct,m.tp3_pct].every(n=>n===null||(Number.isFinite(n)&&n>=0&&n<=100))));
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
    return res.status(200).json({status:'ok',source:SOURCE,schema_version:1,generated_at:d.generated_at,stale,preview:sel.preview,method:d.method,backtest:project(d.backtest),live:project(d.live),coverage:d.backtest.series?.filter(x=>x.candles>=60).length??null});
  }catch{return send(res,502,{status:'scorecard_unavailable',source:SOURCE});}
}
module.exports=handler;module.exports.selection=selection;module.exports.valid=valid;
