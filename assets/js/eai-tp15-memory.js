/* TP15 browser-local research memory V1. No network, credentials or orders.
 * One atomic, bounded localStorage value per market, serialized by Web Locks.
 * Checksum detects accidental corruption only; it is not cryptographic authentication.
 * Missing storage/lock support, corruption, rollback or write failure fail closed.
 */
(function(root){
'use strict';
const T=typeof module==='object'&&module.exports?require('./eai-tp15.js'):root.EAITP15;
const VERSION=1,MAX_CHARS=240000,PREFIX='empire.tp15.memory.v1.';
function key(pair){if(!T.PAIRS.includes(pair))throw Error('unsupported market');return PREFIX+pair}
function checksum(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return (h>>>0).toString(16).padStart(8,'0')}
function pack(pair,sequence,checkpoint){
  if(!Number.isSafeInteger(sequence)||sequence<1)throw Error('invalid memory sequence');
  const body=JSON.stringify({version:VERSION,pair,sequence,checkpoint});
  const raw=JSON.stringify({body,checksum:checksum(body)});
  if(raw.length>MAX_CHARS)throw Error('memory capacity exceeded');
  return raw;
}
function unpack(pair,raw){
  if(typeof raw!=='string'||raw.length>MAX_CHARS)throw Error('invalid memory size');
  const e=JSON.parse(raw);
  if(!e||typeof e.body!=='string'||checksum(e.body)!==e.checksum)throw Error('memory checksum mismatch');
  const d=JSON.parse(e.body);
  if(!d||d.version!==VERSION||d.pair!==pair||!Number.isSafeInteger(d.sequence)||d.sequence<1)throw Error('memory version or identity mismatch');
  const tracker=T.createTracker(pair,{strictSource:true});
  tracker.restore(d.checkpoint);
  return {sequence:d.sequence,tracker};
}
function wrap(pair,empty,env){
  const k=key(pair);
  let storage,locks,tracker=empty,sequence=0,lastRaw=null,revision=0,status='ready';
  const fail=s=>{status=s;revision++;return false};
  function read(){
    const raw=storage.getItem(k);
    if(raw===lastRaw)return;
    if(raw===null){if(sequence)throw Error('memory missing after prior read');return;}
    const d=unpack(pair,raw);
    if(d.sequence<=sequence)throw Error('memory rollback or fork');
    tracker=d.tracker;sequence=d.sequence;lastRaw=raw;revision++;
  }
  try{
    storage=env.localStorage;locks=env.navigator&&env.navigator.locks;
    if(!storage||typeof storage.getItem!=='function'||typeof storage.setItem!=='function'||!locks||typeof locks.request!=='function')throw Error('storage or lock unavailable');
    read();
  }catch(e){fail(storage&&locks?'corrupt-or-unreadable':'unavailable')}
  function ingest(d,now){
    if(status!=='ready')return Promise.resolve(false);
    return Promise.resolve().then(()=>locks.request(k,{mode:'exclusive'},()=>{
      if(status!=='ready')return false;
      try{read()}catch(e){return fail('corrupt-or-rollback')}
      if(tracker.view().conflict)return false;
      // Mutate only an isolated candidate; expose it after atomic write + readback.
      const candidate=T.createTracker(pair,{strictSource:true});
      if(sequence)candidate.restore(tracker.checkpoint());
      const ok=candidate.ingest(d,now);
      if(!ok&&!candidate.view().conflict)return false;
      let raw;
      try{
        raw=pack(pair,sequence+1,candidate.checkpoint());
        unpack(pair,raw);
        if(storage.getItem(k)!==lastRaw)return fail('corrupt-or-rollback');
        storage.setItem(k,raw);
        if(storage.getItem(k)!==raw)return fail('write-unverified');
      }catch(e){return fail('write-failed')}
      tracker=candidate;sequence++;lastRaw=raw;revision++;
      return ok;
    })).catch(()=>fail('lock-failed'));
  }
  return {ingest,view:()=>{const v=tracker.view();return {...v,revision,memoryStatus:status,memorySequence:sequence,records:status==='ready'?v.records:[]}},fresh:now=>status==='ready'&&tracker.fresh(now)};
}
function unavailable(empty){return {ingest:()=>Promise.resolve(false),view:()=>({...empty.view(),records:[],memoryStatus:'unavailable',memorySequence:0}),fresh:()=>false}}
const api={VERSION,MAX_CHARS,key,checksum,pack,unpack,wrap,unavailable};
if(typeof module==='object'&&module.exports)module.exports=api;else root.EAITP15Memory=api;
})(typeof window!=='undefined'?window:globalThis);
