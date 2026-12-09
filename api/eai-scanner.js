'use strict';
// Public, read-only EAI setup scanner board (written by the scheduled scanner workflow).
const {EAI_UNIVERSE,send}=require('../lib/eai-market-core.js');
const ORIGIN='https://raw.githubusercontent.com/5pillars5/tkempire/main/data/eai-setups-v1/LATEST.json';
const SOURCE='EAI_SETUP_SCANNER';
const TFS=['1h','4h','1d'];
const fin=v=>typeof v==='number'&&Number.isFinite(v);
function clean(e){
  if(!e||!EAI_UNIVERSE.includes(e.pair)||!TFS.includes(e.tf)||!fin(e.last_close))return null;
  let setup=null;const s=e.setup;
  if(s&&(s.side==='BUY'||s.side==='SELL')&&fin(s.entry)&&fin(s.stop)&&fin(s.level)&&Array.isArray(s.targets)&&s.targets.length===3&&s.targets.every(fin)){
    setup={side:s.side,grade:s.grade==='plus'?'plus':'standard',kind:['support bounce','breakout','resistance rejection','breakdown'].includes(s.kind)?s.kind:'setup',
      level:s.level,touches:Number.isInteger(s.touches)?s.touches:null,entry:s.entry,stop:s.stop,targets:s.targets,
      confirmed_at:typeof s.confirmed_at==='string'&&!Number.isNaN(Date.parse(s.confirmed_at))?s.confirmed_at:null,
      status:typeof s.status==='string'?s.status.slice(0,40):'open',tp_hits:Number.isInteger(s.tp_hits)?s.tp_hits:0};
  }
  return {pair:e.pair,tf:e.tf,last_close:e.last_close,setup};
}
module.exports=async function eaiScanner(req,res){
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
