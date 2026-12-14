'use strict';
// Research-only provider adapter; the existing public API binding is untouched.
const {createHash}=require('node:crypto');
const {SCRIPT,DEFAULT,initialState}=require('./atomic-capacity.cjs');
const {encodeCommand}=require('./provider-envelope.cjs');
const {createIntegratedBudget,OVERHEAD,CONTROL_REPLY}=require('./wallet-api-integration.cjs');
const {createIncrementalMeter}=require('./incremental-meter.cjs');
const TIERS=Object.freeze([16384,65536,524288,2100000]);
const epochOK=x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function once(s,a,b){if(s.split(a).length!==2)throw Error('CAPACITY_SCRIPT_DRIFT');return s.replace(a,()=>b)}
// The original capacity-side ledger and integrity checks remain; only read
// response bounding and explicit generation fencing are added to its script.
let BOUNDED_SCRIPT=once(SCRIPT,"local p=s.policy","if s.epoch~=ARGV[#ARGV] then return deny('EPOCH_MISMATCH') end\nlocal p=s.policy");
BOUNDED_SCRIPT=once(BOUNDED_SCRIPT,"elseif op=='read' then\n if not r or r.n==0 then","elseif op=='read' then\n local bound=tonumber(ARGV[10]);if not integer(bound,1,maxPayload) then return deny('INVALID_REQUEST') end\n if not r or r.n==0 then");
BOUNDED_SCRIPT=once(BOUNDED_SCRIPT," if not debit(6*r.n+8192) then return deny('BANDWIDTH') end"," if #payload>bound then\n  if not debit(8192) then return deny('BANDWIDTH') end\n  persist();return {'SIZE',string.format('%.0f',#payload)}\n end\n if not debit(6*r.n+8192) then return deny('BANDWIDTH') end");
function providerSeed(epoch,limits=DEFAULT){
 if(!epochOK(epoch))throw Error('INVALID_EPOCH');
 return JSON.stringify({...JSON.parse(initialState(limits)),epoch});
}
function createBoundedProvider({meter,sendOnce,epoch,maxPayload=DEFAULT.maxPayload,permitMs=DEFAULT.lease,onMeasurement=()=>{}}){
 if(!epochOK(epoch)||typeof sendOnce!=='function'||!meter||!Number.isSafeInteger(maxPayload)||maxPayload<1||maxPayload>DEFAULT.maxPayload||!Number.isSafeInteger(permitMs)||permitMs<1||permitMs>15000)throw Error('INVALID_PROVIDER');
 const tier=n=>Math.min(maxPayload,TIERS.find(x=>x>=n)??maxPayload);
 return async args=>{
  if(args[0]!=='EVAL'||args[1]!==SCRIPT||Number(args[2])!==2)throw Error('UNAPPROVED_COMMAND');
  const op=args[5],cacheKey=args[4],tail=args.slice(14),counts={read:0,reserve:2,publish:3};
  if(!Object.hasOwn(counts,op)||tail.length!==counts[op]||typeof cacheKey!=='string')throw Error('UNAPPROVED_COMMAND');
  async function perform(bound){
   const started=performance.now(),cmd=[...args];cmd[1]=BOUNDED_SCRIPT;
   if(op==='read')cmd.push(bound);
   cmd.push(epoch);
   const req=encodeCommand(cmd),replyLimit=op==='read'?6*bound+8192:CONTROL_REPLY;
   const reserved=req.bytes+replyLimit+OVERHEAD;
   if(op==='publish'){
    const [owner,payload,ttl]=tail,n=typeof payload==='string'?Buffer.byteLength(payload):0;
    if(typeof owner!=='string'||owner.length!==36||!n||n>maxPayload||!Number.isSafeInteger(ttl)||ttl<1000||ttl>3600000)throw Error('PERMIT_INVALID');
    await meter.consume(digest([cacheKey,owner]),reserved,n);
   }else await meter.debit(reserved);
   const raw=await sendOnce(req.body,replyLimit);
   if(typeof raw!=='string'||Buffer.byteLength(raw)>replyLimit)throw Error('PROVIDER_RESPONSE_LIMIT');
   let j;try{j=JSON.parse(raw)}catch{throw Error('PROVIDER_RESPONSE_INVALID')}
   if(!j||j.error||!Array.isArray(j.result))throw Error('PROVIDER_RESPONSE_INVALID');
   const r=j.result;
   if(op==='reserve'&&r[0]==='OK'){
    const [n,owner]=tail;
    if(r.length!==2||r[1]!==owner||!Number.isSafeInteger(n)||n<1||n>maxPayload)throw Error('PROVIDER_RESPONSE_INVALID');
    const remaining=permitMs-Math.ceil(performance.now()-started);
    if(remaining<1)throw Error('PERMIT_EXPIRED');
    await meter.register(digest([cacheKey,owner]),n,remaining);
   }
   if(op==='read'&&r[0]==='HIT'&&(r.length!==2||typeof r[1]!=='string'||Buffer.byteLength(r[1])>bound))throw Error('PROVIDER_RESPONSE_LIMIT');
   onMeasurement({op,bound:bound??null,requestBytes:req.bytes,responseBytes:Buffer.byteLength(raw),reserved,result:r[0]});
   return r;
  }
  if(op!=='read')return perform(null);
  const first=tier(16384),r=await perform(first);
  if(r[0]!=='SIZE')return r;
  const n=Number(r[1]);
  if(r.length!==2||typeof r[1]!=='string'||String(n)!==r[1]||!Number.isSafeInteger(n)||n<=first||n>maxPayload)throw Error('INVALID_SIZE_RESPONSE');
  const next=tier(n);if(next<=first)throw Error('INVALID_SIZE_RESPONSE');
  const second=await perform(next);
  if(second[0]==='SIZE')throw Error('SIZE_CHANGED'); // one escalation only; never unbounded retry
  return second;
 };
}
function createSizeAwareBudget({epoch,onMeasurement,...opts}){
 if(!epochOK(epoch))throw Error('INVALID_EPOCH');
 return createIntegratedBudget({...opts,meterFactory:(r,n,l)=>createIncrementalMeter(r,n,l,epoch),providerFactory:p=>createBoundedProvider({...p,epoch,onMeasurement})});
}
module.exports={createBoundedProvider,createSizeAwareBudget,providerSeed,TIERS,BOUNDED_SCRIPT};
