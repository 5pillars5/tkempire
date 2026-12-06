'use strict';
// Deployment-scoped aggregate publication. No upstream credentials or mutation path.
// Replace only the reviewed snapshot literal with validated aggregate exporter output.
const SNAPSHOT = {"schema_version":1,"source":"GENESIS_DEEPSIGHT_ARCHIVE_AGGREGATES","publication_scope":"PUBLIC_AGGREGATES_ONLY","execution_authority":"NONE","completeness":"NOT_VERIFIED","scope":"RETAINED_NONEMPTY_CLOSED_SESSIONS","generated_at":"2026-12-06T21:10:44.194Z","status":"AVAILABLE","assets":[{"asset":"BTC","closed_sessions":5,"observations":4024,"candidate_sessions":5,"last_closed_at":"2026-12-06T21:08:19.026Z"},{"asset":"ETH","closed_sessions":4,"observations":1162,"candidate_sessions":4,"last_closed_at":"2026-12-06T21:10:21.185Z"},{"asset":"SOL","closed_sessions":3,"observations":404,"candidate_sessions":3,"last_closed_at":"2026-12-06T21:06:16.867Z"}]};
function normalizeArchive(input,now=Date.now()){
  const keys=(v,required)=>v!==null&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===required.length&&required.every(k=>Object.hasOwn(v,k));
  const uint=(v,max)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
  const stamp=v=>typeof v==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v?Date.parse(v):NaN;
  if(keys(input,["schema_version","status"])&&input.schema_version===1&&input.status==="PENDING")return {status:"PENDING"};
  if(!keys(input,["schema_version","source","publication_scope","execution_authority","completeness","scope","generated_at","status","assets"])||input.schema_version!==1||input.source!=="GENESIS_DEEPSIGHT_ARCHIVE_AGGREGATES"||input.publication_scope!=="PUBLIC_AGGREGATES_ONLY"||input.execution_authority!=="NONE"||input.completeness!=="NOT_VERIFIED"||input.scope!=="RETAINED_NONEMPTY_CLOSED_SESSIONS"||input.status!=="AVAILABLE"||!Array.isArray(input.assets)||input.assets.length!==3)return {status:"INVALID"};
  const generated=stamp(input.generated_at);if(!Number.isFinite(generated)||generated>now+30000)return {status:"INVALID"};
  const rows=[],seen=new Set();
  for(const a of input.assets){
    if(!keys(a,["asset","closed_sessions","observations","candidate_sessions","last_closed_at"])||!["BTC","ETH","SOL"].includes(a.asset)||seen.has(a.asset)||!uint(a.closed_sessions,100000)||!uint(a.observations,5000000000)||!uint(a.candidate_sessions,100000)||a.candidate_sessions>a.closed_sessions||a.observations<a.closed_sessions||a.observations<a.candidate_sessions*120||a.observations>a.closed_sessions*50000)return {status:"INVALID"};
    const t=stamp(a.last_closed_at);
    if(a.closed_sessions===0?(a.observations!==0||a.last_closed_at!==null):(!Number.isFinite(t)||t>generated+30000))return {status:"INVALID"};
    seen.add(a.asset);rows.push({asset:a.asset,closed_sessions:a.closed_sessions,observations:a.observations,candidate_sessions:a.candidate_sessions,last_closed_at:a.last_closed_at});
  }
  if(rows.reduce((s,a)=>s+a.closed_sessions,0)>100000)return {status:"INVALID"};
  if(now-generated>30*60*1000)return {status:"STALE"};
  rows.sort((a,b)=>["BTC","ETH","SOL"].indexOf(a.asset)-["BTC","ETH","SOL"].indexOf(b.asset));
  return {status:"AVAILABLE",generated_at:input.generated_at,assets:rows,totals:{closed_sessions:rows.reduce((s,a)=>s+a.closed_sessions,0),observations:rows.reduce((s,a)=>s+a.observations,0),candidate_sessions:rows.reduce((s,a)=>s+a.candidate_sessions,0)}};
}
function makeHandler(snapshot,normalize){
  return (req,res)=>{
    res.setHeader("Cache-Control","no-store, max-age=0");res.setHeader("X-Content-Type-Options","nosniff");
    const envelope={schema_version:1,component:"DEEPSIGHT_ARCHIVE",execution_authority:"NONE",completeness:"NOT_VERIFIED",research_only:true,scope:"RETAINED_NONEMPTY_CLOSED_SESSIONS"};
    if(req.method!=="GET"){res.setHeader("Allow","GET");return res.status(405).json({...envelope,status:"METHOD_NOT_ALLOWED"});}
    if(Object.keys(req.query||{}).length)return res.status(400).json({...envelope,status:"INVALID_REQUEST"});
    let v;try{v=normalize(snapshot);}catch(_){v={status:"INVALID"}}
    return res.status(v.status==="AVAILABLE"?200:503).json({...envelope,...v});
  };
}
module.exports=makeHandler(SNAPSHOT,normalizeArchive);
