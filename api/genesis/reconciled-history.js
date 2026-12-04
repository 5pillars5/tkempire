'use strict';
// Aggregate-only, separately gated read-only public adapter. No private rows.
const UPSTREAM='https://api.tkempire.io/internal/genesis/history?view=reconciled';
const KEYS=['schema_version','source','execution_authority','historical_execution_mode','pnl_unit','generated_at','total_closed_count','reconciled_count','excluded_count','wins','losses','breakeven','publication_scope'];
function validate(d,now){
  if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==KEYS.length||!KEYS.every(k=>Object.hasOwn(d,k)))return false;
  const t=typeof d.generated_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(d.generated_at)?Date.parse(d.generated_at):NaN;
  return d.schema_version===1&&d.source==='GENESIS_RECONCILED_HISTORY_V1'&&d.execution_authority==='none'&&d.historical_execution_mode==='UNVERIFIED'&&d.pnl_unit==='LEDGER_UNIT_UNVERIFIED'&&d.publication_scope==='PUBLIC_APPROVED'&&Number.isFinite(t)&&now-t>=-30000&&now-t<=120000&&[d.total_closed_count,d.reconciled_count,d.excluded_count,d.wins,d.losses,d.breakeven].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=20000)&&d.reconciled_count+d.excluded_count===d.total_closed_count&&d.wins+d.losses+d.breakeven===d.reconciled_count;
}
function send(res,status,data){res.setHeader('Cache-Control','no-store, max-age=0');res.setHeader('X-Content-Type-Options','nosniff');return res.status(status).json({schema_version:1,...data});}
async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  if(process.env.GENESIS_RECONCILED_HISTORY_PUBLICATION_ENABLED!=='true')return send(res,503,{status:'publication_disabled'});
  const token=process.env.GENESIS_STATUS_TOKEN,user=process.env.GENESIS_STATUS_USERNAME||'tkempire-site';
  if(process.env.GENESIS_STATUS_URL!=='https://api.tkempire.io/internal/genesis/health'||typeof token!=='string'||token.length<32||token.length>256||/[\r\n]/.test(token)||!['tkempire-site','tkempire-prod'].includes(user))return send(res,503,{status:'not_configured'});
  try{
    const response=await fetch(UPSTREAM,{method:'GET',redirect:'error',cache:'no-store',headers:{Accept:'application/json',Authorization:'Basic '+Buffer.from(user+':'+token).toString('base64')},signal:AbortSignal.timeout(5000)});
    if(!response.ok)return send(res,502,{status:'upstream_unavailable'});
    if(Number(response.headers.get('content-length'))>4096)return send(res,502,{status:'upstream_invalid'});
    const raw=await response.text();
    if(Buffer.byteLength(raw,'utf8')>4096)return send(res,502,{status:'upstream_invalid'});
    const data=JSON.parse(raw);
    if(!validate(data,Date.now()))return send(res,503,{status:'history_unverified'});
    const {publication_scope,...summary}=data;
    return send(res,200,{...summary,status:'ok'});
  }catch{return send(res,502,{status:'upstream_unavailable'});}
}
module.exports=handler;
