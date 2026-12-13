'use strict';
const {createHash,createHmac,randomUUID}=require('node:crypto');
const {isIP}=require('node:net');
const PREFIX='empire:{wallet-v2}:';
const LIMIT=300,WINDOW=60000,LEASE=15000,MAX_BYTES=2100000;
const VISITOR_REQUEST_LIMIT=24,VISITOR_WEIGHT_LIMIT=180;
// Vercel supplies this header; never accept arbitrary forwarding chains or query identifiers.
// Dedicated HMAC key avoids storing raw IPs. IPv6 /64 groups rotating interface addresses.
function visitorFromRequest(req,env=process.env){
 const raw=req.headers?.['x-vercel-forwarded-for'],secret=env.WALLET_V2_VISITOR_KEY;
 if(env.VERCEL!=='1'||typeof secret!=='string'||Buffer.byteLength(secret)<32||typeof raw!=='string'||!isIP(raw))throw new BudgetError('VISITOR_ID_UNAVAILABLE');
 let ip=raw;
 if(isIP(ip)===6){const normalized=new URL('http://['+ip+']/').hostname.slice(1,-1);
  if(normalized.startsWith('::ffff:')){const a=normalized.slice(7).split(':');if(a.length===2){const n=a.map(x=>parseInt(x,16));ip=[n[0]>>8,n[0]&255,n[1]>>8,n[1]&255].join('.');}else ip=normalized;}
  else {const halves=normalized.split('::'),left=halves[0].split(':').filter(Boolean),right=(halves[1]||'').split(':').filter(Boolean);const full=halves.length===2?[...left,...Array(8-left.length-right.length).fill('0'),...right]:left;ip=full.slice(0,4).map(x=>parseInt(x,16).toString(16)).join(':')+'::/64';}
 }
 return createHmac('sha256',secret).update('wallet-v2:visitor:'+ip).digest('hex');
}
// One Redis primary for all function instances/regions. Redis TIME defines the
// rolling window. Reserve pessimistic weight before any exchange request;
// failed/expired requests retain their entire reservation. Successful replies
// may reduce the reservation only using documented response weights.
const ACQUIRE=String.raw`
local cached=redis.call('GET',KEYS[1])
if cached then return {'HIT',cached} end
if redis.call('EXISTS',KEYS[2])==1 then return {'BUSY'} end
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[3],'-inf',now-tonumber(ARGV[2]))
local total=0
for _,m in ipairs(redis.call('ZRANGE',KEYS[3],0,-1)) do
 total=total+tonumber(string.match(m,'|(%d+)$'))
end
local cost=tonumber(ARGV[1])
if #KEYS==4 then
 redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now-tonumber(ARGV[2]))
 local visitorTotal=0
 for _,m in ipairs(redis.call('ZRANGE',KEYS[4],0,-1)) do visitorTotal=visitorTotal+tonumber(string.match(m,'|(%d+)
redis.call('PEXPIRE',KEYS[3],tonumber(ARGV[2])*2)
redis.call('PSETEX',KEYS[2],ARGV[5],ARGV[4])
return {'GO'}
`;
const FINISH=String.raw`
if redis.call('GET',KEYS[2])~=ARGV[1] then return 0 end
if ARGV[2]~='' then
 redis.call('PSETEX',KEYS[1],ARGV[3],ARGV[2])
 local member=ARGV[1]..'|'..ARGV[4]
 local score=redis.call('ZSCORE',KEYS[3],member)
 if score then
  redis.call('ZREM',KEYS[3],member)
  redis.call('ZADD',KEYS[3],score,ARGV[1]..'|'..ARGV[5])
 end
 if #KEYS==4 then
  local vs=redis.call('ZSCORE',KEYS[4],member)
  if vs then redis.call('ZREM',KEYS[4],member);redis.call('ZADD',KEYS[4],vs,ARGV[1]..'|'..ARGV[5]) end
 end
end
redis.call('DEL',KEYS[2])
return 1
`;
const ADMIT=String.raw`
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
if #KEYS==2 then
 redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now-60000)
 if redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[3]) then return 2 end
end
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[1]) then return 0 end
redis.call('ZADD',KEYS[1],now,ARGV[2])
redis.call('PEXPIRE',KEYS[1],120000)
if #KEYS==2 then redis.call('ZADD',KEYS[2],now,ARGV[2]);redis.call('PEXPIRE',KEYS[2],120000) end
return 1
`;
class BudgetError extends Error{constructor(code){super(code);this.code=code;}}
function redisFromEnv(env=process.env,fetcher=fetch){
 const raw=env.WALLET_V2_REDIS_REST_URL,token=env.WALLET_V2_REDIS_REST_TOKEN;
 let u;try{u=new URL(raw);}catch{throw new BudgetError('BUDGET_UNCONFIGURED');}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||!token)throw new BudgetError('BUDGET_UNCONFIGURED');
 return async args=>{
  try{
   const r=await fetcher(u.origin,{method:'POST',redirect:'error',cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(2500)});
   if(!r.ok)throw Error('redis');
   const j=await r.json();if(j.error||!Object.hasOwn(j,'result'))throw Error('redis');return j.result;
  }catch{throw new BudgetError('BUDGET_UNAVAILABLE');}
 };
}
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function createBudget(redis){
 const evalRedis=(script,keys,args)=>redis(['EVAL',script,String(keys.length),...keys,...args.map(String)]);
 async function admit(visitor){
  const keys=[PREFIX+'admit'];if(visitor)keys.push(PREFIX+'visitor-admit:'+visitor);
  const ok=await evalRedis(ADMIT,keys,[240,randomUUID(),VISITOR_REQUEST_LIMIT]);
  if(ok===2)throw new BudgetError('VISITOR_REQUEST_LIMIT');
  if(ok===0)throw new BudgetError('REQUEST_LIMIT');
  if(ok!==1)throw new BudgetError('BUDGET_UNAVAILABLE');
 }
 async function read(key,weight,ttl,load,actual=()=>weight,visitor){
  if(!Number.isInteger(weight)||weight<1||weight>LIMIT||!Number.isInteger(ttl)||ttl<1000||ttl>3600000)throw new BudgetError('INVALID_BUDGET');
  const id=hash(key),keys=[PREFIX+'cache:'+id,PREFIX+'lease:'+id,PREFIX+'rolling'],owner=randomUUID();
  if(visitor)keys.push(PREFIX+'visitor-weight:'+visitor);
  const result=await evalRedis(ACQUIRE,keys,[weight,WINDOW,LIMIT,owner,LEASE,VISITOR_WEIGHT_LIMIT]);
  if(!Array.isArray(result))throw new BudgetError('BUDGET_UNAVAILABLE');
  if(result[0]==='HIT'){
   try{if(typeof result[1]!=='string'||Buffer.byteLength(result[1])>MAX_BYTES)throw Error('cache');return JSON.parse(result[1]);}catch{throw new BudgetError('BUDGET_UNAVAILABLE');}
  }
  if(result[0]==='LIMIT')throw new BudgetError('UPSTREAM_BUDGET');
  if(result[0]==='VISITOR_LIMIT')throw new BudgetError('VISITOR_UPSTREAM_BUDGET');
  if(result[0]==='BUSY')throw new BudgetError('REQUEST_IN_FLIGHT');
  if(result[0]!=='GO')throw new BudgetError('BUDGET_UNAVAILABLE');
  let value=null,serialized='',charged=weight;
  try{
   value=await load();
   if(value!==null&&value!==undefined){
    serialized=JSON.stringify(value);
    if(Buffer.byteLength(serialized)>MAX_BYTES){value=null;serialized='';}
    else{const n=actual(value);if(Number.isInteger(n)&&n>0&&n<=weight)charged=n;}
   }
  }finally{
   const ok=await evalRedis(FINISH,keys,[owner,serialized,ttl,weight,charged]);
   if(ok!==1)throw new BudgetError('BUDGET_UNAVAILABLE');
  }
  return value;
 }
 return {admit,read};
}
const COST=Object.freeze({userFills:120,userFillsByTime:120,userFunding:120,userNonFundingLedgerUpdates:120,portfolio:20,perpDexs:20,clearinghouseState:2,spotClearinghouseState:2});
function protectedInfo(budget,load,asof,visitor){
 return async (body,maxBytes)=>{
  const cost=Object.hasOwn(COST,body.type)?COST[body.type]:null;
  if(!cost)throw new BudgetError('UNAPPROVED_INFO_TYPE');
  const now=Date.now(),bucket=body.type==='perpDexs'?Math.floor(now/3600000):
    ['clearinghouseState','spotClearinghouseState','portfolio','userFills'].includes(body.type)?Math.floor(now/60000):asof;
  const ttl=body.type==='perpDexs'?3600000:body.type==='userFillsByTime'?600000:60000;
  return budget.read(['info',bucket,body],cost,ttl,()=>load(body,maxBytes),
   value=>['userFills','userFillsByTime','userFunding'].includes(body.type)&&Array.isArray(value)&&value.length<=2000?20+Math.ceil(value.length/20):cost,visitor);
 };
}
module.exports={createBudget,redisFromEnv,protectedInfo,BudgetError,COST,LIMIT,WINDOW,ACQUIRE,FINISH,ADMIT,visitorFromRequest,VISITOR_REQUEST_LIMIT,VISITOR_WEIGHT_LIMIT,MAX_BYTES};
)) end
 if visitorTotal+cost>tonumber(ARGV[6]) then return {'VISITOR_LIMIT'} end
