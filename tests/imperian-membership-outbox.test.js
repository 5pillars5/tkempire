'use strict';
const {test,before,after,afterEach}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {openOutboxDb,testUrl}=require('./helpers/imperian-outbox-db');
const {PgMembershipStore}=require('../lib/imperian-membership-store');
const j=require('../lib/imperian-reconciliation-journal'),o=require('../lib/imperian-membership-outbox');
const uuid=()=>crypto.randomUUID(),hash=()=>crypto.randomBytes(32).toString('hex'),wallet=()=>`0x${crypto.randomBytes(20).toString('hex')}`;
const day=86400000,keys=crypto.generateKeyPairSync('ed25519');let db,stream,epoch,member,reader,operator,legacy;
const owner={query:(...args)=>db.query('membership',...args)};
async function authorization(fields={}){
 const at=fields.at||new Date(Date.now()-10000),decision=hash(),rate=fields.publicRate||49;
 await db.query('membership','INSERT INTO imperian_membership.price_decisions VALUES($1,$2,$3,$4,$5)',
  [decision,rate,new Date(at.getTime()-day),new Date(at.getTime()+day),hash()]);
 const a={id:uuid(),invoice:uuid(),wallet:wallet(),rail:'USDC_POLYGON',ref:'0x'+hash()+':0',rate,at,start:at,
  end:new Date(at.getTime()+30*day),...fields};a.refs=fields.refs||[a.ref];const amount=fields.amount||String(a.rate*1000000);
 await db.query('membership',`INSERT INTO imperian_membership.settlement_authorizations VALUES
  ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)`,
  [a.id,a.invoice,a.wallet,a.rail,a.ref,a.refs,decision,a.rate,new Date(at.getTime()-1000),new Date(at.getTime()+60000),at,a.start,a.end,hash(),amount]);return a;
}
function env(label=''){
 const outboxReader=db.as('membership','outbox_reader',label),ackClient=db.as('membership','journal_ack',label);
 return {outboxReader,ackClient,journalReader:new j.PgReconciliationJournal(db.as('journal','journal_reader',label),stream,epoch),
  journalWriter:new j.PgReconciliationJournal(db.as('journal','journal_writer',label),stream,epoch)};
}
function proof(bundle){const now=Date.now(),counts=Object.fromEntries(j.SOURCES.map(s=>[s,'0']));
 for(const e of bundle.entries){const v=JSON.parse(e.text);counts[v.source]=(BigInt(counts[v.source])+1n).toString();}
 const policy={stream_id:stream,epoch,issuer_id:'ci-only-independent-issuer',key_id:'ci-ed25519',public_key:keys.publicKey.export({type:'spki',format:'pem'}),
  request_nonce:hash(),coverage:{PRICING:'ci-approved-pricing-cutoff',USDC_POLYGON:'ci-finalized-cutoff',XMR:'ci-unlocked-cutoff',MEMBERSHIP:'ci-audit-cutoff'},
  minimum:{sequence:'0',hash:j.ZERO},now_ms:now,max_entries:10000,max_bytes:8388608};
 const checkpoint={schema_version:'1',stream_id:stream,epoch,issuer_id:policy.issuer_id,key_id:policy.key_id,request_nonce:policy.request_nonce,
  issued_at:new Date(now-1000).toISOString(),expires_at:new Date(now+60000).toISOString(),head:bundle.head,coverage:policy.coverage,event_counts:counts};
 const signed={checkpoint,signature:crypto.sign(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+j.canonical(checkpoint)),keys.privateKey).toString('base64url')};
 return {signed,policy};
}
async function ack(e=env()){const p=proof(await e.journalReader.read());return o.acknowledgeVerified(e,p.signed,p.policy);}
async function rows(){return (await db.as('membership','outbox_reader').query('SELECT * FROM imperian_membership.read_pending_outbox($1)',[100])).rows;}
async function drain(){for(let i=0;i<100;i++){if(!(await rows()).length)return;const e=env();await o.publishPending(e);await ack(e);}throw Error('CI_OUTBOX_DRAIN_LIMIT');}
async function counts(a){return (await db.query('membership',`SELECT
 (SELECT count(*)::int FROM imperian_membership.credits WHERE authorization_id=$1) AS credits,
 (SELECT count(*)::int FROM imperian_membership.audit_events WHERE event_id=$1) AS audits,
 (SELECT count(*)::int FROM imperian_membership.outbox WHERE event_id=$1) AS outbox,
 (SELECT count(*)::int FROM imperian_membership.journal_receipts WHERE event_id=$1) AS receipts`,[a.id])).rows[0];}
