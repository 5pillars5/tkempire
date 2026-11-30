'use strict';
// Disconnected storage + verification primitive. No keys, pool factory or activation.
const crypto=require('node:crypto');
const ZERO='0'.repeat(64),UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH=/^[0-9a-f]{64}$/,DEC=/^(0|[1-9][0-9]{0,18})$/;
const SOURCES=['PRICING','USDC_POLYGON','XMR','MEMBERSHIP'];
function requireThat(ok,code){if(!ok)throw Error(code);}
function exact(value,keys){requireThat(value&&typeof value==='object'&&!Array.isArray(value),'JOURNAL_FIELDS');
 const actual=Object.keys(value).sort(),expected=keys.slice().sort();
 requireThat(actual.length===expected.length&&actual.every((key,i)=>key===expected[i]),'JOURNAL_FIELDS');}
function canonical(value){
 let nodes=0;
 function visit(v,depth){
  requireThat(++nodes<=20000&&depth<=16,'JOURNAL_STRUCTURE_LIMIT');
  if(v===null||typeof v==='boolean')return v;
  if(typeof v==='string'){
   requireThat(!v.includes('\0')&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v),'JOURNAL_INVALID_STRING');return v;
  }
  if(Array.isArray(v)){
   requireThat(v.length<=20000&&Object.keys(v).length===v.length,'JOURNAL_ARRAY_HOLE');
   return Array.from({length:v.length},(_,i)=>{requireThat(Object.hasOwn(v,i),'JOURNAL_ARRAY_HOLE');return visit(v[i],depth+1);});
  }
  requireThat(v&&typeof v==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(v)),'JOURNAL_LOSSLESS_VALUES_REQUIRED');
  requireThat(Reflect.ownKeys(v).length===Object.keys(v).length&&Object.values(Object.getOwnPropertyDescriptors(v)).every(d=>'value' in d),'JOURNAL_LOSSLESS_VALUES_REQUIRED');
  const out={};for(const k of Object.keys(v).sort()){
   requireThat(!['__proto__','constructor','prototype'].includes(k),'JOURNAL_UNSAFE_KEY');visit(k,depth+1);out[k]=visit(v[k],depth+1);
  }return out;
 }
 const text=JSON.stringify(visit(value,0));requireThat(Buffer.byteLength(text)<=262144,'JOURNAL_SIZE_LIMIT');return text;
}
function time(value){requireThat(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&
 Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value,'JOURNAL_TIME');return Date.parse(value);}