end
if total+cost>tonumber(ARGV[3]) then return {'LIMIT'} end
redis.call('ZADD',KEYS[3],now,ARGV[4]..'|'..cost)
if #KEYS==4 then redis.call('ZADD',KEYS[4],now,ARGV[4]..'|'..cost);redis.call('PEXPIRE',KEYS[4],tonumber(ARGV[2])*2) end
redis.call('PEXPIRE',KEYS[3],tonumber(ARGV[2])*2)
redis.call('PSETEX',KEYS[2],ARGV[5],ARGV[4])
return {'GO'}
`;
const FINISH=String.raw`
if redis.call('GET',KEYS[2])~=ARGV[1] then return 0 end
if ARGV[2]~='' then
 redis.call('PSETEX',KEYS[1],ARGV[3],ARGV[2])
 local member=ARGV[1]..'|'..ARGV[4]
 local score=redis.call('ZSCORE',KEYS[3],member)
 if score then
  redis.call('ZREM',KEYS[3],member)
  redis.call('ZADD',KEYS[3],score,ARGV[1]..'|'..ARGV[5])
 end
end
redis.call('DEL',KEYS[2])
return 1
`;
const ADMIT=String.raw`
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[1]) then return 0 end
redis.call('ZADD',KEYS[1],now,ARGV[2])
redis.call('PEXPIRE',KEYS[1],120000)
return 1
`;
class BudgetError extends Error{constructor(code){super(code);this.code=code;}}
function redisFromEnv(env=process.env,fetcher=fetch){
 const raw=env.WALLET_V2_REDIS_REST_URL,token=env.WALLET_V2_REDIS_REST_TOKEN;
 let u;try{u=new URL(raw);}catch{throw new BudgetError('BUDGET_UNCONFIGURED');}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||!token)throw new BudgetError('BUDGET_UNCONFIGURED');
 return async args=>{
  try{
   const r=await fetcher(u.origin,{method:'POST',redirect:'error',cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(2500)});
   if(!r.ok)throw Error('redis');
   const j=await r.json();if(j.error||!Object.hasOwn(j,'result'))throw Error('redis');return j.result;
  }catch{throw new BudgetError('BUDGET_UNAVAILABLE');}
 };
}
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function createBudget(redis){
 const evalRedis=(script,keys,args)=>redis(['EVAL',script,String(keys.length),...keys,...args.map(String)]);
 async function admit(){
  const ok=await evalRedis(ADMIT,[PREFIX+'admit'],[240,randomUUID()]);
  if(ok===0)throw new BudgetError('REQUEST_LIMIT');
  if(ok!==1)throw new BudgetError('BUDGET_UNAVAILABLE');
 }
 async function read(key,weight,ttl,load,actual=()=>weight){
  if(!Number.isInteger(weight)||weight<1||weight>LIMIT||!Number.isInteger(ttl)||ttl<1000||ttl>3600000)throw new BudgetError('INVALID_BUDGET');
  const id=hash(key),keys=[PREFIX+'cache:'+id,PREFIX+'lease:'+id,PREFIX+'rolling'],owner=randomUUID();
  const result=await evalRedis(ACQUIRE,keys,[weight,WINDOW,LIMIT,owner,LEASE]);
  if(!Array.isArray(result))throw new BudgetError('BUDGET_UNAVAILABLE');
  if(result[0]==='HIT'){
   try{if(typeof result[1]!=='string'||Buffer.byteLength(result[1])>MAX_BYTES)throw Error('cache');return JSON.parse(result[1]);}catch{throw new BudgetError('BUDGET_UNAVAILABLE');}
  }
  if(result[0]==='LIMIT')throw new BudgetError('UPSTREAM_BUDGET');
  if(result[0]==='BUSY')throw new BudgetError('REQUEST_IN_FLIGHT');
  if(result[0]!=='GO')throw new BudgetError('BUDGET_UNAVAILABLE');
  let value=null,serialized='',charged=weight;
  try{
   value=await load();
   if(value!==null&&value!==undefined){
    serialized=JSON.stringify(value);
    if(Buffer.byteLength(serialized)>MAX_BYTES){value=null;serialized='';}
    else{const n=actual(value);if(Number.isInteger(n)&&n>0&&n<=weight)charged=n;}
   }
  }finally{
   const ok=await evalRedis(FINISH,keys,[owner,serialized,ttl,weight,charged]);
   if(ok!==1)throw new BudgetError('BUDGET_UNAVAILABLE');
  }
  return value;
 }
 return {admit,read};
}
const COST=Object.freeze({userFills:120,userFillsByTime:120,userFunding:120,userNonFundingLedgerUpdates:120,portfolio:20,perpDexs:20,clearinghouseState:2,spotClearinghouseState:2});
function protectedInfo(budget,load,asof){
 return async (body,maxBytes)=>{
  const cost=Object.hasOwn(COST,body.type)?COST[body.type]:null;
  if(!cost)throw new BudgetError('UNAPPROVED_INFO_TYPE');
  const now=Date.now(),bucket=body.type==='perpDexs'?Math.floor(now/3600000):
    ['clearinghouseState','spotClearinghouseState','portfolio','userFills'].includes(body.type)?Math.floor(now/60000):asof;
  const ttl=body.type==='perpDexs'?3600000:body.type==='userFillsByTime'?600000:60000;
  return budget.read(['info',bucket,body],cost,ttl,()=>load(body,maxBytes),
   value=>['userFills','userFillsByTime','userFunding'].includes(body.type)&&Array.isArray(value)&&value.length<=2000?20+Math.ceil(value.length/20):cost);
 };
}
module.exports={createBudget,redisFromEnv,protectedInfo,BudgetError,COST,LIMIT,WINDOW,ACQUIRE,FINISH,ADMIT};
