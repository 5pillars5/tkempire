'use strict';
// Private injected protocol only: no routes, credentials, key files or provisioning.
const crypto=require('node:crypto'),j=require('./imperian-reconciliation-journal');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,HASH=/^[0-9a-f]{64}$/;
const SOURCES=j.SOURCES,EMPTY={revision:'0',hash:j.ZERO};
const fail=(ok,code)=>{if(!ok)throw Error(code);};
function exact(o,keys){fail(o&&typeof o==='object'&&!Array.isArray(o),'CP_FIELDS');const a=Object.keys(o).sort(),b=keys.slice().sort();fail(a.length===b.length&&a.every((k,i)=>k===b[i]),'CP_FIELDS');}
function integer(s){fail(typeof s==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<=9223372036854775807n,'CP_INTEGER');return BigInt(s);}
function time(s){fail(typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s,'CP_TIME');return Date.parse(s);}
const hash=s=>crypto.createHash('sha256').update(s,'utf8').digest('hex');
function equal(a,b){fail(j.canonical(a)===j.canonical(b),'CP_CONFLICT');}
function signature(value){fail(typeof value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(value)&&Buffer.from(value,'base64url').toString('base64url')===value,'CP_SIGNATURE');return Buffer.from(value,'base64url');}
function pin(ring,id,at,live){
 fail(ring&&typeof ring.active_key_id==='string'&&ring.keys&&Object.hasOwn(ring.keys,id),'CP_UNKNOWN_KEY');const p=ring.keys[id];
 exact(p,['issuer_id','public_key','status','valid_from','valid_until']);fail(typeof p.issuer_id==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(p.issuer_id),'CP_KEY_IDENTITY');
 fail(['ACTIVE','RETIRED'].includes(p.status),'CP_REVOKED_KEY');
 fail(time(p.valid_from)<=at&&at<time(p.valid_until),'CP_KEY_TIME');
 if(live)fail(id===ring.active_key_id&&p.status==='ACTIVE','CP_KEY_NOT_ACTIVE');
 const key=crypto.createPublicKey(p.public_key);fail(key.asymmetricKeyType==='ed25519','CP_KEY_ALGORITHM');return {...p,key};
}
function trustKeys(trust,now){exact(trust,['stream_id','epoch','issuer','sources']);fail(UUID.test(trust.stream_id)&&UUID.test(trust.epoch)&&Number.isSafeInteger(now),'CP_TRUST');exact(trust.sources,SOURCES);
 const pins=[pin(trust.issuer,trust.issuer.active_key_id,now,true),...SOURCES.map(s=>pin(trust.sources[s],trust.sources[s].active_key_id,now,true))];
 fail(new Set(pins.map(p=>p.key.export({type:'spki',format:'der'}).toString('hex'))).size===5,'CP_KEYS_MUST_BE_SEPARATE');return pins[0];
}
function facts(a){return {revision:a.revision,cursor:a.cursor,event_count:a.event_count,events_sha256:a.events_sha256};}
function coverage(f){return f.revision+':'+hash(j.canonical(f));}
function forward(previous,current){for(const s of SOURCES){const p=previous?.[s],c=current[s];if(p){fail(integer(c.revision)>=integer(p.revision),'CP_SOURCE_REGRESSION');if(c.revision===p.revision)equal(c,p);}}}
function verifySource(report,trust,nonce,now,live){exact(report,['attestation','signature']);const a=report.attestation;
 exact(a,['schema_version','stream_id','epoch','source','authority_id','key_id','request_nonce','revision','cursor','event_count','events_sha256','issued_at','expires_at']);
 fail(a.schema_version==='1'&&a.stream_id===trust.stream_id&&a.epoch===trust.epoch&&SOURCES.includes(a.source)&&a.request_nonce===nonce,'CP_SOURCE_IDENTITY');
 integer(a.revision);integer(a.event_count);fail(typeof a.cursor==='string'&&a.cursor.length>0&&a.cursor.length<=256&&HASH.test(a.events_sha256),'CP_SOURCE_CUT');
 const issued=time(a.issued_at),expires=time(a.expires_at),p=pin(trust.sources[a.source],a.key_id,issued,live);
 fail(a.authority_id===p.issuer_id&&expires>issued&&expires-issued<=120000&&expires<=time(p.valid_until),'CP_SOURCE_TIME');
 if(live)fail(issued<=now+30000&&now-issued<=120000&&expires>now,'CP_SOURCE_STALE');
 fail(crypto.verify(null,Buffer.from('IMPERIAN_SOURCE_CUT_V1\n'+j.canonical(a)),p.key,signature(report.signature)),'CP_SOURCE_SIGNATURE');return a;
}
function reportSet(reports,trust,nonce,now,live){fail(Array.isArray(reports)&&reports.length===4,'CP_FOUR_SOURCES_REQUIRED');
 const result={};for(const report of reports){const a=verifySource(report,trust,nonce,now,live);fail(!result[a.source],'CP_DUPLICATE_SOURCE');result[a.source]=a;}
 exact(result,SOURCES);return result;
}
// Consumers compare these commitments to independently derived source reports.
// A source authority MUST NOT blindly sign this summary of the journal itself.
function journalCommitments(events){const buckets=Object.fromEntries(SOURCES.map(s=>[s,[]]));for(const e of events){const text=j.eventText(e);
 buckets[e.source].push({event_id:e.event_id,source_event_id:e.source_event_id,event_sha256:hash(text)});}
 return Object.fromEntries(SOURCES.map(s=>{const list=buckets[s].sort((a,b)=>a.source_event_id<b.source_event_id?-1:a.source_event_id>b.source_event_id?1:a.event_id<b.event_id?-1:1);
  return [s,{event_count:String(list.length),events_sha256:hash(j.canonical(list))}];}));
}
function integrity(bundle,trust,floor){exact(bundle,['stream_id','epoch','head','entries']);exact(bundle.head,['sequence','hash']);exact(floor,['sequence','hash']);
 fail(bundle.stream_id===trust.stream_id&&bundle.epoch===trust.epoch&&HASH.test(floor.hash)&&HASH.test(bundle.head.hash),'CP_STREAM');
 const end=integer(bundle.head.sequence),minimum=integer(floor.sequence);fail(end>=minimum&&end<=10000n&&Array.isArray(bundle.entries)&&BigInt(bundle.entries.length)===end,'CP_JOURNAL_INCOMPLETE');
 if(minimum===0n)fail(floor.hash===j.ZERO,'CP_FLOOR');
 let previous=j.ZERO,bytes=0,seq=0n;const events=[],ids=new Set(),refs=new Set();
 for(const r of bundle.entries){exact(r,['sequence','previous_hash','hash','text']);seq++;fail(r.sequence===String(seq)&&r.previous_hash===previous&&typeof r.text==='string','CP_JOURNAL_GAP');
  bytes+=Buffer.byteLength(r.text);fail(bytes<=16777216,'CP_JOURNAL_LIMIT');const e=JSON.parse(r.text);fail(j.eventText(e)===r.text,'CP_JOURNAL_CANONICAL');
  fail(r.hash===j.entryHash(trust.stream_id,trust.epoch,r.sequence,previous,r.text),'CP_JOURNAL_HASH');
  fail(!ids.has(e.event_id)&&!refs.has(e.source+'\n'+e.source_event_id),'CP_JOURNAL_REPLAY');ids.add(e.event_id);refs.add(e.source+'\n'+e.source_event_id);
  previous=r.hash;if(seq===minimum)fail(previous===floor.hash,'CP_FLOOR_FORK');events.push(e);
 }fail(previous===bundle.head.hash,'CP_JOURNAL_TAIL');return events;
}
function checkpointEvidence(signed,reports,trust,now,live){exact(signed,['checkpoint','signature']);const c=signed.checkpoint;
 exact(c,['schema_version','stream_id','epoch','issuer_id','key_id','request_nonce','issued_at','expires_at','head','coverage','event_counts']);
 fail(c.schema_version==='1'&&c.stream_id===trust.stream_id&&c.epoch===trust.epoch&&HASH.test(c.request_nonce),'CP_CHECKPOINT_IDENTITY');
 exact(c.head,['sequence','hash']);integer(c.head.sequence);fail(HASH.test(c.head.hash),'CP_CHECKPOINT_HASH');
 const issued=time(c.issued_at),expires=time(c.expires_at),p=pin(trust.issuer,c.key_id,issued,live);
 fail(c.issuer_id===p.issuer_id&&expires>issued&&expires-issued<=120000&&expires<=time(p.valid_until),'CP_CHECKPOINT_TIME');
 if(live)fail(issued<=now+30000&&now-issued<=120000&&expires>now,'CP_CHECKPOINT_STALE');
 fail(crypto.verify(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+j.canonical(c)),p.key,signature(signed.signature)),'CP_CHECKPOINT_SIGNATURE');
 const verified=reportSet(reports,trust,c.request_nonce,now,live),frontiers={},counts={};let total=0n;
 exact(c.coverage,SOURCES);exact(c.event_counts,SOURCES);
 for(const s of SOURCES){const a=verified[s];frontiers[s]=facts(a);counts[s]=a.event_count;total+=integer(a.event_count);
  fail(time(a.issued_at)<=issued+30000&&issued-time(a.issued_at)<=120000,'CP_SOURCE_CHECKPOINT_TIME');
  fail(c.coverage[s]===coverage(frontiers[s])&&c.event_counts[s]===a.event_count&&expires<=time(a.expires_at),'CP_CHECKPOINT_SOURCE_CONFLICT');}
 fail(total===integer(c.head.sequence),'CP_SOURCE_COUNT_CONFLICT');return {frontiers,counts,pin:p};
}
function custodyHash(stream,epoch,revision,previous,text){integer(revision);fail(UUID.test(stream)&&UUID.test(epoch)&&HASH.test(previous),'CP_CUSTODY_IDENTITY');
 return hash(`IMPERIAN_CUSTODY_V1\n${stream}\n${epoch}\n${revision}\n${previous}\n${text}`);}
