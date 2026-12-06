'use strict';
// Fixed HTTPS aggregate-only origin. No private credentials, redirects, or mutation path.
const UPSTREAM="https://api.tkempire.io/public/deepsight/archive-v1";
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
  if(now-generated>10*60*1000)return {status:"STALE"};
  rows.sort((a,b)=>["BTC","ETH","SOL"].indexOf(a.asset)-["BTC","ETH","SOL"].indexOf(b.asset));
  return {status:"AVAILABLE",generated_at:input.generated_at,assets:rows,totals:{closed_sessions:rows.reduce((s,a)=>s+a.closed_sessions,0),observations:rows.reduce((s,a)=>s+a.observations,0),candidate_sessions:rows.reduce((s,a)=>s+a.candidate_sessions,0)}};
}
async function boundedJSON(response){
 const limit=8192,declared=response.headers.get("content-length");
 if((declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>limit))||!response.body)throw Error("invalid size");
 const reader=response.body.getReader(),chunks=[];let length=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>limit)throw Error("body bound");chunks.push(value);}
  const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
 }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function captureFreshness(data,now){
 return Object.fromEntries(data.assets.map(a=>[a.asset,!a.last_closed_at?"NO_DATA":now-Date.parse(a.last_closed_at)>900000?"STALE":"RECENT"]));
}
function makeHandler(normalize,get,clock=Date.now){
 return async(req,res)=>{
  res.setHeader("Cache-Control","no-store, max-age=0");res.setHeader("X-Content-Type-Options","nosniff");
  const envelope={schema_version:1,component:"DEEPSIGHT_ARCHIVE",execution_authority:"NONE",completeness:"NOT_VERIFIED",research_only:true,scope:"RETAINED_NONEMPTY_CLOSED_SESSIONS"};
  const send=(code,status,fields={})=>res.status(code).json({...envelope,status,...fields});
  if(req.method!=="GET"){res.setHeader("Allow","GET");return send(405,"METHOD_NOT_ALLOWED")}
  if(Object.keys(req.query||{}).length)return send(400,"INVALID_REQUEST");
  try{
   const response=await get(UPSTREAM,{method:"GET",redirect:"error",cache:"no-store",headers:{Accept:"application/json"},signal:AbortSignal.timeout(4000)});
   if(!response.ok)return send(503,"UPSTREAM_UNAVAILABLE");
   const now=clock(),v=normalize(await boundedJSON(response),now);
   if(v.status!=="AVAILABLE")return send(503,v.status);
   return send(200,"AVAILABLE",{generated_at:v.generated_at,assets:v.assets,totals:v.totals,capture_freshness:captureFreshness(v,now)});
  }catch(_){return send(503,"UPSTREAM_UNAVAILABLE")}
 };
}
module.exports=makeHandler(normalizeArchive,fetch);
