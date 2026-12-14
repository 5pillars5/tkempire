'use strict';
// Research candidate: no environment credential discovery, no public route or provider provisioning.
const {createHash}=require('node:crypto');
const {createCapacity,SCRIPT,DEFAULT}=require('./atomic-capacity.cjs');
const {encodeCommand}=require('./provider-envelope.cjs');
const {createBudget,BudgetError,ACQUIRE,FINISH,ADMIT,MAX_BYTES,visitorFromRequest}=require('../../lib/smart-money-wallet-budget.js');
const {route}=require('../../lib/smart-money-wallet-v2.js');
const {send}=require('../../lib/eai-market-core.js');
const WINDOW=30*86400000,BUCKET=60000,MAX_TRANSFER=60000000000,OVERHEAD=8192,CONTROL_REPLY=8192,READ_REPLY=6*MAX_BYTES+8192;
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const namespaceOK=n=>typeof n==='string'&&/^research-wallet-capacity-[a-z0-9-]{1,80}$/.test(n);
const meterInitial=(limit=MAX_TRANSFER)=>JSON.stringify({version:1,limit,last:0,buckets:{}});
const METER=String.raw`
local function deny(code) return {'DENY',code} end
local function integer(n,l,h) return type(n)=='number' and n==math.floor(n) and n>=l and n<=h end
local limit,window,bucket=tonumber(ARGV[2]),tonumber(ARGV[3]),tonumber(ARGV[4])
local raw=redis.call('GET',KEYS[1])
if not raw then return deny('METER_MISSING') end
local ok,s=pcall(cjson.decode,raw)
if not ok or type(s)~='table' or s.version~=1 or s.limit~=limit or type(s.buckets)~='table' then return deny('METER_INVALID') end
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
if not integer(s.last,0,now) then return deny('METER_INVALID') end
local used,count=0,0
for k,v in pairs(s.buckets) do
 local at=tonumber(k)
 if type(k)~='string' or not integer(at,0,now) or at%bucket~=0 or string.format('%.0f',at)~=k or not integer(v,1,limit) then return deny('METER_INVALID') end
 count=count+1;if count>43202 then return deny('METER_INVALID') end
 if at+bucket<=now-window then s.buckets[k]=nil else used=used+v end
end
if used>limit then return deny('METER_INVALID') end
local op=ARGV[1]
if op=='register' then
 local n,ttl=tonumber(ARGV[5]),tonumber(ARGV[6])
 if #KEYS~=2 or not integer(n,1,2100000) or not integer(ttl,1,15000) then return deny('PERMIT_INVALID') end
 if not redis.call('SET',KEYS[2],tostring(n),'PX',ttl,'NX') then return deny('PERMIT_EXISTS') end
 return {'OK'}
end
local bytes,n=tonumber(ARGV[5]),tonumber(ARGV[6])
if (op~='debit' and op~='consume') or not integer(bytes,1,limit) then return deny('METER_LIMIT') end
if op=='consume' then
 if #KEYS~=2 or not integer(n,1,2100000) then return deny('PERMIT_INVALID') end
 local p=tonumber(redis.call('GET',KEYS[2]))
 if not p or p<n then return deny('PERMIT_INVALID') end
end
if used+bytes>limit then return deny('METER_LIMIT') end
local k=string.format('%.0f',math.floor(now/bucket)*bucket)
s.buckets[k]=(s.buckets[k] or 0)+bytes;s.last=now
-- Debit first. A partial error cannot grant uncharged provider traffic.
redis.call('SET',KEYS[1],cjson.encode(s))
if op=='consume' then redis.call('SET',KEYS[2],'used','KEEPTTL') end
return {'OK'}
`;
function createMeter(redis,namespace,limit=MAX_TRANSFER){
 if(typeof redis!=='function'||!namespaceOK(namespace)||!Number.isSafeInteger(limit)||limit<1||limit>MAX_TRANSFER)throw Error('INVALID_METER');
 const prefix='research:{'+namespace+'}:wire:',stateKey=prefix+'state';
 async function operation(op,bytes,permit,n){
  const keys=[stateKey];if(permit)keys.push(prefix+'permit:'+permit);
  let out;try{out=await redis(['EVAL',METER,keys.length,...keys,op,limit,WINDOW,BUCKET,bytes,n])}catch{throw Error('METER_UNAVAILABLE')}
  if(!Array.isArray(out)||out[0]!=='OK')throw Error(Array.isArray(out)&&out[0]==='DENY'?out[1]:'METER_UNAVAILABLE');
 }
 return {stateKey,register:(permit,max,ttl)=>operation('register',max,permit,ttl),debit:bytes=>operation('debit',bytes,null,0),consume:(permit,bytes,n)=>operation('consume',bytes,permit,n)};
}
// The sender is trusted to perform at most one POST, reject redirects, and enforce
// the supplied response-body limit while streaming. No retry or refund here.
function createProviderTransport({meter,sendOnce,permitMs=15000,maxPayload=MAX_BYTES}){
 if(typeof sendOnce!=='function'||!meter||!Number.isSafeInteger(permitMs)||permitMs<1||permitMs>15000||!Number.isSafeInteger(maxPayload)||maxPayload<1||maxPayload>MAX_BYTES)throw Error('INVALID_PROVIDER');
 return async args=>{
  if(args[0]!=='EVAL'||args[1]!==SCRIPT||Number(args[2])!==2)throw Error('UNAPPROVED_COMMAND');
  // Fixed prefix: EVAL, script, numkeys, 2 keys, op, id, 7 policy values.
  // The first operation-specific argument is index 14, not 15.
  const op=args[5],cacheKey=args[4],tail=args.slice(14);
  const counts={read:0,reserve:2,publish:3};
  if(!Object.hasOwn(counts,op)||tail.length!==counts[op])throw Error('UNAPPROVED_COMMAND');
  const started=performance.now();
  const req=encodeCommand(args),replyLimit=op==='read'?6*maxPayload+8192:CONTROL_REPLY;
  const reserved=req.bytes+replyLimit+OVERHEAD;
  if(op==='publish'){
   const [owner,payload,ttl]=tail,n=typeof payload==='string'?Buffer.byteLength(payload):0;
   if(typeof owner!=='string'||owner.length!==36||!n||n>maxPayload||!Number.isSafeInteger(ttl)||ttl<1000||ttl>3600000)throw Error('PERMIT_INVALID');
   await meter.consume(digest([cacheKey,owner]),reserved,n);
  }else await meter.debit(reserved);
  const raw=await sendOnce(req.body,replyLimit); // response-loss or malformed response retains debit
  if(typeof raw!=='string'||Buffer.byteLength(raw)>replyLimit)throw Error('PROVIDER_RESPONSE_LIMIT');
  let j;try{j=JSON.parse(raw)}catch{throw Error('PROVIDER_RESPONSE_INVALID')}
  if(!j||j.error||!Array.isArray(j.result))throw Error('PROVIDER_RESPONSE_INVALID');
  if(op==='reserve'&&j.result[0]==='OK'){
   const [rawN,owner]=tail,n=Number(rawN);
   if(j.result[1]!==owner||!Number.isSafeInteger(n)||n<1||n>maxPayload)throw Error('PROVIDER_RESPONSE_INVALID');
   // The remote lease began no later than its ACK. Do not extend it
   // by starting a full local permit lifetime after a slow response.
   const remaining=permitMs-Math.ceil(performance.now()-started);
   if(remaining<1)throw Error('PERMIT_EXPIRED');
   await meter.register(digest([cacheKey,owner]),n,remaining);
  }
  return j.result;
 };
}
// Candidate uses original atomic admission, weight reservation, lease and refund
// scripts, without their unbounded evidence cache. The qualified capacity store
// is the only evidence cache; the legacy FINISH publishes no payload there.
const NO_CACHE_ACQUIRE=ACQUIRE.replace("local cached=redis.call('GET',KEYS[1])\nif cached then return {'HIT',cached} end\n","");
const NO_CACHE_FINISH=FINISH.replace(" redis.call('PSETEX',KEYS[1],ARGV[3],ARGV[2])\n","");
if(NO_CACHE_ACQUIRE===ACQUIRE||NO_CACHE_FINISH===FINISH)throw Error('CONTROL_SCRIPT_DRIFT');
function controlTransport(redis,namespace){
 const prefix='research:{'+namespace+'}:controls:';
 return async args=>{
  if(args[0]!=='EVAL'||![ACQUIRE,FINISH,ADMIT].includes(args[1]))throw Error('UNAPPROVED_CONTROL');
  const a=[...args],n=Number(a[2]);if(!Number.isSafeInteger(n)||n<1||n>4)throw Error('INVALID_CONTROL');
  for(let i=3;i<3+n;i++){
   if(typeof a[i]!=='string'||!a[i].startsWith('empire:{wallet-v2}:'))throw Error('INVALID_CONTROL_KEY');
   a[i]=prefix+a[i].slice('empire:{wallet-v2}:'.length);
  }
  if(a[1]===ACQUIRE)a[1]=NO_CACHE_ACQUIRE;
  if(a[1]===FINISH)a[1]=NO_CACHE_FINISH;
  return redis(a);
 };
}
function createIntegratedBudget({controlRedis,sendOnce,namespace,limit=MAX_TRANSFER,capacityLimits={},meterFactory=createMeter,providerFactory=createProviderTransport}){
 if(!namespaceOK(namespace)||typeof controlRedis!=='function'||typeof sendOnce!=='function')throw Error('ISOLATED_DEPENDENCIES_REQUIRED');
 const meter=meterFactory(controlRedis,namespace,limit);
 const provider=providerFactory({meter,sendOnce,permitMs:capacityLimits.lease??DEFAULT.lease,maxPayload:capacityLimits.maxPayload??MAX_BYTES});
 const capacity=createCapacity(provider,{namespace,limits:capacityLimits}),base=createBudget(controlTransport(controlRedis,namespace));
 const guarded=async fn=>{try{return await fn()}catch(e){if(e instanceof BudgetError)throw e;throw new BudgetError('BUDGET_UNAVAILABLE')}};
 async function read(key,weight,ttl,load,actual=()=>weight,visitor){
  return guarded(async()=>{
   // Validate before cache hits, as in qualified createBudget.
   if(!Number.isInteger(weight)||weight<1||weight>300||!Number.isInteger(ttl)||ttl<1000||ttl>3600000)throw new BudgetError('INVALID_BUDGET');
   const hit=await capacity.read(key);if(hit!==null)return JSON.parse(hit);
   let value=null,usedUpstream=false;
   await base.read(key,weight,ttl,async()=>{
    const shared=await capacity.read(key);
    if(shared!==null){value=JSON.parse(shared);return {ok:true}}
    value=await load();usedUpstream=true;
    if(value===null||value===undefined){value=null;return null}
    const payload=JSON.stringify(value),n=Buffer.byteLength(payload);
    if(!n||n>(capacityLimits.maxPayload??MAX_BYTES)){value=null;return null}
    const owner=await capacity.reserve(key,n);
    await capacity.publish(key,owner,payload,ttl);
    return {ok:true}; // only a small refund marker reaches original FINISH
   },()=>usedUpstream?actual(value):weight,visitor);
   return value;
  });
 }
 return {admit:visitor=>guarded(()=>base.admit(visitor)),read,meterStateKey:meter.stateKey,capacityStateKey:capacity.stateKey};
}
// Call the actual qualified wallet route using a server-created dependency set.
// This is not mounted in api/smart-money.js, and cannot be enabled by a query.
function createCandidateRoute({budget,env,watchlist,info}){
 if(!budget||typeof watchlist!=='function'||typeof info!=='function')throw Error('ISOLATED_DEPENDENCIES_REQUIRED');
 return async(req,res)=>{
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'})}
  let visitor;try{visitor=visitorFromRequest(req,env)}catch{return send(res,503,{status:'wallet_evidence_unavailable',reason:'VISITOR_ID_UNAVAILABLE'})}
  const q=new URL(req.url||'/api/smart-money','http://local').searchParams;
  return route(req,res,q,{watchlist,info,budget:{admit:()=>budget.admit(visitor),read:(k,w,t,l,a)=>budget.read(k,w,t,l,a,visitor)}});
 };
}
module.exports={createMeter,meterInitial,createProviderTransport,createIntegratedBudget,createCandidateRoute,MAX_TRANSFER,OVERHEAD,CONTROL_REPLY,READ_REPLY};
