/* 15m chart-only TP study. Never consumes mutable display candles or submits orders.
 * Source snapshots are validated, closed rows frozen for this page session, and
 * outcomes stop at missing eligible candles. FX weekend rows are never evidence.
 * Browser-local memory wraps this tracker with a validated, versioned checkpoint.
 * The pure tracker remains independent of storage and all execution code.
 */
(function(root){
'use strict';
const S=typeof module==='object'&&module.exports?require('./eai-setups.js'):root.EAISetups;
const STEP=900000, MAX=600, AGE=120000, GRACE=5000;
const PAIRS=['BTC','ETH','SOL','XRP','GOLD','EUR','JPY'];
const fx=p=>p==='EUR'||p==='JPY';
const sourceSymbol=p=>['GOLD','EUR','JPY'].includes(p)?'xyz:'+p:p;
const open=(p,t)=>!fx(p)||!S.fxClosed(t);
// Fresh receipt alone is not current evidence. Allow one withheld newest row and
// the closure grace, but never promote an old confirmed horizon.
function confirmedFresh(p,through,now){
  return PAIRS.includes(p)&&Number.isSafeInteger(through)&&through>=0&&through%STEP===0&&Number.isFinite(now)&&now>=through+STEP+GRACE&&now-through<=2*STEP+GRACE&&open(p,now);
}
function nextOpen(p,t){
  do{t+=STEP;}while(!open(p,t));
  return t;
}
function validate(d,p,now,strictSource=false){
  if(!PAIRS.includes(p)||!d||d.schema_version!==1||d.status!=='ok'||d.source!=='HYPERLIQUID_PERP_CANDLES'||d.coin!==p||d.interval!=='15m'||d.step_ms!==STEP||!Array.isArray(d.candles)||d.candles.length<2||d.candles.length>300)return null;
  const ts=Date.parse(d.retrieved_at);
  if(!Number.isFinite(now)||!Number.isFinite(ts)||ts>now+5000||now-ts>AGE)return null;
  // Strict browser mode requires an independently checked source envelope and
  // raw candle identity. Legacy fixtures use the original unverified contract only.
  const cutoff=strictSource?d.source_cutoff_ms:ts;
  if(strictSource&&(d.provenance!=='HL_CANDLE_IDENTITY_V1'||!Number.isSafeInteger(cutoff)||cutoff<ts-10000||cutoff>ts))return null;
  let prev=-Infinity;const closed=[];
  for(let i=0;i<d.candles.length;i++){
    const k=d.candles[i];
    if(!k||!Number.isSafeInteger(k.t)||k.t<0||k.t%STEP||k.t<=prev||k.t>ts||![k.o,k.h,k.l,k.c].every(v=>Number.isFinite(v)&&v>0)||k.h<Math.max(k.o,k.c,k.l)||k.l>Math.min(k.o,k.c))return null;
    if(strictSource&&(k.s!==sourceSymbol(p)||k.i!=='15m'||k.T!==k.t+STEP-1||k.t>cutoff||!Number.isFinite(k.v)||k.v<0||k.v>1e13||[k.o,k.h,k.l,k.c].some(v=>v>1e9)))return null;
    prev=k.t;
    // The newest source row is never confirmed, even if its timestamp looks old.
    if(i<d.candles.length-1&&k.t+STEP+(strictSource?5000:0)<=cutoff&&k.t+STEP+(strictSource?5000:0)<=now&&open(p,k.t))closed.push({t:k.t,o:k.o,h:k.h,l:k.l,c:k.c});
  }
  return {ts,closed,through:strictSource?(closed.at(-1)?.t??-Infinity):Math.floor(Math.min(cutoff,now)/STEP)*STEP-STEP};
}
function outcome(z,rows,p,through=-Infinity){
  const hits=[];let stopped=null,gap=false,expected=nextOpen(p,z.t);
  for(const k of rows){
    if(k.t<=z.t||!open(p,k.t))continue;
    if(k.t!==expected){gap=true;break;}
    const buy=z.side==='BUY';
    if(buy?k.l<=z.stop:k.h>=z.stop){stopped={t:k.t};break;}
    for(let q=hits.length;q<3;q++){
      if(buy?k.h>=z.targets[q]:k.l<=z.targets[q])hits.push({n:q+1,t:k.t});else break;
    }
    if(hits.length===3)break;
    expected=nextOpen(p,k.t);
  }
  if(!stopped&&hits.length<3&&expected<=through)gap=true;
  const status=stopped?(hits.length?'stopped after TP'+hits.length:'stopped'):hits.length===3?'TP3 reached':gap?'unresolved data gap':hits.length?'TP'+hits.length+' reached':'open';
  return {hits,stopped,gap,status};
}
function createTracker(p,{strictSource=false}={}){
  if(!PAIRS.includes(p))throw Error('unsupported chart pair');
  const bars=new Map(),fixed=new Map();
  let retrieved=-Infinity,watermark=-Infinity,through=-Infinity,revision=0,records=[],conflict=false;
  function ingest(d,now){
    const v=validate(d,p,now,strictSource);
    if(!v||v.ts<=retrieved||conflict||(strictSource&&(!v.closed.length||v.through<through)))return false;
    if(strictSource&&bars.size){const incoming=new Map(v.closed.map(k=>[k.t,k])),prior=[...bars.keys()].sort((a,b)=>a-b),lo=prior[0],hi=prior.at(-1),first=v.closed[0].t,last=v.closed.at(-1).t;
      if(!v.closed.some(k=>bars.has(k.t))||v.closed.some(k=>k.t>=lo&&k.t<=hi&&!bars.has(k.t))||prior.some(t=>t>=first&&t<=last&&!incoming.has(t))){conflict=true;revision++;return false;}
      v.closed=v.closed.filter(k=>k.t>=lo);}
    for(const k of v.closed){
      const old=bars.get(k.t);
      if(old&&['o','h','l','c'].some(a=>old[a]!==k[a])){conflict=true;revision++;return false;}
    }
    for(const k of v.closed)if(!bars.has(k.t))bars.set(k.t,k);
    retrieved=v.ts;through=Math.max(through,v.through);
    const rows=[...bars.values()].sort((a,b)=>a.t-b.t);
    // Only contiguous eligible sessions can form a setup; the final sentinel is
    // never read by computeSetups, which otherwise reserves the last row as live.
    let run=[];
    function finish(){
      if(!run.length)return;
      const series=run.concat(run.at(-1));
      for(const z of S.computeSetups(series,fx(p)?{minTol:.00005}:undefined)){
        if(z.t<=watermark||fixed.has(z.t))continue;
        const q=S.withTargets(z,series);
        if(!q.targets||![q.entry,q.stop,...q.targets].every(x=>Number.isFinite(x)&&x>0))continue;
        fixed.set(z.t,{...q,targets:q.targets.slice(),grade:'standard'});
      }
    }
    for(const k of rows){
      if(run.length&&nextOpen(p,run.at(-1).t)!==k.t){finish();run=[];}
      run.push(k);
    }
    finish();
    if(rows.length)watermark=Math.max(watermark,rows.at(-1).t);
    const keep=rows.slice(-MAX),floor=keep[0]?.t??Infinity;
    for(const k of rows)if(k.t<floor)bars.delete(k.t);
    for(const [t] of fixed)if(t<floor)fixed.delete(t);
    records=[...fixed.values()].sort((a,b)=>a.t-b.t).map(z=>({...z,targets:z.targets.slice(),outcome:outcome(z,keep,p,through)}));
    revision++;return true;
  }
  // Checkpoint data is a bounded browser research cache, not a signed trade ledger.
  function checkpoint(){
    return JSON.parse(JSON.stringify({schema:1,algorithm:'TP15_ATR_1R2R3R_V1',source:strictSource?'HL_CANDLE_IDENTITY_V1':'LEGACY_FIXTURE',pair:p,retrieved:Number.isFinite(retrieved)?retrieved:null,watermark:Number.isFinite(watermark)?watermark:null,through:Number.isFinite(through)?through:null,conflict,bars:[...bars.values()].sort((a,b)=>a.t-b.t),records}));
  }
  function restore(state){
    const bad=()=>{throw Error('invalid TP checkpoint')};
    if(bars.size||fixed.size||revision||!state||state.schema!==1||state.algorithm!=='TP15_ATR_1R2R3R_V1'||state.source!==(strictSource?'HL_CANDLE_IDENTITY_V1':'LEGACY_FIXTURE')||state.pair!==p||typeof state.conflict!=='boolean'||!Array.isArray(state.bars)||state.bars.length>MAX||!Array.isArray(state.records)||state.records.length>MAX)bad();
    const validT=t=>Number.isSafeInteger(t)&&t>=0&&t%STEP===0;
    const pos=v=>Number.isFinite(v)&&v>0;
    const eq=(x,y)=>Math.abs(x-y)<=Math.max(Math.abs(x),Math.abs(y),1e-12)*1e-12;
    const rs=state.retrieved,wm=state.watermark,th=state.through;
    if(!Number.isSafeInteger(rs)||rs<0||!Number.isSafeInteger(th)||th%STEP||th+STEP>rs||!(wm===null||validT(wm)&&wm<=th)||(!state.bars.length)!==(wm===null))bad();
    let last=-1;const bm=new Map();
    for(const k of state.bars){if(!k||!validT(k.t)||k.t<=last||k.t>th||!open(p,k.t)||![k.o,k.h,k.l,k.c].every(pos)||k.h<Math.max(k.o,k.c,k.l)||k.l>Math.min(k.o,k.c))bad();last=k.t;bm.set(k.t,{t:k.t,o:k.o,h:k.h,l:k.l,c:k.c});}
    if(state.bars.length&&last!==wm)bad();
    if(strictSource&&(wm===null||th!==wm||th+STEP+GRACE>rs))bad();
    last=-1;const zs=[];
    for(const r of state.records){
      if(!r||!validT(r.t)||r.t<=last||!bm.has(r.t)||!['BUY','SELL'].includes(r.side)||!['support bounce','breakout','resistance rejection','breakdown'].includes(r.kind)||r.grade!=='standard'||!Number.isSafeInteger(r.i)||r.i<0||r.i>MAX+300||!Number.isSafeInteger(r.touches)||r.touches<2||r.touches>MAX*3||![r.level,r.price,r.atr,r.risk,r.entry,r.stop].every(pos)||!Array.isArray(r.targets)||r.targets.length!==3||!r.targets.every(pos))bad();
      const d=r.side==='BUY'?1:-1,raw=d===1?r.entry-(r.level-.5*r.atr):(r.level+.5*r.atr)-r.entry;
      const risk=Math.min(2*r.atr,Math.max(.5*r.atr,raw));
      if(!eq(r.price,r.entry)||!eq(bm.get(r.t).c,r.entry)||!eq(r.risk,risk)||!eq(r.stop,r.entry-d*r.risk)||r.targets.some((v,i)=>!eq(v,r.entry+d*r.risk*(i+1))))bad();
      const z={i:r.i,t:r.t,side:r.side,kind:r.kind,level:r.level,touches:r.touches,price:r.price,atr:r.atr,risk:r.risk,entry:r.entry,stop:r.stop,targets:r.targets.slice(),grade:r.grade};
      const o=outcome(z,[...bm.values()],p,th);
      if(JSON.stringify(o)!==JSON.stringify(r.outcome))bad();
      zs.push({...z,outcome:o});last=r.t;
    }
    for(const [t,k] of bm)bars.set(t,k);
    for(const {outcome:ignored,...z} of zs)fixed.set(z.t,z);
    retrieved=rs;watermark=wm===null?-Infinity:wm;through=th;conflict=state.conflict;records=zs;revision++;
    return true;
  }
  return {ingest,checkpoint,restore,view:()=>({revision,records,conflict,retrieved}),fresh:now=>!conflict&&now-retrieved<=AGE&&now>=retrieved-GRACE&&(!strictSource||confirmedFresh(p,through,now))};
}
function mapToChart(records,candles){
  const at=new Map(candles.map((k,i)=>[k.t,i]));
  return records.filter(z=>at.has(z.t)||z.outcome.hits.some(h=>at.has(h.t))||(z.outcome.stopped&&at.has(z.outcome.stopped.t))).map(z=>({...z,i:at.get(z.t)??-1,outcome:{...z.outcome,hits:z.outcome.hits.map(h=>({...h,i:at.get(h.t)})),stopped:z.outcome.stopped?{...z.outcome.stopped,i:at.get(z.outcome.stopped.t)}:null}}));
}
const api={STEP,PAIRS,validate,outcome,nextOpen,confirmedFresh,createTracker,mapToChart};
if(typeof module==='object'&&module.exports)module.exports=api;
else root.EAITP15=api;
})(typeof window!=='undefined'?window:globalThis);
