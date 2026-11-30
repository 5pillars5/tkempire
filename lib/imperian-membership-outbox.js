'use strict';
const {canonical,eventText,verifyCompleteJournal}=require('./imperian-reconciliation-journal');
const busy=new WeakSet();
async function pending(client){
 const r=await client.query('SELECT * FROM imperian_membership.read_pending_outbox($1)',[1]);return r.rows[0]||null;
}
function envelope(row){return {schema_version:'1',event_id:row.event_id_text,source:'MEMBERSHIP',source_event_id:row.event_id_text,
 kind:row.kind_text,occurred_at:row.occurred_text,payload:row.payload_json};}
function binding(row,journal){if(row.stream_text!==journal.stream||row.epoch_text!==journal.epoch)throw Error('OUTBOX_JOURNAL_BINDING');}
function match(bundle,row){const text=eventText(envelope(row));
 const matches=bundle.entries.filter(e=>{const v=JSON.parse(e.text);return v.event_id===row.event_id_text||
  (v.source==='MEMBERSHIP'&&v.source_event_id===row.event_id_text);});
 if(matches.length>1||matches.length===1&&matches[0].text!==text)throw Error('OUTBOX_JOURNAL_CONFLICT');
 return matches[0]||null;
}
// Relay has an outbox reader and journal reader/writer, NEVER the ACK credential.
async function publishPending({outboxReader,journalReader,journalWriter}){
 const row=await pending(outboxReader);if(!row)return {status:'EMPTY'};
 binding(row,journalReader);binding(row,journalWriter);const bundle=await journalReader.read(),existing=match(bundle,row);
 if(existing)return {status:'ALREADY_JOURNALED',event_id:row.event_id_text};
 // An uncertain append/commit rejects. Retry reads the same immutable event;
 // uniqueness and exact text comparison resolve it without inventing new IDs.
 await journalWriter.append(bundle.head,envelope(row));return {status:'JOURNALED_PENDING_VERIFICATION',event_id:row.event_id_text};
}
// Separate verifier owns the ACK connection. Signed checkpoint policy is supplied
// independently, never manufactured by the relay or inferred from its head.
async function acknowledgeVerified({outboxReader,ackClient,journalReader},signed,policy){
 const row=await pending(outboxReader);if(!row)return {status:'EMPTY'};binding(row,journalReader);
 const bundle=await journalReader.read(policy.max_entries,policy.max_bytes);verifyCompleteJournal(bundle,signed,policy);
 const entry=match(bundle,row);if(!entry)throw Error('OUTBOX_NOT_IN_VERIFIED_JOURNAL');
 if(busy.has(ackClient))throw Error('OUTBOX_ACK_CLIENT_BUSY');busy.add(ackClient);let begun=false;
 try{
  await ackClient.query('BEGIN');begun=true;await ackClient.query('SET LOCAL synchronous_commit=on');
  const r=await ackClient.query('SELECT imperian_membership.acknowledge_journal($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5,$6,$7,$8) AS result',
   [row.event_id_text,bundle.stream_id,bundle.epoch,entry.sequence,entry.previous_hash,entry.hash,entry.text,canonical(signed)]);
  if(!['ACKNOWLEDGED','DUPLICATE'].includes(r.rows[0]?.result))throw Error('OUTBOX_ACK_RESULT');
  await ackClient.query('COMMIT');begun=false;return {status:r.rows[0].result,event_id:row.event_id_text};
 }catch(e){if(begun)await ackClient.query('ROLLBACK').catch(()=>{});throw e;}finally{busy.delete(ackClient);}
}
// Trusted private verifier path: external custody and durable consumer anchor precede ACK.
// Existing low-level acknowledgeVerified remains for explicit injected verification/legacy CI.
async function acknowledgeCustodied(io,{trust,request_nonce,clock}){
 const proof=await require('./imperian-consumer-anchor').resolveAndAnchorCheckpoint({
  custody:io.custody,journalReader:io.journalReader,anchorStore:io.anchorStore,trust,request_nonce,clock});
 return acknowledgeVerified(io,proof.signed,proof.policy);
}
module.exports={publishPending,acknowledgeVerified,acknowledgeCustodied};
