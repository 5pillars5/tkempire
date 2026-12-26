'use strict';
// Read-only, fixed official-source acquisition and replayable publication contract.
// A checksum proves consistency, not the identity of the publisher.
const C=require('./capital-intelligence-core');
const assert=(v,m)=>{if(!v)throw Error(m);};
const MAX=4_000_000;
function verifyCapture(c){
 assert(c&&Object.hasOwn(C.SOURCES,c.source),'CAPTURE_SOURCE');C.stamp(c.ingested_at);
 assert(Array.isArray(c.observations),'CAPTURE_OBSERVATIONS');
 if(c.status==='ok'){
  assert(typeof c.raw==='string'&&c.raw.length<=MAX&&C.sha(c.raw)===c.evidence_sha256,'CAPTURE_HASH');
  const replay=C.parse(c.source,c.raw,c.ingested_at);
  assert(replay.length>0&&JSON.stringify(replay)===JSON.stringify(c.observations),'CAPTURE_REPLAY');
 }else assert(c.status==='unavailable'&&c.evidence_sha256===null&&c.observations.length===0&&!Object.hasOwn(c,'raw'),'CAPTURE_FAILURE');
 return c;
}
async function boundedBody(r){
 if(!r.body||typeof r.body.getReader!=='function')throw Error('BODY_REQUIRED');
 const reader=r.body.getReader();let n=0;const parts=[];
 try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>MAX)throw Error('BODY_LIMIT');parts.push(Buffer.from(value));}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 return Buffer.concat(parts).toString('utf8');
}
async function captureSources(fetcher=fetch,clock=()=>new Date().toISOString()){
 return Promise.all(Object.entries(C.SOURCES).map(async ([source,cfg])=>{
  try{
   const r=await fetcher(cfg.url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(12000),headers:{accept:source==='h8'?'text/html':'application/json'}});
   if(!r.ok)throw Error('HTTP');const raw=await boundedBody(r);const ingested_at=clock();
   return verifyCapture({source,ingested_at,status:'ok',raw,evidence_sha256:C.sha(raw),observations:C.parse(source,raw,ingested_at)});
  }catch{return {source,ingested_at:clock(),status:'unavailable',evidence_sha256:null,observations:[]};}
 }));
}
function seal(captures,asOf){
 const cut=C.stamp(asOf),latest=new Map();
 for(const c of captures){verifyCapture(c);const t=C.stamp(c.ingested_at);
  if(t>cut)continue;const old=latest.get(c.source);
  if(old&&old.ingested_at===c.ingested_at&&JSON.stringify(old)!==JSON.stringify(c))throw Error('CAPTURE_CONFLICT');
  if(!old||old.ingested_at<c.ingested_at)latest.set(c.source,c);
 }
 const payload={schema_version:1,kind:'CAPITAL_PUBLICATION_EVIDENCE',created_at:asOf,captures:[...latest.values()].sort((a,b)=>a.source.localeCompare(b.source))};
 return {...payload,publication_sha256:C.sha(JSON.stringify(payload))};
}
function verify(bundle,now){
 assert(bundle&&bundle.schema_version===1&&bundle.kind==='CAPITAL_PUBLICATION_EVIDENCE','PUBLICATION_SCHEMA');
 const {publication_sha256,...payload}=bundle;
 assert(C.sha(JSON.stringify(payload))===publication_sha256,'PUBLICATION_HASH');
 assert(C.stamp(bundle.created_at)<=C.stamp(now),'PUBLICATION_FUTURE');
 assert(Array.isArray(bundle.captures)&&bundle.captures.length<=Object.keys(C.SOURCES).length,'PUBLICATION_SIZE');
 const unique=new Set();
 for(const c of bundle.captures){verifyCapture(c);assert(!unique.has(c.source)&&C.stamp(c.ingested_at)<=C.stamp(bundle.created_at),'PUBLICATION_CAPTURE');unique.add(c.source);}
 return {...C.project(bundle.captures,now),publication_sha256,publication_created_at:bundle.created_at};
}
module.exports={verifyCapture,captureSources,seal,verify};
