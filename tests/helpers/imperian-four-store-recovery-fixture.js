'use strict';
// TEST ONLY: actual member SQL + existing authority/custody/anchor/ACK libraries.
// Source signing keys, approved price/settlement inputs and disaster witnesses are synthetic.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const j=require('../../lib/imperian-reconciliation-journal'),c=require('../../lib/imperian-checkpoint-authority'),a=require('../../lib/imperian-consumer-anchor');
const o=require('../../lib/imperian-membership-outbox'),{PgMembershipStore}=require('../../lib/imperian-membership-store');
const legacy=require('./imperian-integrated-recovery-fixture'),proofFixture=require('./imperian-checkpoint-recovery-fixture');
const {sides,schemas}=require('./imperian-four-store-recovery-control'),{definitions}=require('./imperian-four-store-recovery-db');
const uuid=()=>crypto.randomUUID(),hash=()=>crypto.randomBytes(32).toString('hex'),canon=j.canonical,equal=legacy.equal;
const roles=side=>[...Object.keys(definitions[side].roles),'imperian_auth_runtime'];
async function snapshot(db,side){return side==='membership'?legacy.snapshot(db,side):proofFixture.snapshot(db,side);}
async function replaceEmbedded(ctx,side,state){if(side==='membership')return legacy.replaceEmbedded(ctx,side,state);
 return proofFixture.replaceEmbedded(ctx,side,state);}
async function functionDefinitions(db,side){return (await db.query(side,`SELECT p.proname,pg_get_function_identity_arguments(p.oid) AS arguments,
 pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1
 ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)`,[schemas[side]])).rows;}
async function create(db){const ctx={db,stream:uuid(),epoch:uuid(),consumer:uuid(),events:new Map(),keys:{},open:true,minimum:null,functions:{},nonce:null};
 function ring(name){const key=crypto.generateKeyPairSync('ed25519');ctx.keys[name]=key;return {active_key_id:'ci-four',keys:{'ci-four':{
  issuer_id:'four-store-fixture-'+name,public_key:key.publicKey.export({type:'spki',format:'pem'}),status:'ACTIVE',
  valid_from:new Date(Date.now()-86400000).toISOString(),valid_until:new Date(Date.now()+86400000).toISOString()}}};}
 ctx.trust={stream_id:ctx.stream,epoch:ctx.epoch,issuer:ring('issuer'),sources:Object.fromEntries(j.SOURCES.map(s=>[s,ring(s)]))};
 await db.query('membership','INSERT INTO imperian_membership.journal_binding(stream_id,epoch) VALUES($1,$2)',[ctx.stream,ctx.epoch]);
 await db.query('journal','INSERT INTO imperian_journal.heads(stream_id,epoch) VALUES($1,$2)',[ctx.stream,ctx.epoch]);
 await db.query('custody','INSERT INTO imperian_checkpoint.streams(stream_id,epoch) VALUES($1,$2)',[ctx.stream,ctx.epoch]);
 await db.query('anchor','INSERT INTO imperian_consumer_anchor.anchors(consumer_id,stream_id,epoch,revision,receipt_hash) VALUES($1,$2,$3,0,$4)',[ctx.consumer,ctx.stream,ctx.epoch,j.ZERO]);
 for(const side of sides)ctx.functions[side]=await functionDefinitions(db,side);
 ctx.bind=(qualification=false)=>{const client=(side,role)=>qualification&&role!=='journal_ack'?{query:(...args)=>db.query(side,...args)}:db.as(side,role);
  ctx.owner={query:(...args)=>db.query('membership',...args)};
  ctx.reader=new PgMembershipStore(client('membership','membership_reader'));ctx.writer=new PgMembershipStore(client('membership','membership_writer'));
  ctx.operator=new PgMembershipStore(client('membership','membership_operator'));
  ctx.io={outboxReader:client('membership','outbox_reader'),ackClient:db.as('membership','journal_ack'),
   journalReader:new j.PgReconciliationJournal(client('journal','journal_reader'),ctx.stream,ctx.epoch),
   journalWriter:new j.PgReconciliationJournal(client('journal','journal_writer'),ctx.stream,ctx.epoch),
   custody:new c.PgCheckpointCustody({reader:client('custody','checkpoint_reader'),requester:client('custody','checkpoint_requester'),issuer:client('custody','checkpoint_issuer')},ctx.stream,ctx.epoch),
   anchorStore:new a.PgConsumerAnchor({reader:client('anchor','consumer_anchor_reader'),writer:client('anchor','consumer_anchor_writer')},ctx.consumer,ctx.stream,ctx.epoch)};
 };
 ctx.bind();ctx.options=extra=>({custody:ctx.io.custody,journalReader:ctx.io.journalReader,anchorStore:ctx.io.anchorStore,trust:ctx.trust,request_nonce:ctx.nonce,...extra});
 const held=()=>{if(!ctx.open)throw Error('FOUR_STORE_CONSUMER_HELD');};
 ctx.api={read:async wallet=>{held();return ctx.reader.hasPaidPeriod(wallet);},credit:async id=>{held();const r=await ctx.writer.applyCredit(id);await record(ctx,id);return r;},
  revoke:async wallet=>{held();const id=uuid();await ctx.operator.revoke(wallet,id,hash());await record(ctx,id);return id;}};
 return ctx;
}
async function record(ctx,id){const r=(await ctx.db.query('membership','SELECT event_id::text AS id,kind,occurred_at,payload FROM imperian_membership.outbox WHERE event_id=$1',[id])).rows[0];assert(r);
 const event={schema_version:'1',event_id:r.id,source:'MEMBERSHIP',source_event_id:r.id,kind:r.kind,occurred_at:r.occurred_at,payload:r.payload};
 const previous=ctx.events.get(id);if(previous)equal(previous,event);ctx.events.set(id,event);return event;}
