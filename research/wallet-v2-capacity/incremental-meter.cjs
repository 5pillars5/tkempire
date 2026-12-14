'use strict';
// Research only. Explicit initialization, independent durable Redis, no auto repair.
const {createHash}=require('node:crypto');
const WINDOW=30*86400000,BUCKET=60000,MAX_TRANSFER=60000000000;
const sha=s=>createHash('sha1').update(s).digest('hex');
const epochOK=s=>typeof s==='string'&&/^[a-f0-9]{32}$/.test(s);
const namespaceOK=s=>typeof s==='string'&&/^research-wallet-capacity-[a-z0-9-]{1,80}$/.test(s);
const signature=s=>sha([s.epoch,s.limit,s.total,s.count,s.last,s.dirty?'1':'0'].join('|'));
const seal=s=>JSON.stringify({...s,checksum:signature(s)});
const bucketValue=(epoch,at,bytes)=>bytes+':'+sha([epoch,at,bytes].join('|'));
function meterKeys(namespace){
 if(!namespaceOK(namespace))throw Error('INVALID_NAMESPACE');
 const p='research:{'+namespace+'}:incremental:';
 return {stateKey:p+'state',indexKey:p+'index',valuesKey:p+'values',permitPrefix:p+'permit:'};
}
function seedState(epoch,limit=MAX_TRANSFER,{last=0,entries=[]}={}){
 if(!epochOK(epoch)||!Number.isSafeInteger(limit)||limit<1||limit>MAX_TRANSFER)throw Error('INVALID_SEED');
 const total=entries.reduce((a,x)=>a+x[1],0);
 if(!Number.isSafeInteger(total)||total>limit||entries.length>43202)throw Error('INVALID_SEED');
 const s={version:2,epoch,limit,total,count:entries.length,last,dirty:false};
 return seal(s);
}
const SCRIPT=String.raw`
local function deny(code) return {'DENY',code} end
local function integer(n,a,b) return type(n)=='number' and n==math.floor(n) and n>=a and n<=b end
local function fmt(n) return string.format('%.0f',n) end
local op,epoch=ARGV[1],ARGV[2]
local limit,window,bucket=tonumber(ARGV[3]),tonumber(ARGV[4]),tonumber(ARGV[5])
local raw=redis.call('GET',KEYS[1])
if not raw then return deny('METER_MISSING') end
local ok,s=pcall(cjson.decode,raw)
if not ok or type(s)~='table' or s.version~=2 or s.epoch~=epoch or s.limit~=limit or s.dirty~=false then return deny('METER_INVALID') end
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local function sign(q)
 return redis.sha1hex(table.concat({q.epoch,fmt(q.limit),fmt(q.total),fmt(q.count),fmt(q.last),q.dirty and '1' or '0'},'|'))
end
if not integer(s.total,0,limit) or not integer(s.count,0,43202) or not integer(s.last,0,now) or s.checksum~=sign(s) or (s.count==0 and s.total~=0) or s.total<s.count then return deny('METER_INVALID') end
if redis.call('HGET',KEYS[3],'__epoch')~=epoch or tonumber(redis.call('ZSCORE',KEYS[2],'__epoch'))~=-1 or redis.call('ZCARD',KEYS[2])~=s.count+1 or redis.call('HLEN',KEYS[3])~=s.count+1 then return deny('METER_CORRUPT') end
local function value(k)
 local at=tonumber(k)
 if not integer(at,0,now) or at%bucket~=0 or fmt(at)~=k then return nil end
 local score=tonumber(redis.call('ZSCORE',KEYS[2],k))
 local encoded=redis.call('HGET',KEYS[3],k)
 if score~=at or not encoded then return nil end
 local n,h=string.match(encoded,'^(%d+):([0-9a-f]+)$')
 n=tonumber(n)
 if not integer(n,1,limit) or h~=redis.sha1hex(epoch..'|'..k..'|'..fmt(n)) then return nil end
 return n
end
local expired=redis.call('ZRANGEBYSCORE',KEYS[2],0,now-window-bucket,'LIMIT',0,256)
local removed=0
for _,k in ipairs(expired) do local n=value(k);if not n then return deny('METER_CORRUPT') end;removed=removed+n end
if removed>s.total or #expired>s.count then return deny('METER_CORRUPT') end
local current=fmt(math.floor(now/bucket)*bucket)
local old=0
local inHash=redis.call('HEXISTS',KEYS[3],current)==1
local inIndex=redis.call('ZSCORE',KEYS[2],current)~=false
if inHash~=inIndex then return deny('METER_CORRUPT') end
if inHash then old=value(current);if not old or old>s.total-removed then return deny('METER_CORRUPT') end end
local bytes,n=tonumber(ARGV[6]),tonumber(ARGV[7])
local decision='OK'
if op=='register' then
 if #KEYS~=4 or not integer(bytes,1,2100000) or not integer(n,1,15000) then return deny('PERMIT_INVALID') end
 if redis.call('EXISTS',KEYS[4])~=0 then return deny('PERMIT_EXISTS') end
elseif op=='debit' or op=='consume' then
 if not integer(bytes,1,limit) then return deny('METER_LIMIT') end
 if op=='consume' then
  if #KEYS~=4 or not integer(n,1,2100000) then return deny('PERMIT_INVALID') end
  local p=redis.call('GET',KEYS[4])
  local m=p and string.match(p,'^'..epoch..':(%d+)$')
  if not m or tonumber(m)<n or redis.call('PTTL',KEYS[4])<1 then return deny('PERMIT_INVALID') end
 end
 if s.total-removed+bytes>limit or (not inHash and s.count-#expired>=43202) then decision='METER_LIMIT' end
else return deny('INVALID_REQUEST') end
-- Unpruned expired buckets remain charged. Never reduce the total without
-- validating the corresponding individual records. Dirty marker survives errors.
local function persist(dirty)
 s.dirty=dirty;s.checksum=sign(s);redis.call('SET',KEYS[1],cjson.encode(s))
end
if decision~='OK' and #expired==0 then return deny(decision) end
persist(true)
for _,k in ipairs(expired) do redis.call('HDEL',KEYS[3],k);redis.call('ZREM',KEYS[2],k) end
s.total=s.total-removed;s.count=s.count-#expired
if decision=='OK' then
 if op=='register' then
  if not redis.call('SET',KEYS[4],epoch..':'..fmt(bytes),'PX',n,'NX') then error('PERMIT_WRITE_FAILED') end
 else
  local next=old+bytes
  redis.call('HSET',KEYS[3],current,fmt(next)..':'..redis.sha1hex(epoch..'|'..current..'|'..fmt(next)))
  if not inHash then redis.call('ZADD',KEYS[2],tonumber(current),current);s.count=s.count+1 end
  s.total=s.total+bytes
  if op=='consume' then redis.call('SET',KEYS[4],'used:'..epoch,'KEEPTTL') end
 end
end
s.last=now
if redis.call('ZCARD',KEYS[2])~=s.count+1 or redis.call('HLEN',KEYS[3])~=s.count+1 then error('METER_WRITE_CORRUPT') end
persist(false)
if decision~='OK' then return deny(decision) end
return {'OK'}
`;
function createIncrementalMeter(redis,namespace,limit=MAX_TRANSFER,epoch){
 if(typeof redis!=='function'||!epochOK(epoch)||!Number.isSafeInteger(limit)||limit<1||limit>MAX_TRANSFER)throw Error('INVALID_METER');
 const k=meterKeys(namespace);
 async function operation(op,bytes,permit,n){
  const keys=[k.stateKey,k.indexKey,k.valuesKey];
  if(permit!==null){
   if(typeof permit!=='string'||!/^[a-f0-9]{64}$/.test(permit))throw Error('INVALID_PERMIT');
   keys.push(k.permitPrefix+permit);
  }
  let out;try{out=await redis(['EVAL',SCRIPT,keys.length,...keys,op,epoch,limit,WINDOW,BUCKET,bytes,n])}catch{throw Error('METER_UNAVAILABLE')}
  if(!Array.isArray(out)||out[0]!=='OK')throw Error(Array.isArray(out)&&out[0]==='DENY'?out[1]:'METER_UNAVAILABLE');
 }
 return {...k,register:(permit,max,ttl)=>operation('register',max,permit,ttl),debit:bytes=>operation('debit',bytes,null,0),consume:(permit,bytes,n)=>operation('consume',bytes,permit,n)};
}
module.exports={createIncrementalMeter,meterKeys,seedState,bucketValue,signature,WINDOW,BUCKET,MAX_TRANSFER,SCRIPT};
