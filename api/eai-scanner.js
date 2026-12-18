'use strict';
// Public, read-only EAI setup scanner board (written by the scheduled scanner workflow).
const {EAI_UNIVERSE,send,fetchCandles}=require('../lib/eai-market-core.js');
const core=require('../ops/eai-setup-alerts-v1/core.js');
const ORIGIN='https://raw.githubusercontent.com/5pillars5/tkempire/main/data/eai-setups-v1/LATEST.json';
const SOURCE='EAI_SETUP_SCANNER';
const TFS=['1h','4h','1d'];
const fin=v=>typeof v==='number'&&Number.isFinite(v);
function clean(e){
  if(!e||!EAI_UNIVERSE.includes(e.pair)||!TFS.includes(e.tf)||!fin(e.last_close))return null;
  let setup=null;const s=e.setup;
  if(s&&(s.side==='BUY'||s.side==='SELL')&&fin(s.entry)&&fin(s.stop)&&fin(s.level)&&Array.isArray(s.targets)&&s.targets.length===3&&s.targets.every(fin)){
    setup={side:s.side,grade:s.grade==='plus'?'plus':'standard',gated:s.gated===true,kind:['support bounce','breakout','resistance rejection','breakdown'].includes(s.kind)?s.kind:'setup',
      level:s.level,touches:Number.isInteger(s.touches)?s.touches:null,entry:s.entry,stop:s.stop,targets:s.targets,
      confirmed_at:typeof s.confirmed_at==='string'&&!Number.isNaN(Date.parse(s.confirmed_at))?s.confirmed_at:null,
      status:typeof s.status==='string'?s.status.slice(0,40):'open',tp_hits:Number.isInteger(s.tp_hits)?s.tp_hits:0};
  }
  return {pair:e.pair,tf:e.tf,last_close:e.last_close,setup};
}
// Live board: computed on request from public Hyperliquid candles (45 series, 9 at a time), so the
// board never depends on a scheduler. Cached ~60 s in memory and at the CDN. Falls back to the last
// board the scheduled scanner saved if the live computation fails.
let memo=null;
async function liveBoard(now,fetcher=fetchCandles){
  if(memo&&now-memo.at<55000)return memo.body;
  const jobs=[];for(const pair of EAI_UNIVERSE)for(const tf of Object.keys(core.TFS))jobs.push([pair,tf]);
  const sets={};let next=0;
  async function worker(){while(next<jobs.length){const [pair,tf]=jobs[next++];try{const c=await fetcher(pair,tf,300,now);if(c&&c.length>=30)(sets[pair]||(sets[pair]={}))[tf]=c;}catch{}}}
  await Promise.all(Array.from({length:9},worker));
  const r=core.scan(sets,now);
  const ok=r.coverage.filter(c=>c.status==='ok').length;
  if(ok<30)return null;   // too little data: prefer the saved board
  const body={status:'ok',source:SOURCE,scanned_at:new Date(now).toISOString(),stale:false,live:true,series_ok:ok,series_total:r.coverage.length,
    board:r.board.map(clean).filter(Boolean),disclosure:'CHART_STUDY_FROM_CLOSED_CANDLES_NOT_A_GENESIS_SIGNAL_NOT_ADVICE'};
  memo={at:now,body};return body;
}
module.exports=async function eaiScanner(req,res){
  if(req.method==='GET'){
    try{const live=await liveBoard(Date.now(),module.exports._fetcher);
      if(live){res.setHeader('Cache-Control','public, s-maxage=60, stale-while-revalidate=240');res.setHeader('X-Content-Type-Options','nosniff');return res.status(200).json({schema_version:1,...live});}
    }catch{}
  }
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE,board:[]});}
  try{
    const r=await fetch(ORIGIN,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500)});
    if(r.status===404)return send(res,503,{status:'scanner_not_started',source:SOURCE,board:[]});
    if(!r.ok)return send(res,502,{status:'scanner_unavailable',source:SOURCE,board:[]});
    const raw=await r.text();
    if(Buffer.byteLength(raw)>400000)return send(res,502,{status:'scanner_unavailable',source:SOURCE,board:[]});
    const d=JSON.parse(raw);
    if(d?.schema_version!==1||d.source!==SOURCE||!Array.isArray(d.board)||Number.isNaN(Date.parse(d.scanned_at)))
      return send(res,502,{status:'scanner_unavailable',source:SOURCE,board:[]});
    const board=d.board.map(clean).filter(Boolean);
    const age=Date.now()-Date.parse(d.scanned_at);
    return send(res,200,{status:'ok',source:SOURCE,scanned_at:d.scanned_at,stale:age>75*60000,board,
      disclosure:'CHART_STUDY_FROM_CLOSED_CANDLES_NOT_A_GENESIS_SIGNAL_NOT_ADVICE'});
  }catch{return send(res,502,{status:'scanner_unavailable',source:SOURCE,board:[]});}
};
module.exports._fetcher=undefined;
module.exports._reset=()=>{memo=null;};