async function issue(ctx,extra={}){const request=await a.beginAnchoredCheckpoint(ctx.options());ctx.nonce=request.request_nonce;const now=Date.now(),events=[...ctx.events.values()],summary=c.journalCommitments(events);
 const reports=j.SOURCES.map(source=>{const count=events.filter(e=>e.source===source).length,attestation={schema_version:'1',stream_id:ctx.stream,epoch:ctx.epoch,source,
  authority_id:ctx.trust.sources[source].keys['ci-four'].issuer_id,key_id:'ci-four',request_nonce:request.request_nonce,revision:String(count),cursor:'committed-fixture:'+count,
  ...summary[source],issued_at:new Date(now).toISOString(),expires_at:new Date(now+120000).toISOString()};
  return {attestation,signature:crypto.sign(null,Buffer.from('IMPERIAN_SOURCE_CUT_V1\n'+canon(attestation)),ctx.keys[source].privateKey).toString('base64url')};});
 const saved=await ctx.io.anchorStore.read();ctx.lastIssued=await c.issueCheckpoint({...ctx.options(),anchor:saved.receipt,source_reports:reports,
  sign:async bytes=>crypto.sign(null,bytes,ctx.keys.issuer.privateKey).toString('base64url'),...extra});return ctx.lastIssued;
}
async function ack(ctx,io=ctx.io){return o.acknowledgeCustodied(io,{trust:ctx.trust,request_nonce:ctx.nonce});}
async function accept(ctx){const proof=await a.resolveAndAnchorCheckpoint(ctx.options());ctx.minimum={...proof.receipt};ctx.lastProof=proof;return proof;}
async function one(ctx){await o.publishPending(ctx.io);await issue(ctx);const r=await ack(ctx);assert.equal(r.status,'ACKNOWLEDGED');await accept(ctx);return r;}
async function authorization(ctx,fields){return legacy.authorization(ctx,fields);}
async function freshCredit(ctx,fields){const auth=await authorization(ctx,fields);assert.equal(await ctx.api.credit(auth.id),'CREDITED');assert.equal(await ctx.api.read(auth.wallet),false);return auth;}
async function privileges(ctx){for(const side of sides){const schema=schemas[side];equal(await functionDefinitions(ctx.db,side),ctx.functions[side]);
 assert.equal((await ctx.db.query(side,'SELECT 1 FROM information_schema.routine_privileges WHERE specific_schema=$1 AND grantee=$2',[schema,'PUBLIC'])).rows.length,0);
 assert.equal((await ctx.db.query(side,'SELECT 1 FROM information_schema.role_table_grants WHERE table_schema=$1 AND grantee=$2',[schema,'PUBLIC'])).rows.length,0);
 for(const role of roles(side)){const flags=(await ctx.db.query(side,'SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',[role])).rows[0];
  for(const v of Object.values(flags))assert.equal(v,false);
  assert.equal((await ctx.db.query(side,'SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)',[role])).rows.length,0);
  assert.equal((await ctx.db.query(side,'SELECT 1 FROM information_schema.role_table_grants WHERE table_schema=$1 AND grantee=$2',[schema,role])).rows.length,0);
  const actual=(await ctx.db.query(side,'SELECT routine_name FROM information_schema.role_routine_grants WHERE specific_schema=$1 AND grantee=$2 ORDER BY routine_name',[schema,role])).rows.map(r=>r.routine_name);
  equal(actual,(definitions[side].roles[role]||[]).map(fn=>fn.split('(')[0]).sort());
 }}assert.equal((await ctx.db.query('membership',"SELECT tgenabled FROM pg_trigger WHERE tgname='membership_outbox_after_audit' AND NOT tgisinternal")).rows[0]?.tgenabled,'O');}