function sequence(value){requireThat(typeof value==='string'&&DEC.test(value)&&BigInt(value)<=9223372036854775807n,'JOURNAL_SEQUENCE');return BigInt(value);}
function eventText(event){
 exact(event,['schema_version','event_id','source','source_event_id','kind','occurred_at','payload']);
 requireThat(event.schema_version==='1'&&UUID.test(event.event_id)&&SOURCES.includes(event.source)&&
  typeof event.source_event_id==='string'&&event.source_event_id.length>0&&event.source_event_id.length<=256,'JOURNAL_EVENT');
 requireThat(({PRICE_APPROVED:['PRICING'],SETTLEMENT_AUTHORIZED:['USDC_POLYGON','XMR'],
  CREDIT_COMMITTED:['MEMBERSHIP'],MEMBERSHIP_REVOKED:['MEMBERSHIP']}[event.kind]||[]).includes(event.source),'JOURNAL_SOURCE_KIND');
 requireThat(event.payload&&typeof event.payload==='object'&&!Array.isArray(event.payload),'JOURNAL_PAYLOAD');
 time(event.occurred_at);return canonical(event);
}
function entryHash(stream,epoch,seq,previous,text){
 requireThat(UUID.test(stream)&&UUID.test(epoch)&&HASH.test(previous),'JOURNAL_IDENTITY');sequence(seq);
 return crypto.createHash('sha256').update(`IMPERIAN_JOURNAL_V1\n${stream}\n${epoch}\n${seq}\n${previous}\n${text}`,'utf8').digest('hex');
}
const busyClients=new WeakSet();
class PgReconciliationJournal {
 // Inject a dedicated connected client, NOT an unpinned Pool. Independent DB only.
 constructor(client,stream,epoch){requireThat(UUID.test(stream)&&UUID.test(epoch),'JOURNAL_IDENTITY');this.db=client;this.stream=stream;this.epoch=epoch;}
 async transaction(readOnly,operation){
  requireThat(!busyClients.has(this.db),'JOURNAL_CLIENT_BUSY');busyClients.add(this.db);let begun=false;
  try{
   await this.db.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');begun=true;
   if(!readOnly)await this.db.query('SET LOCAL synchronous_commit=on');
   const result=await operation();await this.db.query('COMMIT');begun=false;return result;
  }catch(e){if(begun)await this.db.query('ROLLBACK').catch(()=>{});throw e;}finally{busyClients.delete(this.db);}
 }
 async append(expected,event){
  exact(expected,['sequence','hash']);sequence(expected.sequence);requireThat(HASH.test(expected.hash),'JOURNAL_HASH');
  const text=eventText(event),next=(BigInt(expected.sequence)+1n).toString(),hash=entryHash(this.stream,this.epoch,next,expected.hash,text);
  return this.transaction(false,async()=>{
   const r=await this.db.query('SELECT * FROM imperian_journal.append_event($1::uuid,$2::uuid,$3::bigint,$4,$5)',
    [this.stream,this.epoch,expected.sequence,expected.hash,text]);
   requireThat(r.rows.length===1&&r.rows[0].sequence_text===next&&r.rows[0].entry_hash_text===hash,'JOURNAL_APPEND_RESULT');
   return {sequence:next,hash};
  });
 }
 async read(maxEntries=10000,maxBytes=16777216){
  requireThat(Number.isSafeInteger(maxEntries)&&maxEntries>=1&&maxEntries<=100000,'JOURNAL_READ_LIMIT');
  requireThat(Number.isSafeInteger(maxBytes)&&maxBytes>=1&&maxBytes<=67108864,'JOURNAL_READ_LIMIT');
  return this.transaction(true,async()=>{
   const heads=await this.db.query('SELECT * FROM imperian_journal.read_head($1::uuid)',[this.stream]);
   requireThat(heads.rows.length===1,'JOURNAL_STREAM_MISSING');const h=heads.rows[0];
   requireThat(h.epoch_text===this.epoch&&sequence(h.sequence_text)<=BigInt(maxEntries),'JOURNAL_EPOCH_OR_LIMIT');
   const entries=[];let after='0',bytes=0;
   for(;;){const page=await this.db.query('SELECT * FROM imperian_journal.read_entries($1::uuid,$2::bigint,$3)',[this.stream,after,200]);
    if(page.rows.length===0)break;
    for(const row of page.rows){requireThat(sequence(row.sequence_text)>sequence(after),'JOURNAL_PAGE_ORDER');
     bytes+=Buffer.byteLength(row.event_text);requireThat(bytes<=maxBytes,'JOURNAL_READ_LIMIT');
     entries.push({sequence:row.sequence_text,previous_hash:row.previous_hash_text,hash:row.entry_hash_text,text:row.event_text});after=row.sequence_text;}
    requireThat(entries.length<=maxEntries,'JOURNAL_READ_LIMIT');
   }
   return {stream_id:this.stream,epoch:this.epoch,head:{sequence:h.sequence_text,hash:h.head_hash_text},entries};
  });
 }
}
function sourceMap(value,counts=false){
 exact(value,SOURCES);for(const source of SOURCES){if(counts)sequence(value[source]);else
  requireThat(typeof value[source]==='string'&&value[source].length>0&&value[source].length<=256,'JOURNAL_COVERAGE');}
}
function verifyCompleteJournal(bundle,signed,policy){
 // Policy comes from outside both restored DBs: pinned issuer/key, fresh nonce,
 // independent source cutoffs and previously accepted monotonic floor.
 exact(policy,['stream_id','epoch','issuer_id','key_id','public_key','request_nonce','coverage','minimum','now_ms','max_entries','max_bytes']);
 requireThat(Number.isSafeInteger(policy.now_ms)&&Number.isSafeInteger(policy.max_entries)&&policy.max_entries>=1&&policy.max_entries<=100000&&
  Number.isSafeInteger(policy.max_bytes)&&policy.max_bytes>=1&&policy.max_bytes<=67108864,'JOURNAL_POLICY');
 requireThat(typeof policy.public_key==='string'&&typeof policy.issuer_id==='string'&&typeof policy.key_id==='string'&&
  /^[A-Za-z0-9._:-]{1,128}$/.test(policy.issuer_id)&&/^[A-Za-z0-9._:-]{1,128}$/.test(policy.key_id),'JOURNAL_POLICY');
 requireThat(UUID.test(policy.stream_id)&&UUID.test(policy.epoch)&&/^[0-9a-f]{64}$/.test(policy.request_nonce),'JOURNAL_POLICY');
 sourceMap(policy.coverage);exact(policy.minimum,['sequence','hash']);const floor=sequence(policy.minimum.sequence);
 requireThat(HASH.test(policy.minimum.hash)&&(floor!==0n||policy.minimum.hash===ZERO),'JOURNAL_FLOOR');
 exact(signed,['checkpoint','signature']);const c=signed.checkpoint;
 exact(c,['schema_version','stream_id','epoch','issuer_id','key_id','request_nonce','issued_at','expires_at','head','coverage','event_counts']);
 requireThat(c.schema_version==='1'&&c.stream_id===policy.stream_id&&c.epoch===policy.epoch&&c.issuer_id===policy.issuer_id&&
  c.key_id===policy.key_id&&c.request_nonce===policy.request_nonce,'JOURNAL_CHECKPOINT_IDENTITY');
 requireThat(typeof signed.signature==='string'&&/^[A-Za-z0-9_-]{86}$/.test(signed.signature),'JOURNAL_SIGNATURE');
 requireThat(Buffer.from(signed.signature,'base64url').toString('base64url')===signed.signature,'JOURNAL_SIGNATURE');
 const key=crypto.createPublicKey(policy.public_key);
 requireThat(key.asymmetricKeyType==='ed25519'&&crypto.verify(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+canonical(c)),key,
  Buffer.from(signed.signature,'base64url')),'JOURNAL_SIGNATURE');
 const issued=time(c.issued_at),expires=time(c.expires_at),now=policy.now_ms;
 requireThat(issued<=now+30000&&now-issued<=120000&&expires>now&&expires>issued&&expires-issued<=120000,'JOURNAL_CHECKPOINT_STALE');
 exact(c.head,['sequence','hash']);const end=sequence(c.head.sequence);requireThat(HASH.test(c.head.hash)&&end>=floor&&end<=BigInt(policy.max_entries),'JOURNAL_CHECKPOINT_HEAD');
 sourceMap(c.coverage);sourceMap(c.event_counts,true);requireThat(canonical(c.coverage)===canonical(policy.coverage),'JOURNAL_COVERAGE_MISMATCH');
 exact(bundle,['stream_id','epoch','head','entries']);requireThat(bundle.stream_id===c.stream_id&&bundle.epoch===c.epoch&&
  canonical(bundle.head)===canonical(c.head)&&Array.isArray(bundle.entries)&&BigInt(bundle.entries.length)===end,'JOURNAL_INCOMPLETE');
 let seq=0n,previous=ZERO,bytes=0;const ids=new Set(),sources=new Set(),events=[],counts=Object.fromEntries(SOURCES.map(s=>[s,'0']));
 for(const row of bundle.entries){
  exact(row,['sequence','previous_hash','hash','text']);seq++;
  requireThat(row.sequence===seq.toString()&&row.previous_hash===previous&&typeof row.text==='string','JOURNAL_GAP_OR_FORK');
  bytes+=Buffer.byteLength(row.text);requireThat(bytes<=policy.max_bytes,'JOURNAL_READ_LIMIT');
  const event=JSON.parse(row.text);requireThat(eventText(event)===row.text,'JOURNAL_NONCANONICAL');
  requireThat(row.hash===entryHash(c.stream_id,c.epoch,row.sequence,previous,row.text),'JOURNAL_HASH_MISMATCH');
  requireThat(!ids.has(event.event_id)&&!sources.has(event.source+'\n'+event.source_event_id),'JOURNAL_EVENT_REPLAY');
  requireThat(time(event.occurred_at)<=issued+30000,'JOURNAL_EVENT_FUTURE');
  ids.add(event.event_id);sources.add(event.source+'\n'+event.source_event_id);counts[event.source]=(BigInt(counts[event.source])+1n).toString();
  previous=row.hash;if(seq===floor)requireThat(previous===policy.minimum.hash,'JOURNAL_FLOOR_FORK');events.push(event);
 }
 requireThat(previous===c.head.hash&&canonical(counts)===canonical(c.event_counts),'JOURNAL_TAIL_OR_COUNT');
 // Deliberately no recovery writer or feature-gate operation.
 return {status:'VERIFIED_JOURNAL_ONLY',head:{...c.head},coverage:{...c.coverage},events};
}
module.exports={ZERO,SOURCES,canonical,eventText,entryHash,PgReconciliationJournal,verifyCompleteJournal};
