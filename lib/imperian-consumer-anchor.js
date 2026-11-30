'use strict';
// Private injected verification only. No connection factory, route, role provisioning or activation.
const c=require('./imperian-checkpoint-authority');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,HASH=/^[0-9a-f]{64}$/;
function requireValue(ok,code){if(!ok)throw Error(code);}
function integer(s){requireValue(typeof s==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<=9223372036854775807n,'ANCHOR_INTEGER');return BigInt(s);}
function receipt(r){requireValue(r&&Object.keys(r).sort().join(',')==='hash,revision'&&HASH.test(r.hash),'ANCHOR_RECEIPT');
 const n=integer(r.revision);requireValue((n===0n)===(r.hash==='0'.repeat(64)),'ANCHOR_ZERO');return r;}
const busy=new WeakSet();
async function transaction(client,write,fn){requireValue(client&&typeof client.query==='function'&&!busy.has(client),'ANCHOR_CONNECTED_CLIENT_REQUIRED');busy.add(client);let begun=false;
 try{await client.query(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;
  if(write)await client.query('SET LOCAL synchronous_commit=on');const result=await fn();await client.query('COMMIT');begun=false;return result;
 }catch(e){if(begun)await client.query('ROLLBACK').catch(()=>{});throw e;}finally{busy.delete(client);}}
class PgConsumerAnchor {
 constructor({reader,writer},consumer,stream,epoch){requireValue([consumer,stream,epoch].every(x=>UUID.test(x)),'ANCHOR_IDENTITY');
  Object.assign(this,{reader,writer,consumer,stream,epoch});}
 async read(){return transaction(this.reader,false,async()=>{
  const result=await this.reader.query('SELECT * FROM imperian_consumer_anchor.read_anchor($1::uuid)',[this.consumer]);
  requireValue(result.rows.length===1,'ANCHOR_MISSING_NO_BOOTSTRAP');const r=result.rows[0];
  requireValue(r.stream_text===this.stream&&r.epoch_text===this.epoch,'ANCHOR_BINDING');integer(r.version_text);
  return {version:r.version_text,receipt:receipt({revision:r.revision_text,hash:r.hash_text})};
 });}
 async advance(previous,next){integer(previous.version);receipt(previous.receipt);receipt(next);
  requireValue(integer(next.revision)>=integer(previous.receipt.revision)&&
   (next.revision!==previous.receipt.revision||next.hash===previous.receipt.hash),'ANCHOR_REGRESSION_OR_FORK');
  return transaction(this.writer,true,async()=>{
   const result=await this.writer.query('SELECT * FROM imperian_consumer_anchor.advance_anchor($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::bigint,$6,$7::bigint,$8)',
    [this.consumer,this.stream,this.epoch,previous.version,previous.receipt.revision,previous.receipt.hash,next.revision,next.hash]);
   requireValue(result.rows.length===1,'ANCHOR_ADVANCE_RESULT');const r=result.rows[0],expected=String(integer(previous.version)+(next.revision===previous.receipt.revision?0n:1n));
   requireValue(r.version_text===expected&&r.revision_text===next.revision&&r.hash_text===next.hash,'ANCHOR_ADVANCE_RESULT');
   return {version:r.version_text,receipt:{...next}};
  });
 }
}
function bound(anchorStore,trust){requireValue(anchorStore&&anchorStore.stream===trust.stream_id&&anchorStore.epoch===trust.epoch,'ANCHOR_BINDING');}
async function beginAnchoredCheckpoint({anchorStore,trust,...options}){bound(anchorStore,trust);const saved=await anchorStore.read();
 return c.beginCheckpoint({...options,trust,anchor:saved.receipt});}
async function resolveAndAnchorCheckpoint({anchorStore,trust,...options}){bound(anchorStore,trust);const saved=await anchorStore.read();
 const proof=await c.resolveCheckpoint({...options,trust,anchor:saved.receipt});
 await anchorStore.advance(saved,proof.receipt); // Never release proof/allow ACK before confirmed durable anchor COMMIT.
 const committed=await anchorStore.read();
 requireValue(committed.receipt.revision===proof.receipt.revision&&committed.receipt.hash===proof.receipt.hash,'ANCHOR_PROOF_SUPERSEDED');
 // Anchor may commit while proof expires, journal advances or custody changes. Revalidate before release.
 const fresh=await c.resolveCheckpoint({...options,trust,anchor:committed.receipt});
 requireValue(fresh.receipt.revision===proof.receipt.revision&&fresh.receipt.hash===proof.receipt.hash,'ANCHOR_PROOF_SUPERSEDED');
 const final=await anchorStore.read();
 requireValue(final.receipt.revision===proof.receipt.revision&&final.receipt.hash===proof.receipt.hash,'ANCHOR_PROOF_SUPERSEDED');
 const releasedAt=(options.clock||Date.now)(),checkpoint=fresh.signed.checkpoint;
 requireValue(Number.isSafeInteger(releasedAt)&&Date.parse(checkpoint.expires_at)>releasedAt&&
  Date.parse(checkpoint.issued_at)<=releasedAt+30000&&releasedAt-Date.parse(checkpoint.issued_at)<=120000,'ANCHOR_PROOF_STALE');
 fresh.policy.now_ms=releasedAt;
 return {...fresh,status:'ANCHORED_CHECKPOINT_ONLY'};
}
module.exports={PgConsumerAnchor,beginAnchoredCheckpoint,resolveAndAnchorCheckpoint};