async function freeze(ctx){ctx.open=false;await ctx.db.reopen();for(const side of sides)for(const role of roles(side)){
 await ctx.db.exec(side,`ALTER ROLE ${role} NOLOGIN`);if(ctx.db.real)await ctx.db.query(side,'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()',[role]);
 }ctx.bind(true);}
async function blocked(ctx){assert.equal(ctx.open,false);if(ctx.a)await assert.rejects(ctx.api.read(ctx.a.wallet),/FOUR_STORE_CONSUMER_HELD/);
 for(const side of sides)for(const role of roles(side)){assert.equal((await ctx.db.query(side,'SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[role])).rows[0].rolcanlogin,false);
  if(ctx.db.real){const {Client}=require('pg'),{runtime}=require('./imperian-four-store-recovery-control');const client=new Client({connectionString:runtime(side,role),connectionTimeoutMillis:1000});client.on('error',()=>{});
   try{await assert.rejects(client.connect(),e=>e.code==='28000');}finally{await client.end();}}
 }}
async function minimum(ctx){equal((await ctx.io.anchorStore.read()).receipt,ctx.minimum);}
async function validateMembership(ctx,bundle){const expected=legacy.project(bundle),state=await legacy.snapshot(ctx.db,'membership');
 for(const table of legacy.financial)equal(state[table],expected[table]);
 equal(legacy.canon(state.outbox.map(({outbox_order,...r})=>r).sort((x,y)=>canon(x).localeCompare(canon(y),'en'))),legacy.canon(expected.outbox));
 assert.equal(state.journal_binding.length,1);assert.equal(state.journal_binding[0].stream_id,ctx.stream);assert.equal(state.journal_binding[0].epoch,ctx.epoch);
 const custody=await c.readCustody(ctx.options({anchor:(await ctx.io.anchorStore.read()).receipt}));
 const known=new Set(custody.decoded.map(r=>canon(r.signed_checkpoint)));
 for(const receipt of state.journal_receipts){const entry=bundle.entries[Number(BigInt(receipt.sequence)-1n)];assert(entry);const event=JSON.parse(entry.text),signed=JSON.parse(receipt.checkpoint_text),cp=signed.checkpoint;
  assert.equal(event.event_id,receipt.event_id);assert.equal(receipt.stream_id,ctx.stream);assert.equal(receipt.epoch,ctx.epoch);
  assert.equal(receipt.entry_hash,entry.hash);assert.equal(receipt.previous_hash,entry.previous_hash);assert.equal(receipt.sequence,entry.sequence);
  assert.equal(receipt.checkpoint_sha256,crypto.createHash('sha256').update(receipt.checkpoint_text).digest('hex'));assert(known.has(receipt.checkpoint_text),'FOUR_STORE_UNKNOWN_CUSTODY_RECEIPT');
  assert.equal(receipt.checkpoint_sequence,cp.head.sequence);assert.equal(receipt.checkpoint_hash,cp.head.hash);
  assert.equal(bundle.entries[Number(BigInt(cp.head.sequence)-1n)]?.hash,cp.head.hash);
 }
 return state;
}
async function reconstructMembership(ctx){assert.equal(ctx.open,false);await minimum(ctx);await issue(ctx);await accept(ctx);
 const bundle=await ctx.io.journalReader.read(),expected=legacy.project(bundle),db=ctx.db;
 const keys={price_decisions:'decision_id',settlement_authorizations:'authorization_id',members:'wallet_address',credits:'authorization_id',transfer_claims:'rail,transfer_ref',revocations:'wallet_address',audit_events:'event_id'};
 await db.exec('membership','BEGIN');try{
  await db.exec('membership','SET LOCAL synchronous_commit=on; ALTER TABLE imperian_membership.audit_events DISABLE TRIGGER membership_outbox_after_audit');
  for(const table of legacy.financial)for(const row of expected[table]){
   await db.query('membership',`INSERT INTO imperian_membership.${table} SELECT * FROM jsonb_populate_record(NULL::imperian_membership.${table},$1::jsonb)
    ON CONFLICT (${keys[table]}) DO NOTHING`,[JSON.stringify(row)]);
   if(table==='members'){const r=await db.query('membership',`UPDATE imperian_membership.members SET paid_through=greatest(paid_through,$2::timestamptz)
    WHERE wallet_address=$1 AND locked_max_rate_usdc IS NOT DISTINCT FROM $3::integer AND created_at=$4::timestamptz RETURNING wallet_address`,
    [row.wallet_address,row.paid_through,row.locked_max_rate_usdc,row.created_at]);assert.equal(r.rows.length,1,'FOUR_STORE_ORIGINAL_CEILING_CONFLICT');}
  }
  for(const row of expected.outbox)await db.query('membership',`INSERT INTO imperian_membership.outbox(event_id,wallet_address,kind,occurred_at,payload)
   SELECT event_id,wallet_address,kind,occurred_at,payload FROM jsonb_populate_record(NULL::imperian_membership.outbox,$1::jsonb) ON CONFLICT(event_id) DO NOTHING`,[JSON.stringify(row)]);
  await db.exec('membership','ALTER TABLE imperian_membership.audit_events ENABLE TRIGGER membership_outbox_after_audit');
  await validateMembership(ctx,bundle);await db.exec('membership','COMMIT');
 }catch(e){await db.exec('membership','ROLLBACK');throw e;}
 // ACKs are NEVER fabricated by owner reconstruction; qualifyAndOpen uses the real restricted ACK login.
}
async function qualifyAndOpen(ctx){assert.equal(ctx.open,false);try{await minimum(ctx);await privileges(ctx);await issue(ctx);await accept(ctx);
 const bundle=await ctx.io.journalReader.read();await validateMembership(ctx,bundle);
 // Controlled verifier exception while consumer/credit/revocation roles remain NOLOGIN and the CI gate remains closed.
 await ctx.db.exec('membership','ALTER ROLE journal_ack LOGIN');
 for(let i=0;i<=bundle.entries.length;i++){const r=await ack(ctx);if(r.status==='EMPTY')break;assert.equal(r.status,'ACKNOWLEDGED');}
 const final=await validateMembership(ctx,bundle);assert.equal(final.journal_receipts.length,bundle.entries.length);
 assert(final.journal_receipts.every(r=>r.acknowledged_by==='journal_ack'),'FOUR_STORE_ACK_OWNER_BYPASS');
 await privileges(ctx);for(const side of sides)for(const role of roles(side))await ctx.db.exec(side,`ALTER ROLE ${role} LOGIN`);
 ctx.bind();ctx.open=true;
 }catch(e){ctx.open=false;await ctx.db.reopen();for(const side of sides)for(const role of roles(side))await ctx.db.exec(side,`ALTER ROLE ${role} NOLOGIN`);ctx.bind(true);throw e;}}
function seal(ctx,bundle){assert.equal(ctx.lastProof.signed.checkpoint.head.hash,bundle.head.hash);ctx.archive=canon({bundle,...ctx.lastProof.signed});ctx.archiveHead={...bundle.head};}
async function reconstructJournal(ctx,text=ctx.archive){assert.equal(ctx.open,false);await minimum(ctx);
 const archive=JSON.parse(text),custody=await c.readCustody(ctx.options({anchor:(await ctx.io.anchorStore.read()).receipt}));
 const signed={checkpoint:archive.checkpoint,signature:archive.signature};assert(custody.decoded.some(r=>canon(r.signed_checkpoint)===canon(signed)),'FOUR_STORE_ARCHIVE_NOT_CUSTODIED');
 equal(archive.bundle.head,ctx.archiveHead);equal(custody.floor,ctx.archiveHead);
 // Historical signature proves archive integrity only, never current access. Current cutoffs and fresh proof are required again before reopening.
 const cp=archive.checkpoint,pin=ctx.trust.issuer.keys[cp.key_id];j.verifyCompleteJournal(archive.bundle,signed,{stream_id:ctx.stream,epoch:ctx.epoch,
  issuer_id:pin.issuer_id,key_id:cp.key_id,public_key:pin.public_key,request_nonce:cp.request_nonce,coverage:cp.coverage,minimum:ctx.archiveHead,
  now_ms:Date.parse(cp.issued_at)+1,max_entries:10000,max_bytes:16777216});
 equal(c.journalCommitments(archive.bundle.entries.map(e=>JSON.parse(e.text))),c.journalCommitments([...ctx.events.values()]));
 const current=await ctx.io.journalReader.read();assert(current.entries.length<=archive.bundle.entries.length);for(let i=0;i<current.entries.length;i++)equal(current.entries[i],archive.bundle.entries[i]);
 await ctx.db.exec('journal','BEGIN');try{await ctx.db.exec('journal','SET LOCAL synchronous_commit=on');let head=current.head;
  for(const entry of archive.bundle.entries.slice(current.entries.length)){const row=(await ctx.db.query('journal','SELECT * FROM imperian_journal.append_event($1,$2,$3,$4,$5)',[ctx.stream,ctx.epoch,head.sequence,head.hash,entry.text])).rows[0];
   assert.equal(row.sequence_text,entry.sequence);assert.equal(row.entry_hash_text,entry.hash);head={sequence:entry.sequence,hash:entry.hash};}
  equal(head,archive.bundle.head);await ctx.db.exec('journal','COMMIT');}catch(e){await ctx.db.exec('journal','ROLLBACK');throw e;}
 equal(await ctx.io.journalReader.read(),archive.bundle);
}
async function assertions(ctx){assert.equal(await ctx.api.read(ctx.a.wallet),false);assert.equal(await ctx.api.read(ctx.expired.wallet),false);
 for(const member of [ctx.pending,ctx.b,ctx.c])assert.equal(await ctx.api.read(member.wallet),true);
 const before=await snapshot(ctx.db,'membership');assert.equal(await ctx.api.credit(ctx.b.id),'DUPLICATE');equal(await snapshot(ctx.db,'membership'),before);
 await ctx.db.exec('membership','BEGIN');try{const replay=await authorization(ctx,{rail:'XMR',ref:'xmr:8'+'2'.repeat(94),refs:[ctx.pending.refs[0]],amount:'900719925474099300001'});
  await assert.rejects(new PgMembershipStore(ctx.owner).applyCredit(replay.id),e=>e.code==='23505');}finally{await ctx.db.exec('membership','ROLLBACK');}equal(await snapshot(ctx.db,'membership'),before);
}
async function runMatrix(ctx,io){
 ctx.a=await freshCredit(ctx);await one(ctx);const at=new Date(Date.now()-40*86400000);
 ctx.expired=await freshCredit(ctx,{at,end:new Date(at.getTime()+30*86400000)});await one(ctx);
 ctx.pending=await freshCredit(ctx,{publicRate:30,rail:'XMR',ref:'xmr:8'+'1'.repeat(94),refs:[hash(),hash()],amount:'900719925474099300001'});
 for(const side of sides)await io.save(side,'old');
 io.passed('actual membership credit/outbox SQL is atomic and remains ineligible before custodied ACK, including exact large XMR amounts');
 await one(ctx);await ctx.api.revoke(ctx.a.wallet);assert.equal(await ctx.api.read(ctx.a.wallet),false);await one(ctx);
 ctx.b=await freshCredit(ctx,{publicRate:30});await one(ctx);
 ctx.renewal=await authorization(ctx,{wallet:ctx.b.wallet,publicRate:99,rate:30,start:ctx.b.end,end:new Date(ctx.b.end.getTime()+30*86400000)});
 await ctx.api.credit(ctx.renewal.id);assert.equal(await ctx.api.read(ctx.b.wallet),true);await one(ctx);
 ctx.c=await freshCredit(ctx);await one(ctx);await assertions(ctx);await privileges(ctx);
 for(const role of ['membership_writer','membership_reader','membership_operator','outbox_reader','imperian_auth_runtime'])await assert.rejects(
  ctx.db.as('membership',role).query('SELECT imperian_membership.acknowledge_journal($1,$2,$3,$4,$5,$6,$7,$8)',
   [ctx.c.id,ctx.stream,ctx.epoch,'1',j.ZERO,hash(),'{}','{}']),e=>e.code==='42501');
 await assert.rejects(ctx.io.ackClient.query('DELETE FROM imperian_membership.journal_receipts'),e=>e.code==='42501');
 io.passed('real restricted journal_ack stores custodied receipts; revocation, expiry, original ceilings and transfer uniqueness remain enforced');
 let current={};async function saveCurrent(){for(const side of sides){current[side]=await snapshot(ctx.db,side);await io.save(side,'current');}seal(ctx,await ctx.io.journalReader.read());}
 await saveCurrent();
 if(io.restart){await io.restart();for(const side of sides)equal(await snapshot(ctx.db,side),current[side]);
  await freeze(ctx);await qualifyAndOpen(ctx);await assertions(ctx);await saveCurrent();io.passed('all four stores survive restart exactly and requalify actual membership eligibility using fresh custodied proof');}
 async function stop(){await freeze(ctx);await blocked(ctx);}
 async function restore(side,slot='old'){assert.equal(ctx.open,false);await io.restore(side,slot);await ctx.db.grants(side);await blocked(ctx);}
 async function recovered(){await reconstructMembership(ctx);await qualifyAndOpen(ctx);await assertions(ctx);await saveCurrent();}
 await stop();await restore('membership');assert.equal(await new PgMembershipStore(ctx.owner).hasPaidPeriod(ctx.a.wallet),true);
 await assert.rejects(ctx.api.read(ctx.a.wallet),/FOUR_STORE_CONSUMER_HELD/);io.passed('old member backup can resurrect raw revoked eligibility but cannot reopen a held consumer');
 await ctx.db.query('membership',"UPDATE imperian_membership.journal_receipts SET checkpoint_sha256=repeat('f',64) WHERE event_id=$1",[ctx.a.id]);
 const bad=await snapshot(ctx.db,'membership');await assert.rejects(reconstructMembership(ctx));equal(await snapshot(ctx.db,'membership'),bad);await blocked(ctx);
 io.passed('tampered stored receipt aborts real membership reconstruction and rolls back every partial financial/outbox write');
 await restore('membership');await ctx.db.query('membership','UPDATE imperian_membership.members SET locked_max_rate_usdc=300 WHERE wallet_address=$1',[ctx.a.wallet]);
 const ceiling=await snapshot(ctx.db,'membership');await assert.rejects(reconstructMembership(ctx),/FOUR_STORE_ORIGINAL_CEILING_CONFLICT/);
 equal(await snapshot(ctx.db,'membership'),ceiling);assert.equal((await ctx.db.query('membership',"SELECT tgenabled FROM pg_trigger WHERE tgname='membership_outbox_after_audit' AND NOT tgisinternal")).rows[0].tgenabled,'O');
 await blocked(ctx);io.passed('immutable ceiling conflict rolls back reconstruction and restores the outbox trigger while consumers stay held');
 await restore('membership');await recovered();io.passed('verified journal reconstructs real member rows and obtains missing receipts only through acknowledgeCustodied and restricted journal_ack');
 await stop();await restore('journal');assert.equal(await new PgMembershipStore(ctx.owner).hasPaidPeriod(ctx.b.wallet),true);
 await assert.rejects(qualifyAndOpen(ctx),/CP_JOURNAL_INCOMPLETE|CP_SOURCE_EVENT_SET_MISMATCH/);await blocked(ctx);
 const poisoned=JSON.parse(ctx.archive);poisoned.bundle.entries.at(-1).text=poisoned.bundle.entries.at(-1).text.replace('CREDIT_COMMITTED','MEMBERSHIP_REVOKED');
 const oldJournal=await snapshot(ctx.db,'journal');await assert.rejects(reconstructJournal(ctx,canon(poisoned)));equal(await snapshot(ctx.db,'journal'),oldJournal);
 await reconstructJournal(ctx);await recovered();io.passed('journal rollback and tampered archive are rejected despite old ACKs; verified prefix repair precedes fresh real ACK qualification');
 await stop();await restore('custody');await assert.rejects(qualifyAndOpen(ctx),/CP_CUSTODY_ROLLBACK/);await blocked(ctx);
 await restore('custody','current');await recovered();io.passed('old custody cannot bypass the retained consumer anchor or existing membership receipts');
 await stop();for(const side of ['membership','journal','custody'])await restore(side);
 await assert.rejects(qualifyAndOpen(ctx),/CP_CUSTODY_ROLLBACK/);await blocked(ctx);
 await restore('custody','current');await reconstructJournal(ctx);await recovered();io.passed('joint member/journal/custody rollback is rejected; independent anchor, journal repair and real ACKs are required for recovery');
 await stop();await restore('anchor');await assert.rejects(minimum(ctx));await blocked(ctx);
 await restore('anchor','current');await recovered();io.passed('own-anchor restore remains held until the separately retained CI recovery witness matches');
 await stop();for(const side of sides)await restore(side);await assert.rejects(minimum(ctx));await blocked(ctx);
 await restore('anchor','current');await restore('custody','current');await reconstructJournal(ctx);await recovered();
 io.passed('mutually old copies of all four stores require external witness recovery, not a zero reset or a self-reported old root');
 ctx.unpublished=await freshCredit(ctx);await io.save('membership','pending');await stop();await restore('membership');
 const missing=await snapshot(ctx.db,'membership');await assert.rejects(reconstructMembership(ctx),/CP_SOURCE_EVENT_SET_MISMATCH/);equal(await snapshot(ctx.db,'membership'),missing);await blocked(ctx);
 await restore('membership','pending');assert.equal((await o.publishPending(ctx.io)).status,'JOURNALED_PENDING_VERIFICATION');await recovered();
 assert.equal(await ctx.api.read(ctx.unpublished.wallet),true);io.passed('lost unpublished outbox work cannot be invented; trusted pending member backup, real publication and custodied ACK restore eligibility');
 // Real journal COMMIT happened, but the relay sees an unknown result. Retry reads the same event identity.
 ctx.relayUnknown=await freshCredit(ctx);const actualWriter=ctx.io.journalWriter;
 await assert.rejects(o.publishPending({...ctx.io,journalWriter:{stream:ctx.stream,epoch:ctx.epoch,append:async(...args)=>{await actualWriter.append(...args);throw Error('JOURNAL_COMMIT_UNKNOWN');}}}),/JOURNAL_COMMIT_UNKNOWN/);
 assert.equal((await o.publishPending(ctx.io)).status,'ALREADY_JOURNALED');await issue(ctx);await ack(ctx);await accept(ctx);
 assert.equal(await ctx.api.read(ctx.relayUnknown.wallet),true);io.passed('unknown journal append COMMIT retries without duplicate entries and still requires a real custodied ACK');
 ctx.custodyUnknown=await freshCredit(ctx);await o.publishPending(ctx.io);const realCustody=ctx.io.custody;
 await assert.rejects(issue(ctx,{custody:Object.assign(Object.create(realCustody),{commit:async(...args)=>{await realCustody.commit(...args);throw Error('CUSTODY_COMMIT_UNKNOWN');}})}),/CUSTODY_COMMIT_UNKNOWN/);
 assert.equal(await ctx.api.read(ctx.custodyUnknown.wallet),false);await ack(ctx);await accept(ctx);
 assert.equal(await ctx.api.read(ctx.custodyUnknown.wallet),true);io.passed('unknown custody COMMIT resolves its durable request before actual membership ACK; no signature is reissued');
 ctx.anchorUnknown=await freshCredit(ctx);await o.publishPending(ctx.io);await issue(ctx);const realAnchor=ctx.io.anchorStore;
 const beforeAnchor=await snapshot(ctx.db,'membership');await assert.rejects(ack(ctx,{...ctx.io,anchorStore:Object.assign(Object.create(realAnchor),{
  advance:async(...args)=>{await realAnchor.advance(...args);throw Error('ANCHOR_COMMIT_UNKNOWN');}})}),/ANCHOR_COMMIT_UNKNOWN/);
 equal(await snapshot(ctx.db,'membership'),beforeAnchor);assert.equal(await ctx.api.read(ctx.anchorUnknown.wallet),false);await ack(ctx);await accept(ctx);
 assert.equal(await ctx.api.read(ctx.anchorUnknown.wallet),true);io.passed('unknown durable anchor COMMIT writes no real membership receipt and grants no eligibility until retry resolves it');
 ctx.ackRollback=await freshCredit(ctx);await o.publishPending(ctx.io);await issue(ctx);const realAck=ctx.io.ackClient;
 const beforeAck=await snapshot(ctx.db,'membership');await assert.rejects(ack(ctx,{...ctx.io,ackClient:{query:async(sql,...args)=>{
  if(sql==='COMMIT')throw Error('ACK_BEFORE_COMMIT');return realAck.query(sql,...args);}}}),/ACK_BEFORE_COMMIT/);
 equal(await snapshot(ctx.db,'membership'),beforeAck);assert.equal(await ctx.api.read(ctx.ackRollback.wallet),false);
 await ack(ctx);await accept(ctx);assert.equal(await ctx.api.read(ctx.ackRollback.wallet),true);io.passed('failure before real ACK COMMIT rolls back the receipt while retaining the already committed consumer anchor');
 ctx.ackUnknown=await freshCredit(ctx);await o.publishPending(ctx.io);await issue(ctx);
 await assert.rejects(ack(ctx,{...ctx.io,ackClient:{query:async(sql,...args)=>{const r=await realAck.query(sql,...args);if(sql==='COMMIT')throw Error('ACK_COMMIT_UNKNOWN');return r;}}}),/ACK_COMMIT_UNKNOWN/);
 assert.equal(await ctx.api.read(ctx.ackUnknown.wallet),true);const afterAck=await snapshot(ctx.db,'membership');
 assert.equal((await ack(ctx)).status,'EMPTY');await accept(ctx);equal(await snapshot(ctx.db,'membership'),afterAck);
 io.passed('lost real ACK COMMIT response retries idempotently with one durable receipt and no duplicate credit/outbox/transfer claim');
 await assertions(ctx);await validateMembership(ctx,await ctx.io.journalReader.read());await privileges(ctx);
 await freeze(ctx);await blocked(ctx);io.passed('all financial evidence and restricted functions remain exact; final four-store consumer gate and runtime logins are held');
}
module.exports={roles,equal,canon,snapshot,replaceEmbedded,functionDefinitions,create,record,issue,ack,accept,one,authorization,freshCredit,privileges,freeze,blocked,minimum,
 validateMembership,reconstructMembership,qualifyAndOpen,seal,reconstructJournal,assertions,runMatrix};
