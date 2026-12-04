'use strict';

function normalize(data, now) {
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      data.schema_version !== 1 || data.component !== "FUSION" ||
      data.research_only !== true || data.trading_authorized !== false ||
      data.strategy_promotion !== false ||
      !["AVAILABLE","PENDING","STALE","DEGRADED"].includes(data.status)) return null;
  if (typeof data.report_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data.report_date)) return null;
  const report = Date.parse(data.report_date+"T00:00:00Z");
  if (!Number.isFinite(report) || new Date(report).toISOString().slice(0,10)!==data.report_date) return null;
  const start=Date.parse("2026-12-05T00:00:00Z"), end=Date.parse("2027-01-04T00:00:00Z");
  const expected=Math.min(end,Math.floor(now/86400000)*86400000);
  if (report>expected || report<Date.parse("2026-11-28T00:00:00Z")) return null;
  const phase=report<=start?"WAITING":report===end?"COMPLETE":"COLLECTING";
  if(data.phase!==phase) return null;
  const ts = value => typeof value==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(value) ? Date.parse(value) : NaN;
  const observed=ts(data.observed_at),published=ts(data.published_at);
  if (!Number.isFinite(observed)||!Number.isFinite(published)||published<observed) return null;
  let status=data.status;
  if (now-observed>1800000||now-published>1800000||observed-now>60000||published-now>60000) status="STALE";
  else if (report<expected) status=now<expected+1800000 && ["AVAILABLE","PENDING"].includes(status)?"PENDING":"STALE";
  else if(status==="PENDING") status="DEGRADED";
  return {schema_version:1,component:"FUSION",status,phase,research_only:true,trading_authorized:false,strategy_promotion:false,report_date:data.report_date,observed_at:new Date(observed).toISOString()};
}
function send(res,code,body) {
  res.setHeader("Cache-Control","private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options","nosniff");
  return res.status(code).json(body);
}
async function boundedJson(response) {
  const limit=8192;
  if(Number(response.headers.get("content-length"))>limit || !response.body) throw Error("invalid length");
  const reader=response.body.getReader(), chunks=[];
  let size=0;
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.byteLength;
      if(size>limit) throw Error("invalid length");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}
async function handler(req,res) {
  const unavailable=(code,status)=>send(res,code,{schema_version:1,component:"FUSION",status,research_only:true,trading_authorized:false,strategy_promotion:false});
  if(req.method!=="GET") {res.setHeader("Allow","GET");return unavailable(405,"METHOD_NOT_ALLOWED");}
  const secret=process.env.GENESIS_STATUS_TOKEN;
  const user=process.env.GENESIS_STATUS_USERNAME||"tkempire-site";
  if(process.env.GENESIS_STATUS_URL!=="https://api.tkempire.io/internal/genesis/health" ||
    typeof secret!=="string"||secret.length<32||secret.length>256||/[\r\n]/.test(secret)||
    !["tkempire-site","tkempire-prod"].includes(user)) return unavailable(503,"NOT_CONFIGURED");
  try {
    const response=await fetch("https://api.tkempire.io/internal/fusion/status",{
      method:"GET",cache:"no-store",redirect:"error",
      headers:{Accept:"application/json",Authorization:"Basic "+Buffer.from(user+":"+secret).toString("base64")},
      signal:AbortSignal.timeout(4000)
    });
    if(!response.ok) return unavailable(502,"UPSTREAM_UNAVAILABLE");
    const data=normalize(await boundedJson(response),Date.now());
    if(!data) return unavailable(502,"INVALID_RESPONSE");
    return send(res,["AVAILABLE","PENDING"].includes(data.status)?200:503,data);
  } catch { return unavailable(502,"UPSTREAM_UNAVAILABLE"); }
}
module.exports=handler;