const wire=row=>({schema_version:'1',event_id:row.event_id_text,source:'MEMBERSHIP',source_event_id:row.event_id_text,
 kind:row.kind_text,occurred_at:row.occurred_text,payload:row.payload_json});
async function rawAck(e,id,overrides={}){const bundle=await e.journalReader.read(),entry=bundle.entries.find(x=>JSON.parse(x.text).event_id===id),p=proof(bundle);
 const args=[id,stream,epoch,entry.sequence,entry.previous_hash,entry.hash,entry.text,j.canonical(p.signed)];
 for(const [index,value] of Object.entries(overrides))args[Number(index)]=value;
 return e.ackClient.query('SELECT imperian_membership.acknowledge_journal($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5,$6,$7,$8) AS result',args);}
before(async()=>{
 db=await openOutboxDb();stream=uuid();epoch=uuid();legacy=await authorization();
 await new PgMembershipStore(owner).applyCredit(legacy.id);assert.equal(await new PgMembershipStore(owner).hasPaidPeriod(legacy.wallet),true);
 await db.installOutbox();await db.bind(stream,epoch);
 member=new PgMembershipStore(db.as('membership','membership_writer'));reader=new PgMembershipStore(db.as('membership','membership_reader'));
 operator=new PgMembershipStore(db.as('membership','membership_operator'));
});
afterEach(async()=>{if(db)await drain();});after(async()=>{if(db)await db.close();});

