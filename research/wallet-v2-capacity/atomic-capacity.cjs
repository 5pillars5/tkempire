'use strict';
// RESEARCH ONLY. No imports from, or wiring into, production wallet routes.
// One atomic Lua authority; no client clock, automatic initialization or eviction.
const {createHash,randomUUID}=require('node:crypto');
const DEFAULT=Object.freeze({cap:300000000,transfer:60000000000,window:30*86400000,bucket:60000,entries:512,maxPayload:2100000,lease:15000});
const CONTROL=8192;
const charge=n=>Math.ceil(n*13/10)+1024;
function policy(overrides={}){
 const p={...DEFAULT,...overrides};
 if(Object.keys(p).length!==Object.keys(DEFAULT).length)throw Error('invalid policy');
 for(const k of Object.keys(DEFAULT))if(!Number.isSafeInteger(p[k])||p[k]<1||p[k]>DEFAULT[k])throw Error('invalid policy '+k);
 if(p.bucket>p.window||p.window%p.bucket||p.window/p.bucket>43200||p.lease<50)throw Error('invalid window or lease');
 return p;
}
function initialState(p=DEFAULT){return JSON.stringify({version:1,policy:policy(p),dirty:false,last:0,entries:{},buckets:{}})}
class CapacityError extends Error{constructor(code){super(code);this.code=code}}
const SCRIPT=String.raw`
local function deny(code) return {'DENY',code} end
local function integer(n,lo,hi)
 return type(n)=='number' and n==math.floor(n) and n>=lo and n<=hi
end
local cap,transfer,window,bucket,maxEntries,maxPayload,lease=tonumber(ARGV[3]),tonumber(ARGV[4]),tonumber(ARGV[5]),tonumber(ARGV[6]),tonumber(ARGV[7]),tonumber(ARGV[8]),tonumber(ARGV[9])
local op,id=ARGV[1],ARGV[2]
local raw=redis.call('GET',KEYS[1])
if not raw then return deny('STATE_MISSING') end
local ok,s=pcall(cjson.decode,raw)
if not ok or type(s)~='table' or s.version~=1 or s.dirty~=false or type(s.policy)~='table' or type(s.entries)~='table' or type(s.buckets)~='table' then return deny('STATE_INVALID') end
local p=s.policy
if p.cap~=cap or p.transfer~=transfer or p.window~=window or p.bucket~=bucket or p.entries~=maxEntries or p.maxPayload~=maxPayload or p.lease~=lease then return deny('POLICY_MISMATCH') end
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
if not integer(s.last,0,now) then return deny('CLOCK_OR_STATE_INVALID') end
local function bytes(n) if n==0 then return 0 end return math.floor((n*13+9)/10)+1024 end
local used,count=0,0
for k,r in pairs(s.entries) do
 if type(k)~='string' or #k~=64 or not string.match(k,'^[0-9a-f]+$') or type(r)~='table' or not integer(r.n,0,maxPayload) or not integer(r.max,0,maxPayload) or not integer(r.exp,0,s.last+3600000) or not integer(r.untilAt,0,s.last+lease) or type(r.owner)~='string' or type(r.digest)~='string' then return deny('STATE_INVALID') end
 if (r.n==0 and (r.exp~=0 or r.digest~='')) or (r.n>0 and (r.exp==0 or #r.digest~=40 or not string.match(r.digest,'^[0-9a-f]+$'))) or (r.max==0 and (r.owner~='' or r.untilAt~=0)) or (r.max>0 and (#r.owner~=36 or r.untilAt==0)) then return deny('STATE_INVALID') end
 count=count+1
 if count>maxEntries then return deny('STATE_INVALID') end
 if r.exp<=now then r.n=0;r.exp=0;r.digest='' end
 if r.untilAt<=now then r.max=0;r.untilAt=0;r.owner='' end
 if r.n==0 and r.max==0 then s.entries[k]=nil;count=count-1
 else used=used+math.max(bytes(r.n),bytes(r.max)) end
end
if used>cap then return deny('STATE_INVALID') end
local spent,bucketCount=0,0
for k,v in pairs(s.buckets) do
 local at=tonumber(k)
 if type(k)~='string' or not integer(at,0,now) or at%bucket~=0 or string.format('%.0f',at)~=k or not integer(v,1,transfer) then return deny('STATE_INVALID') end
 bucketCount=bucketCount+1
 if bucketCount>math.ceil(window/bucket)+2 then return deny('STATE_INVALID') end
 if at+bucket<=now-window then s.buckets[k]=nil else spent=spent+v end
end
if spent>transfer then return deny('STATE_INVALID') end
local function debit(n)
 if spent+n>transfer then return false end
 local k=string.format('%.0f',math.floor(now/bucket)*bucket)
 s.buckets[k]=(s.buckets[k] or 0)+n
 return true
end
local function persist()
 s.last=now
 redis.call('SET',KEYS[1],cjson.encode(s))
end
local function empty() return {n=0,exp=0,digest='',max=0,untilAt=0,owner=''} end
local r=s.entries[id]
if op=='reserve' then
 local n,owner=tonumber(ARGV[10]),ARGV[11]
 if not integer(n,1,maxPayload) or type(owner)~='string' or #owner~=36 then return deny('INVALID_REQUEST') end
 if r and r.max>0 then return deny('LEASE_BUSY') end
 if not r and count>=maxEntries then return deny('CACHE_ENTRIES') end
 local old=r and bytes(r.n) or 0
 if used-old+math.max(old,bytes(n))>cap then return deny('CACHE_CAPACITY') end
 -- Conservative sixfold JSON-escaping bound plus two control-message allowances.
 -- This is charged before sending the later publish payload, never refunded.
 if not debit(6*n+16384) then return deny('BANDWIDTH') end
 r=r or empty();r.max=n;r.owner=owner;r.untilAt=now+lease;s.entries[id]=r
 persist()
 return {'OK',owner}
elseif op=='publish' then
 local owner,payload,ttl=ARGV[10],ARGV[11],tonumber(ARGV[12])
 if not r or r.owner~=owner or r.max==0 then return deny('LEASE_INVALID') end
 if not payload or #payload<1 or #payload>r.max or not integer(ttl,1000,3600000) then return deny('INVALID_REQUEST') end
 -- Redis scripts isolate concurrent execution but do not roll back runtime errors.
 -- Write dirty state before touching payload; on any partial error deny future use.
 s.dirty=true;persist()
 redis.call('SET',KEYS[2],payload,'PX',ttl)
 r.n=#payload;r.exp=now+ttl;r.digest=redis.sha1hex(payload);r.max=0;r.owner='';r.untilAt=0
 s.dirty=false;persist()
 return {'OK','PUBLISHED'}
elseif op=='read' then
 if not r or r.n==0 then
  if not debit(8192) then return deny('BANDWIDTH') end
  persist();return {'MISS'}
 end
 local payload=redis.call('GET',KEYS[2])
 if not payload or #payload~=r.n or redis.sha1hex(payload)~=r.digest then return deny('CACHE_INTEGRITY') end
 if not debit(6*r.n+8192) then return deny('BANDWIDTH') end
 persist()
 return {'HIT',payload}
end
return deny('INVALID_REQUEST')
`;
function createCapacity(redis,{namespace,limits={}}={}){
 if(typeof redis!=='function'||typeof namespace!=='string'||!/^research-wallet-capacity-[a-z0-9-]{1,80}$/.test(namespace))throw Error('research namespace required');
 const p=policy(limits),prefix='research:{'+namespace+'}:',stateKey=prefix+'state';
 const digest=key=>createHash('sha256').update(JSON.stringify(key)).digest('hex');
 async function call(op,key,...args){
  const id=digest(key),keys=[stateKey,prefix+'cache:'+id];let response;
  try{response=await redis(['EVAL',SCRIPT,2,...keys,op,id,p.cap,p.transfer,p.window,p.bucket,p.entries,p.maxPayload,p.lease,...args])}catch{throw new CapacityError('REDIS_UNAVAILABLE')}
  if(!Array.isArray(response))throw new CapacityError('REDIS_UNAVAILABLE');
  if(response[0]==='DENY'&&typeof response[1]==='string')throw new CapacityError(response[1]);
  if(op==='reserve'&&response[0]==='OK'&&response[1]===args[1])return response[1];
  if(op==='publish'&&response[0]==='OK'&&response[1]==='PUBLISHED')return true;
  if(op==='read'&&response[0]==='MISS')return null;
  if(op==='read'&&response[0]==='HIT'&&typeof response[1]==='string')return response[1];
  throw new CapacityError('REDIS_UNAVAILABLE');
 }
 return {stateKey,cacheKey:key=>prefix+'cache:'+digest(key),policy:p,
  reserve(key,maxBytes){if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>p.maxPayload)throw new CapacityError('INVALID_REQUEST');return call('reserve',key,maxBytes,randomUUID())},
  publish(key,owner,payload,ttl){if(typeof owner!=='string'||typeof payload!=='string'||Buffer.byteLength(payload)<1||Buffer.byteLength(payload)>p.maxPayload||!Number.isSafeInteger(ttl)||ttl<1000||ttl>3600000)throw new CapacityError('INVALID_REQUEST');return call('publish',key,owner,payload,ttl)},
  read:key=>call('read',key)};
}
module.exports={createCapacity,CapacityError,initialState,DEFAULT,charge,CONTROL,SCRIPT};
