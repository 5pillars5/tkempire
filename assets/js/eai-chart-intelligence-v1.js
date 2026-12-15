/* Unified 15m chart research only. No orders or verified trade fills. */
(function(root){
'use strict';
const T=typeof module==='object'&&module.exports?require('./eai-tp15.js'):root.EAITP15;
const G=typeof module==='object'&&module.exports?require('./eai-gold-precision-v1.js'):root.EAIGoldPrecisionV1;
const M=typeof module==='object'&&module.exports?require('./eai-tp15-memory.js'):root.EAITP15Memory;
const STEP=T.STEP,MAX=600,MAX_CHARS=240000,VERSION=1,GOLD='GOLD_DUAL_ENTRY_4TP_V1',GENERAL='TP15_ATR_1R2R3R_V1';
const clone=x=>JSON.parse(JSON.stringify(x)),eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function strategy(pair,tf){return tf==='15m'&&T.PAIRS.includes(pair)?pair==='GOLD'?GOLD:GENERAL:null}
function key(pair){const a=strategy(pair,'15m');if(!a)throw Error('unsupported market');return 'empire.chart.evidence.v1.'+a+'.'+pair+'.15m'}
function evidence(d,p,now){return T.validate(d,p,now,true)}
function goldRecords(rows){const out=[];for(let i=G.WINDOW+1;i<rows.length;i++){const z=G.makeSetup(rows,i);if(z)out.push({...z,legs:G.replay(z,rows)})}return out}
function createGold(){
  let bars=[],records=[],retrieved=-Infinity,through=-Infinity,conflict=false,revision=0;
  function ingest(d,now){
    const v=evidence(d,'GOLD',now);if(!v||!v.closed.length||v.ts<=retrieved||v.through<through||conflict)return false;
    const incoming=v.closed,old=new Map(bars.map(k=>[k.t,k])),fresh=new Map(incoming.map(k=>[k.t,k]));
    if(bars.length){const lo=bars[0].t,hi=bars.at(-1).t,first=incoming[0].t,last=incoming.at(-1).t;
      if(!incoming.some(k=>old.has(k.t))||incoming.some(k=>old.has(k.t)?!eq(old.get(k.t),k):k.t>=lo&&k.t<=hi)||bars.some(k=>k.t>=first&&k.t<=last&&!fresh.has(k.t))){conflict=true;revision++;return false;}}
    for(const k of incoming)if(!old.has(k.t)&&(!bars.length||k.t>=bars[0].t))old.set(k.t,k);
    const next=[...old.values()].sort((a,b)=>a.t-b.t).slice(-MAX),nextRecords=goldRecords(next);
    for(const prior of records){const q=nextRecords.find(z=>z.id===prior.id);if(!q)continue;
      const {legs:a,...z}=prior,{legs:b,...w}=q;
      if(!eq(z,w)||a.some((l,i)=>l.hits.some(h=>!b[i].hits.some(k=>eq(k,h)))||(l.terminal&&!eq(l,b[i])))){conflict=true;revision++;return false;}}
    bars=next;records=nextRecords;retrieved=v.ts;through=bars.at(-1).t;revision++;return true;
  }
  function checkpoint(){return clone({schema:1,algorithm:GOLD,source:'HL_CANDLE_IDENTITY_V1',pair:'GOLD',retrieved,through,conflict,bars,records})}
  function restore(s){
    if(revision||!s||s.schema!==1||s.algorithm!==GOLD||s.source!=='HL_CANDLE_IDENTITY_V1'||s.pair!=='GOLD'||typeof s.conflict!=='boolean'||!Number.isSafeInteger(s.retrieved)||!Number.isSafeInteger(s.through)||!Array.isArray(s.bars)||!s.bars.length||s.bars.length>MAX||!Array.isArray(s.records)||s.records.length>MAX)throw Error('invalid gold checkpoint');
    const b=s.bars;if(b.some((k,i)=>!G.valid(k)||(i&&k.t<=b[i-1].t)||k.t+STEP+5000>s.retrieved)||s.through!==b.at(-1).t||!eq(goldRecords(b),s.records))throw Error('invalid gold evidence');
    bars=clone(b);records=clone(s.records);retrieved=s.retrieved;through=s.through;conflict=s.conflict;revision++;return true;
  }
  return {ingest,checkpoint,restore,view:()=>({records:clone(records),retrieved,through,conflict,revision}),fresh:now=>!conflict&&now>=retrieved-5000&&now-retrieved<=120000&&G.studyOpen(now)&&T.confirmedFresh('GOLD',through,now)};
}
function tracker(pair){return strategy(pair,'15m')===GOLD?createGold():T.createTracker(pair,{strictSource:true})}
function pack(pair,seq,cp){if(!Number.isSafeInteger(seq)||seq<1)throw Error('invalid sequence');const body=JSON.stringify({version:VERSION,pair,algorithm:strategy(pair,'15m'),interval:'15m',seq,cp});const raw=JSON.stringify({body,checksum:M.checksum(body)});if(raw.length>MAX_CHARS)throw Error('capacity');return raw}
function unpack(pair,raw){if(typeof raw!=='string'||raw.length>MAX_CHARS)throw Error('invalid memory');const e=JSON.parse(raw);if(!e||typeof e.body!=='string'||M.checksum(e.body)!==e.checksum)throw Error('checksum');const x=JSON.parse(e.body);if(x.version!==VERSION||x.pair!==pair||x.algorithm!==strategy(pair,'15m')||x.interval!=='15m'||!Number.isSafeInteger(x.seq)||x.seq<1)throw Error('identity');const tr=tracker(pair);tr.restore(x.cp);return {tr,seq:x.seq}}
function open(pair,env){
  const k=key(pair);let tr=tracker(pair),storage,locks,raw=null,seq=0,status='ready',history='NEW_EPOCH',observed=false,revision=0;
  const fail=s=>{status=s;observed=false;revision++;return false};
  function read(){const next=storage.getItem(k);if(next===raw)return;if(next===null)throw Error('deleted');const p=unpack(pair,next);if(p.seq<=seq)throw Error('rollback');tr=p.tr;seq=p.seq;raw=next;history='HISTORY_UNVERIFIED';observed=false;revision++}
  try{storage=env.localStorage;locks=env.navigator&&env.navigator.locks;if(!storage||!locks||typeof locks.request!=='function')throw Error('unavailable');read()}catch(e){fail(storage&&locks?'corrupt-or-rollback':'unavailable')}
  function invalidate(){if(observed){observed=false;revision++}}
  function ingest(d,now,owns=()=>true){
    if(status!=='ready'||!owns())return Promise.resolve(false);
    return Promise.resolve().then(()=>locks.request(k,{mode:'exclusive'},()=>{
      if(status!=='ready'||!owns())return false;
      try{read()}catch(e){return fail('corrupt-or-rollback')}
      if(tr.view().conflict)return fail('source-conflict');
      const q=tracker(pair);if(seq)q.restore(tr.checkpoint());
      const ok=q.ingest(d,now);if(!ok&&!q.view().conflict){invalidate();return false}
      if(!owns())return false;
      try{const next=pack(pair,seq+1,q.checkpoint());unpack(pair,next);if(storage.getItem(k)!==raw)return fail('corrupt-or-rollback');storage.setItem(k,next);if(storage.getItem(k)!==next)return fail('write-unverified');tr=q;raw=next;seq++;revision++;if(!ok)return fail('source-conflict');observed=q.fresh(now);return true}catch(e){return fail('write-failed')}
    })).catch(()=>fail('lock-failed'))
  }
  function coherent(){try{if(status==='ready'&&storage.getItem(k)!==raw)invalidate()}catch(e){fail('corrupt-or-rollback')}return status==='ready'&&observed}
  function fresh(now){return coherent()&&tr.fresh(now)}
  function view(){const usable=coherent(),v=tr.view();return {...v,records:usable&&!v.conflict?clone(v.records):[],memoryStatus:status,historyStatus:history,memorySequence:seq,revision,continuityVerified:false}}
  function goldResult(now){const v=view();if(pair!=='GOLD')return {status:'UNAVAILABLE'};if(status!=='ready')return {status:status.toUpperCase().replace(/-/g,'_')};if(!fresh(now))return {status:'UNAVAILABLE'};const r=v.records.filter(z=>v.through-z.t<=G.LIFE*STEP).at(-1);if(!r)return {status:'NO_SETUP',asOf:v.retrieved,historyStatus:history};const {legs,...setup}=r;return {status:'READY',asOf:v.retrieved,setup,legs,historyStatus:history}}
  return {ingest,invalidate,view,fresh,goldResult}
}
function ownership(){let epoch=0,seq=0,latest=0;return {reset(){epoch++;latest=0},begin(pair,tf){const token=Object.freeze({epoch,seq:++seq,pair,tf});latest=token.seq;return token},owns(x,pair,tf){return !!x&&x.epoch===epoch&&x.seq===latest&&x.pair===pair&&x.tf===tf}}}
const api={STEP,MAX,MAX_CHARS,GOLD,GENERAL,strategy,key,evidence,createGold,tracker,pack,unpack,open,ownership};
if(typeof module==='object'&&module.exports)module.exports=api;else root.EAIChartIntelligenceV1=api;
})(typeof window!=='undefined'?window:globalThis);