function verifiedState(state,trust,anchor,now){trustKeys(trust,now);exact(anchor,['revision','hash']);const minimum=integer(anchor.revision);fail(HASH.test(anchor.hash)&&(minimum!==0n||anchor.hash===j.ZERO),'CP_ANCHOR');
 exact(state,['stream_id','epoch','head','floor','frontiers','records']);exact(state.head,['revision','hash']);exact(state.floor,['sequence','hash']);
 fail(state.stream_id===trust.stream_id&&state.epoch===trust.epoch&&HASH.test(state.head.hash)&&Array.isArray(state.records)&&state.records.length<=1000,'CP_CUSTODY_STREAM');
 fail(integer(state.head.revision)>=minimum&&BigInt(state.records.length)===integer(state.head.revision),'CP_CUSTODY_ROLLBACK');
 let previous=j.ZERO,revision=0n,floor={sequence:'0',hash:j.ZERO},frontiers=null,bytes=0;const nonces=new Set(),records=[];
 for(const row of state.records){exact(row,['revision','previous_hash','hash','text']);revision++;bytes+=Buffer.byteLength(row.text);fail(bytes<=16777216,'CP_CUSTODY_LIMIT');
  fail(row.revision===String(revision)&&row.previous_hash===previous&&row.hash===custodyHash(trust.stream_id,trust.epoch,row.revision,previous,row.text),'CP_CUSTODY_CHAIN');
  const record=JSON.parse(row.text);fail(j.canonical(record)===row.text,'CP_CUSTODY_CANONICAL');exact(record,['schema_version','custody_revision','previous_receipt_hash','signed_checkpoint','source_reports']);
  fail(record.schema_version==='1'&&record.custody_revision===row.revision&&record.previous_receipt_hash===previous,'CP_CUSTODY_RECORD');
  const ev=checkpointEvidence(record.signed_checkpoint,record.source_reports,trust,now,false),c=record.signed_checkpoint.checkpoint;
  fail(!nonces.has(c.request_nonce),'CP_CUSTODY_REQUEST_REPLAY');nonces.add(c.request_nonce);
  fail(integer(c.head.sequence)>=integer(floor.sequence),'CP_CUSTODY_FLOOR_REGRESSION');if(c.head.sequence===floor.sequence)equal(c.head,floor);
  forward(frontiers,ev.frontiers);floor={...c.head};frontiers=ev.frontiers;previous=row.hash;
  if(revision===minimum)fail(previous===anchor.hash,'CP_CUSTODY_ANCHOR_FORK');records.push(record);
 }fail(previous===state.head.hash,'CP_CUSTODY_TAIL');equal(floor,state.floor);equal(frontiers,state.frontiers);return {...state,decoded:records};
}
const busy=new WeakSet();
async function tx(client,readOnly,fn){fail(client&&typeof client.query==='function'&&!busy.has(client),'CP_CONNECTED_CLIENT_REQUIRED');busy.add(client);let begun=false;
 try{await client.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');begun=true;if(!readOnly)await client.query('SET LOCAL synchronous_commit=on');
  const result=await fn();await client.query('COMMIT');begun=false;return result;
 }catch(e){if(begun)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{busy.delete(client);}}
class PgCheckpointCustody {
 constructor({reader,requester,issuer},stream,epoch){fail(UUID.test(stream)&&UUID.test(epoch),'CP_STREAM');Object.assign(this,{reader,requester,issuer,stream,epoch});}
 async read(){return tx(this.reader,true,async()=>{
  const r=await this.reader.query('SELECT * FROM imperian_checkpoint.read_head($1::uuid)',[this.stream]);fail(r.rows.length===1,'CP_CUSTODY_MISSING');const h=r.rows[0];
  fail(h.epoch_text===this.epoch&&integer(h.revision_text)<=1000n,'CP_CUSTODY_EPOCH_OR_LIMIT');let after='0',bytes=0;const records=[];
  for(;;){const page=await this.reader.query('SELECT * FROM imperian_checkpoint.read_records($1::uuid,$2::bigint,$3)',[this.stream,after,100]);if(!page.rows.length)break;
   for(const row of page.rows){fail(integer(row.revision_text)>integer(after),'CP_CUSTODY_PAGE');bytes+=Buffer.byteLength(row.record_text);fail(bytes<=16777216&&records.length<1000,'CP_CUSTODY_LIMIT');
    records.push({revision:row.revision_text,previous_hash:row.previous_hash_text,hash:row.receipt_hash_text,text:row.record_text});after=row.revision_text;}}
  return {stream_id:this.stream,epoch:this.epoch,head:{revision:h.revision_text,hash:h.receipt_hash_text},floor:{sequence:h.floor_sequence_text,hash:h.floor_hash_text},frontiers:h.source_frontiers,records};
 });}
 async request(head,nonce){return tx(this.requester,false,async()=>{const r=await this.requester.query('SELECT * FROM imperian_checkpoint.mint_request($1::uuid,$2::uuid,$3::bigint,$4,$5)',
  [this.stream,this.epoch,head.revision,head.hash,nonce]);fail(r.rows.length===1,'CP_REQUEST_RESULT');return {request_nonce:nonce,created_at:r.rows[0].created_text,expires_at:r.rows[0].expires_text};});}
 async requestState(nonce){return tx(this.reader,true,async()=>{const r=await this.reader.query('SELECT * FROM imperian_checkpoint.read_request($1::uuid,$2)',[this.stream,nonce]);fail(r.rows.length===1,'CP_REQUEST_MISSING');
  const v=r.rows[0];return {base:{revision:v.base_revision_text,hash:v.base_hash_text},created_at:v.created_text,expires_at:v.expires_text,consumed_revision:v.consumed_text};});}
 async commit(head,record){const text=j.canonical(record),revision=String(integer(head.revision)+1n),expected=custodyHash(this.stream,this.epoch,revision,head.hash,text);
  return tx(this.issuer,false,async()=>{const r=await this.issuer.query('SELECT * FROM imperian_checkpoint.commit_issue($1::uuid,$2::uuid,$3::bigint,$4,$5)',
   [this.stream,this.epoch,head.revision,head.hash,text]);fail(r.rows.length===1&&r.rows[0].revision_text===revision&&r.rows[0].receipt_hash_text===expected,'CP_COMMIT_RESULT');return {revision,hash:expected};});}
}
async function readCustody({custody,trust,anchor,clock=Date.now}){return verifiedState(await custody.read(),trust,anchor,clock());}
async function beginCheckpoint({custody,trust,anchor,clock=Date.now}){const state=await readCustody({custody,trust,anchor,clock}),nonce=crypto.randomBytes(32).toString('hex');
 return custody.request(state.head,nonce);}
function policyFor(c,trust,floor,now){const p=pin(trust.issuer,c.key_id,time(c.issued_at),true);return {stream_id:trust.stream_id,epoch:trust.epoch,issuer_id:p.issuer_id,key_id:c.key_id,
 public_key:p.public_key,request_nonce:c.request_nonce,coverage:c.coverage,minimum:floor,now_ms:now,max_entries:10000,max_bytes:16777216};}
async function issueCheckpoint({custody,journalReader,trust,anchor,request_nonce,source_reports,sign,clock=Date.now}){
 const state=await readCustody({custody,trust,anchor,clock}),request=await custody.requestState(request_nonce),now=clock();
 fail(request.consumed_revision===null,'CP_REQUEST_USED');equal(request.base,state.head);fail(time(request.expires_at)>now,'CP_REQUEST_EXPIRED');
 const issuer=trustKeys(trust,now),reports=reportSet(source_reports,trust,request_nonce,now,true),frontiers=Object.fromEntries(SOURCES.map(s=>[s,facts(reports[s])]));forward(state.frontiers,frontiers);
 const bundle=await journalReader.read(),events=integrity(bundle,trust,state.floor),summary=journalCommitments(events);
 for(const s of SOURCES){fail(summary[s].event_count===reports[s].event_count&&summary[s].events_sha256===reports[s].events_sha256,'CP_SOURCE_EVENT_SET_MISMATCH');}
 const expires=Math.min(now+90000,time(request.expires_at),time(issuer.valid_until),...SOURCES.map(s=>time(reports[s].expires_at)));
 fail(expires>now,'CP_ISSUANCE_EXPIRED');
 const checkpoint={schema_version:'1',stream_id:trust.stream_id,epoch:trust.epoch,issuer_id:issuer.issuer_id,key_id:trust.issuer.active_key_id,request_nonce,
  issued_at:new Date(now).toISOString(),expires_at:new Date(expires).toISOString(),head:bundle.head,
  coverage:Object.fromEntries(SOURCES.map(s=>[s,coverage(frontiers[s])])),event_counts:Object.fromEntries(SOURCES.map(s=>[s,reports[s].event_count]))};
 fail(typeof sign==='function','CP_SIGNER_REQUIRED');const signed={checkpoint,signature:await sign(Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+j.canonical(checkpoint)))};
 checkpointEvidence(signed,source_reports,trust,clock(),true);j.verifyCompleteJournal(bundle,signed,policyFor(checkpoint,trust,state.floor,clock()));
 const record={schema_version:'1',custody_revision:String(integer(state.head.revision)+1n),previous_receipt_hash:state.head.hash,
  signed_checkpoint:signed,source_reports:SOURCES.map(s=>source_reports.find(r=>r.attestation.source===s))};
 const receipt=await custody.commit(state.head,record); // Never release signed output before durable COMMIT acknowledgment.
 const releasedAt=clock();checkpointEvidence(signed,source_reports,trust,releasedAt,true);
 const policy=policyFor(checkpoint,trust,bundle.head,releasedAt);j.verifyCompleteJournal(await journalReader.read(),signed,policy);
 return {signed,receipt,policy};
}
async function resolveCheckpoint({custody,journalReader,trust,anchor,request_nonce,clock=Date.now}){
 const state=await readCustody({custody,trust,anchor,clock}),request=await custody.requestState(request_nonce),index=state.decoded.findIndex(r=>r.signed_checkpoint.checkpoint.request_nonce===request_nonce);
 fail(index>=0&&request.consumed_revision===String(index+1),'CP_REQUEST_NOT_COMMITTED');const record=state.decoded[index];
 fail(String(index+1)===state.head.revision,'CP_CHECKPOINT_SUPERSEDED');checkpointEvidence(record.signed_checkpoint,record.source_reports,trust,clock(),true);
 const bundle=await journalReader.read(),policy=policyFor(record.signed_checkpoint.checkpoint,trust,state.floor,clock());j.verifyCompleteJournal(bundle,record.signed_checkpoint,policy);
 return {signed:record.signed_checkpoint,receipt:{...state.head},policy};
}
module.exports={EMPTY,PgCheckpointCustody,beginCheckpoint,issueCheckpoint,resolveCheckpoint,readCustody,journalCommitments,custodyHash};