test('CI fixture refuses incomplete or non-loopback database targets before connections',async()=>{
 const old=process.env.CI;try{delete process.env.CI;assert.throws(()=>testUrl('postgres://localhost:5432/imperian_outbox_membership_test','membership'));
  process.env.CI='true';for(const url of ['postgres://remote:5432/imperian_outbox_membership_test','postgres://localhost:5432/live',
   'postgres://localhost:5433/imperian_outbox_membership_test','postgres://localhost:5432/imperian_outbox_membership_test?host=remote'])assert.throws(()=>testUrl(url,'membership'));
 }finally{if(old===undefined)delete process.env.CI;else process.env.CI=old;}
 const left=process.env.IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL,right=process.env.IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL;
 try{process.env.IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL='postgres://remote/production';delete process.env.IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL;
  await assert.rejects(openOutboxDb(),/OUTBOX_REQUIRES_BOTH_TEST_DATABASES/);
 }finally{for(const [key,value] of [['IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL',left],['IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL',right]]){
  if(value===undefined)delete process.env[key];else process.env[key]=value;
 }}
});
test('migration blocks legacy credit eligibility without automatically inventing outbox or receipts',async()=>{
 assert.equal(await reader.hasPaidPeriod(legacy.wallet),false);assert.deepEqual(await counts(legacy),{credits:1,audits:1,outbox:0,receipts:0});
});
test('credit, proof, ceiling, audit and outbox commit together but remain ineligible before ACK',async()=>{
 const a=await authorization({rail:'XMR',ref:'xmr:8'+'1'.repeat(94),refs:[hash(),hash()],amount:'900719925474099300001'});
 assert.equal(await member.applyCredit(a.id),'CREDITED');assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 assert.deepEqual(await counts(a),{credits:1,audits:1,outbox:1,receipts:0});const row=(await rows())[0];
 assert.equal(row.payload_json.authorization.expected_atomic,'900719925474099300001');assert.equal(row.payload_json.member.locked_max_rate_usdc,'49');
 assert.equal(row.payload_json.transfer_claims.length,2);assert.equal(row.event_id_text,a.id);assert.doesNotThrow(()=>j.eventText(wire(row)));
});
test('outbox insertion failure rolls back every credit side effect',async()=>{
 const a=await authorization();await db.exec('membership',`CREATE FUNCTION imperian_membership.fail_outbox_ci() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'CI_OUTBOX_FAILURE'; END $$;
  CREATE TRIGGER fail_outbox_ci BEFORE INSERT ON imperian_membership.outbox FOR EACH ROW EXECUTE FUNCTION imperian_membership.fail_outbox_ci();`);
 try{await assert.rejects(member.applyCredit(a.id),/CI_OUTBOX_FAILURE/);assert.deepEqual(await counts(a),{credits:0,audits:0,outbox:0,receipts:0});
  assert.equal((await db.query('membership','SELECT 1 FROM imperian_membership.members WHERE wallet_address=$1',[a.wallet])).rows.length,0);
  assert.equal((await db.query('membership','SELECT 1 FROM imperian_membership.transfer_claims WHERE authorization_id=$1',[a.id])).rows.length,0);
 }finally{await db.exec('membership','DROP TRIGGER fail_outbox_ci ON imperian_membership.outbox; DROP FUNCTION imperian_membership.fail_outbox_ci()');}
});
test('rollback before membership commit leaves no publishable work',async()=>{
 const a=await authorization();await db.exec('membership','BEGIN');try{await new PgMembershipStore(owner).applyCredit(a.id);
  assert.equal((await counts(a)).outbox,1);}finally{await db.exec('membership','ROLLBACK');}
 assert.deepEqual(await counts(a),{credits:0,audits:0,outbox:0,receipts:0});
});
test('pending outbox survives store reopen and journal publication alone cannot enable eligibility',async()=>{
 const a=await authorization();await member.applyCredit(a.id);await db.reopen();
 assert.equal((await counts(a)).outbox,1);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 const e=env();assert.equal((await o.publishPending(e)).status,'JOURNALED_PENDING_VERIFICATION');assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 const head=(await e.journalReader.read()).head;assert.equal((await o.publishPending(e)).status,'ALREADY_JOURNALED');assert.deepEqual((await e.journalReader.read()).head,head);
 assert.equal((await ack(e)).status,'ACKNOWLEDGED');assert.equal(await reader.hasPaidPeriod(a.wallet),true);
 assert.equal(await member.applyCredit(a.id),'DUPLICATE');assert.deepEqual(await counts(a),{credits:1,audits:1,outbox:1,receipts:1});
});
test('journal outage retains stable pending work and denies new paid periods',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env();
 await assert.rejects(o.publishPending({...e,journalWriter:{stream,epoch,append:async()=>{throw Error('JOURNAL_DOWN');}}}),/JOURNAL_DOWN/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);assert.equal((await rows())[0].event_id_text,a.id);
});
test('lost journal COMMIT acknowledgment retries the same event without a second append',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env(),before=(await e.journalReader.read()).entries.length;
 const uncertain={stream,epoch,append:async(...args)=>{await e.journalWriter.append(...args);throw Error('JOURNAL_ACK_UNKNOWN');}};
 await assert.rejects(o.publishPending({...e,journalWriter:uncertain}),/JOURNAL_ACK_UNKNOWN/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);assert.equal((await o.publishPending(e)).status,'ALREADY_JOURNALED');
 assert.equal((await e.journalReader.read()).entries.length,before+1);await ack(e);assert.equal(await reader.hasPaidPeriod(a.wallet),true);
});
test('invalid signatures or coverage cannot reach the membership ACK connection',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env();await o.publishPending(e);const p=proof(await e.journalReader.read());let calls=0;
 const connection={query:async()=>{calls++;throw Error('SHOULD_NOT_BE_CALLED');}};
 await assert.rejects(o.acknowledgeVerified({...e,ackClient:connection},{...p.signed,signature:'a'.repeat(86)},p.policy));
 await assert.rejects(o.acknowledgeVerified({...e,ackClient:connection},p.signed,{...p.policy,coverage:{...p.policy.coverage,XMR:'other'}}));
 assert.equal(calls,0);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('ACK role rejects wrong stream, body and entry hash; relay cannot invent an ACK',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env();await o.publishPending(e);
 await assert.rejects(rawAck(e,a.id,{1:uuid()}),/OUTBOX_WRONG_STREAM/);
 await assert.rejects(rawAck(e,a.id,{5:'a'.repeat(64)}),/OUTBOX_WRONG_HASH/);
 await assert.rejects(rawAck(e,a.id,{6:'{}'}),/OUTBOX_WRONG_EVENT/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);await ack(e);
 assert.equal((await rawAck(e,a.id)).rows[0].result,'DUPLICATE');assert.equal((await counts(a)).receipts,1);
});
test('failure before ACK commit rolls back receipt and keeps eligibility false',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env();await o.publishPending(e);
 const fail={query:async(sql,...args)=>{if(sql==='COMMIT')throw Error('ACK_BEFORE_COMMIT');return e.ackClient.query(sql,...args);}};
 const p=proof(await e.journalReader.read());await assert.rejects(o.acknowledgeVerified({...e,ackClient:fail},p.signed,p.policy),/ACK_BEFORE_COMMIT/);
 assert.equal((await counts(a)).receipts,0);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('lost ACK commit response does not create a second credit, receipt or audit',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const e=env();await o.publishPending(e);let once=true;
 const uncertain={query:async(sql,...args)=>{const r=await e.ackClient.query(sql,...args);if(sql==='COMMIT'&&once){once=false;throw Error('ACK_RESPONSE_LOST');}return r;}};
 const p=proof(await e.journalReader.read());await assert.rejects(o.acknowledgeVerified({...e,ackClient:uncertain},p.signed,p.policy),/ACK_RESPONSE_LOST/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),true);assert.equal((await ack(e)).status,'EMPTY');
 assert.deepEqual(await counts(a),{credits:1,audits:1,outbox:1,receipts:1});
 await db.reopen();assert.equal(await reader.hasPaidPeriod(a.wallet),true);assert.equal((await counts(a)).receipts,1);
});
test('revocation is immediate during journal outage and remains denied after ACK',async()=>{
 const a=await authorization();await member.applyCredit(a.id);await drain();assert.equal(await reader.hasPaidPeriod(a.wallet),true);
 await operator.revoke(a.wallet,uuid(),hash());assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 const e=env();await assert.rejects(o.publishPending({...e,journalWriter:{stream,epoch,append:async()=>{throw Error('OFFLINE');}}}),/OFFLINE/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);await drain();assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('a pending future renewal preserves the already acknowledged current period and original ceiling',async()=>{
 const a=await authorization();await member.applyCredit(a.id);await drain();
 const first=(await db.query('membership','SELECT payload FROM imperian_membership.outbox WHERE event_id=$1',[a.id])).rows[0].payload;
 const b=await authorization({wallet:a.wallet,publicRate:99,rate:49,start:a.end,end:new Date(a.end.getTime()+30*day)});await member.applyCredit(b.id);
 assert.equal(await reader.hasPaidPeriod(a.wallet),true);assert.equal((await counts(b)).receipts,0);
 const second=(await rows())[0];assert.equal(second.payload_json.member.locked_max_rate_usdc,'49');
 assert.deepEqual((await db.query('membership','SELECT payload FROM imperian_membership.outbox WHERE event_id=$1',[a.id])).rows[0].payload,first);
});
test('out-of-order tail ACK cannot bypass an unacknowledged earlier credit',async()=>{
 const start=new Date(Date.now()-120000),end=new Date(Date.now()-60000),a=await authorization({at:start,end});await member.applyCredit(a.id);
 const b=await authorization({wallet:a.wallet});await member.applyCredit(b.id);const e=env();let head=(await e.journalReader.read()).head;
 for(const row of await rows())head=await e.journalWriter.append(head,wire(row));
 await rawAck(e,b.id);assert.equal(await reader.hasPaidPeriod(a.wallet),false);await ack(e);assert.equal(await reader.hasPaidPeriod(a.wallet),true);
});
test('verified ACK cannot revive an expired paid period',async()=>{
 const at=new Date(Date.now()-40*day),a=await authorization({at,end:new Date(at.getTime()+30*day)});
 await member.applyCredit(a.id);await drain();assert.equal((await counts(a)).receipts,1);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('binding absence and cross-stream relay fail closed without dropping outbox work',async()=>{
 const a=await authorization();await member.applyCredit(a.id);
 await db.query('membership','DELETE FROM imperian_membership.journal_binding');
 try{assert.equal(await reader.hasPaidPeriod(a.wallet),false);await assert.rejects(o.publishPending(env()),/OUTBOX_JOURNAL_NOT_BOUND/);}
 finally{await db.query('membership','INSERT INTO imperian_membership.journal_binding(stream_id,epoch) VALUES($1,$2)',[stream,epoch]);}
 const e=env();await assert.rejects(o.publishPending({...e,journalWriter:{stream:uuid(),epoch}}),/OUTBOX_JOURNAL_BINDING/);
});
test('mismatching existing journal event is rejected rather than overwritten',async()=>{
 const a=await authorization();await member.applyCredit(a.id);const row=(await rows())[0],e=env(),b=await e.journalReader.read();
 const bad=wire(row);bad.payload={wrong:'record'};b.entries.push({text:j.eventText(bad)});
 await assert.rejects(o.publishPending({...e,journalReader:{stream,epoch,read:async()=>b}}),/OUTBOX_JOURNAL_CONFLICT/);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('writer, reader, operator, relay and auth roles cannot forge ACKs or edit outbox/receipts',async()=>{
 for(const role of ['membership_writer','membership_reader','membership_operator','outbox_reader','imperian_auth_runtime']){
  const c=db.as('membership',role);await assert.rejects(c.query(`SELECT imperian_membership.acknowledge_journal('${uuid()}','${stream}','${epoch}',1,'${j.ZERO}','${j.ZERO}','{}','{}')`),e=>e.code==='42501');
  for(const sql of ['DELETE FROM imperian_membership.outbox','UPDATE imperian_membership.journal_receipts SET sequence=1',
   'UPDATE imperian_membership.journal_binding SET epoch=gen_random_uuid()'])await assert.rejects(c.query(sql),e=>e.code==='42501');
 }
 await assert.rejects(db.as('membership','journal_ack').query(`SELECT imperian_membership.apply_credit('${uuid()}')`),e=>e.code==='42501');
 const grants=await db.query('membership',`SELECT 1 FROM information_schema.role_table_grants WHERE table_schema='imperian_membership'
  AND grantee IN ('outbox_reader','journal_ack','PUBLIC')`);assert.equal(grants.rows.length,0);
 for(const [role,fn] of [['outbox_reader','read_pending_outbox'],['journal_ack','acknowledge_journal']]){
  const functions=(await db.as('membership',role).query(`SELECT routine_name FROM information_schema.role_routine_grants
   WHERE grantee=current_user AND specific_schema='imperian_membership'`)).rows.map(x=>x.routine_name);assert.deepEqual(functions,[fn]);
 }
});
test('PostgreSQL concurrent relays persist exactly one journal entry for the pending event',async t=>{
 if(!db.real){t.skip('Requires proposed two-service PostgreSQL outbox CI job');return;}
 const a=await authorization();await member.applyCredit(a.id);const results=await Promise.allSettled([o.publishPending(env('one')),o.publishPending(env('two'))]);
 assert.ok(results.some(r=>r.status==='fulfilled'));const b=await env().journalReader.read();
 assert.equal(b.entries.filter(r=>JSON.parse(r.text).event_id===a.id).length,1);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
});
test('PostgreSQL concurrent verifiers record one ACK without extending the paid period twice',async t=>{
 if(!db.real){t.skip('Requires proposed two-service PostgreSQL outbox CI job');return;}
 const a=await authorization();await member.applyCredit(a.id);await o.publishPending(env());const p=proof(await env().journalReader.read());
 const results=await Promise.all([o.acknowledgeVerified(env('ackone'),p.signed,p.policy),o.acknowledgeVerified(env('acktwo'),p.signed,p.policy)]);
 assert.ok(results.some(r=>r.status==='ACKNOWLEDGED'));assert.equal((await counts(a)).receipts,1);
 assert.equal(await reader.hasPaidPeriod(a.wallet),true);
});
