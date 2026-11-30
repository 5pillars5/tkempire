'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const a=require('../lib/imperian-consumer-anchor'),outbox=require('../lib/imperian-membership-outbox');
const {openRecoveryDb}=require('./helpers/imperian-checkpoint-recovery-db'),f=require('./helpers/imperian-checkpoint-recovery-fixture');
let db,ctx;
before(async()=>{db=await openRecoveryDb();ctx=await f.create(db);for(const s of ['PRICING','USDC_POLYGON','XMR','MEMBERSHIP'])await f.append(ctx,s);});
after(async()=>{if(db)await db.close();});
test('explicit consumer binding is mandatory; missing record and wrong stream never bootstrap',async()=>{
 const wrong=new a.PgConsumerAnchor({reader:db.as('anchor','consumer_anchor_reader'),writer:db.as('anchor','consumer_anchor_writer')},require('node:crypto').randomUUID(),ctx.stream,ctx.epoch);
 await assert.rejects(a.beginAnchoredCheckpoint(ctx.options({anchorStore:wrong})),/ANCHOR_MISSING_NO_BOOTSTRAP/);
 const mismatch=Object.assign(Object.create(ctx.anchorStore),{stream:require('node:crypto').randomUUID()});await assert.rejects(a.beginAnchoredCheckpoint(ctx.options({anchorStore:mismatch})),/ANCHOR_BINDING/);
});
test('verified custody receipt persists before release and remains after all databases reopen',async()=>{
 const issued=await f.issue(ctx),proof=await f.accept(ctx);assert.equal(proof.status,'ANCHORED_CHECKPOINT_ONLY');assert.deepEqual((await ctx.anchorStore.read()).receipt,issued.receipt);
 const saved=await f.snapshot(db,'anchor');await db.reopen();ctx.bind();f.equal(await f.snapshot(db,'anchor'),saved);await ctx.consume();f.equal(await f.snapshot(db,'anchor'),saved);
});
test('anchor regression, equal-revision fork and stale compare-and-swap cannot rewrite history',async()=>{
 const saved=await ctx.anchorStore.read();await assert.rejects(ctx.anchorStore.advance(saved,{revision:'0',hash:'0'.repeat(64)}),/ANCHOR_REGRESSION_OR_FORK/);
 await assert.rejects(ctx.anchorStore.advance(saved,{revision:saved.receipt.revision,hash:'f'.repeat(64)}),/ANCHOR_REGRESSION_OR_FORK/);
 for(const next of [{revision:'0',hash:'0'.repeat(64)},{revision:saved.receipt.revision,hash:'f'.repeat(64)}])await assert.rejects(
  db.as('anchor','consumer_anchor_writer').query('SELECT * FROM imperian_consumer_anchor.advance_anchor($1,$2,$3,$4,$5,$6,$7,$8)',
   [ctx.consumer,ctx.stream,ctx.epoch,saved.version,saved.receipt.revision,saved.receipt.hash,next.revision,next.hash]),/ANCHOR_REGRESSION_OR_FORK/);
 await f.issue(ctx);await f.accept(ctx);await assert.rejects(ctx.anchorStore.advance(saved,(await ctx.anchorStore.read()).receipt),/ANCHOR_COMPARE_AND_SWAP/);
 await f.privileges(ctx);
});
test('anchor read failure withholds consumer proof and never reads custody',async()=>{
 let reads=0;const down=Object.assign(Object.create(ctx.anchorStore),{read:async()=>{throw Error('ANCHOR_READ_DOWN');}});
 await assert.rejects(ctx.verify({anchorStore:down,custody:{read:async()=>{reads++;}}}),/ANCHOR_READ_DOWN/);assert.equal(reads,0);
});
test('custodied ACK commits consumer anchor first and unknown anchor COMMIT performs no membership ACK',async()=>{
 await f.issue(ctx);const event=ctx.events.filter(e=>e.source==='MEMBERSHIP').at(-1),calls=[];
 const io={custody:ctx.custody,journalReader:ctx.journalReader,anchorStore:ctx.anchorStore,
  outboxReader:{query:async()=>({rows:[{event_id_text:event.event_id,stream_text:ctx.stream,epoch_text:ctx.epoch,kind_text:event.kind,occurred_text:event.occurred_at,payload_json:event.payload}]})},
  ackClient:{query:async(sql)=>{calls.push(sql);if(sql.startsWith('SELECT imperian_membership')){assert.deepEqual((await ctx.anchorStore.read()).receipt,(await ctx.custody.read()).head);return {rows:[{result:'ACKNOWLEDGED'}]};}return {rows:[]};}}};
 const real=ctx.anchorStore;io.anchorStore=Object.assign(Object.create(real),{advance:async(...args)=>{await real.advance(...args);throw Error('ANCHOR_ACK_UNKNOWN');}});
 await assert.rejects(outbox.acknowledgeCustodied(io,{trust:ctx.trust,request_nonce:ctx.nonce}),/ANCHOR_ACK_UNKNOWN/);assert.equal(calls.length,0);
 io.anchorStore=real;assert.equal((await outbox.acknowledgeCustodied(io,{trust:ctx.trust,request_nonce:ctx.nonce})).status,'ACKNOWLEDGED');assert(calls.includes('COMMIT'));ctx.expected=(await real.read()).receipt;
});
test('anchor writer and reader have function-only grants and cannot reset or edit roots/audits',async()=>{
 for(const role of ['consumer_anchor_reader','consumer_anchor_writer','imperian_auth_runtime'])for(const sql of [
  'UPDATE imperian_consumer_anchor.anchors SET revision=0','DELETE FROM imperian_consumer_anchor.anchors','DELETE FROM imperian_consumer_anchor.advancements',
  'TRUNCATE imperian_consumer_anchor.advancements','CREATE TABLE imperian_consumer_anchor.forbidden(x int)','SET ROLE postgres'])
  await assert.rejects(db.as('anchor',role).query(sql),e=>e.code==='42501');
 const saved=await ctx.anchorStore.read();await assert.rejects(db.as('anchor','consumer_anchor_reader').query(
  'SELECT * FROM imperian_consumer_anchor.advance_anchor($1,$2,$3,$4,$5,$6,$7,$8)',[ctx.consumer,ctx.stream,ctx.epoch,saved.version,saved.receipt.revision,saved.receipt.hash,saved.receipt.revision,saved.receipt.hash]),e=>e.code==='42501');
 await f.privileges(ctx);
});
test('overlapping reads through one connected anchor reader fail without interleaving transactions',async()=>{
 const results=await Promise.allSettled([ctx.anchorStore.read(),ctx.anchorStore.read()]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.match(results.find(r=>r.status==='rejected').reason.message,/ANCHOR_CONNECTED_CLIENT_REQUIRED/);
});
test('journal advancement during anchor COMMIT withholds proof until a fresh checkpoint is issued',async()=>{
 await f.issue(ctx);const real=ctx.anchorStore,moving=Object.assign(Object.create(real),{advance:async(...args)=>{const r=await real.advance(...args);await f.append(ctx);return r;}});
 await assert.rejects(ctx.verify({anchorStore:moving}),/JOURNAL_INCOMPLETE/);await f.issue(ctx);await f.accept(ctx);
});
test('another accepted custody root during anchor COMMIT prevents release of the superseded proof',async()=>{
 await f.issue(ctx);const real=ctx.anchorStore,moving=Object.assign(Object.create(real),{advance:async(...args)=>{const r=await real.advance(...args);await f.issue(ctx);await f.accept(ctx);return r;}});
 await assert.rejects(ctx.verify({anchorStore:moving}),/ANCHOR_PROOF_SUPERSEDED/);await f.assertExpected(ctx);
});
test('proof expiry during the final anchor read also withholds release',async()=>{
 await f.issue(ctx);const real=ctx.anchorStore;let now=Date.now(),reads=0;
 const slow=Object.assign(Object.create(real),{read:async()=>{const r=await real.read();if(++reads===3)now+=180000;return r;}});
 await assert.rejects(ctx.verify({anchorStore:slow,clock:()=>now}),/ANCHOR_PROOF_STALE/);await f.accept(ctx);
});
test('embedded three-store recovery matrix keeps consumers held through rollback and uncertain anchor commits',async()=>{
 const saved={},evidence=[];await f.runMatrix(ctx,{save:async(side,slot)=>{saved[side+':'+slot]=await f.snapshot(db,side);},
  restore:(side,slot)=>f.replaceEmbedded(ctx,side,saved[side+':'+slot]),restart:async()=>{await db.reopen();ctx.bind();},passed:name=>evidence.push(name)});
 assert.equal(evidence.length,11);assert.equal(ctx.open,false);
});
