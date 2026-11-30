'use strict';
// CI-only reconstruction profile for this producer schema. No application imports.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const j=require('../../lib/imperian-reconciliation-journal'),o=require('../../lib/imperian-membership-outbox');
const {PgMembershipStore}=require('../../lib/imperian-membership-store');
const roles={membership:['membership_writer','membership_reader','membership_operator','outbox_reader','journal_ack','imperian_auth_runtime'],journal:['journal_writer','journal_reader']};
const financial=['price_decisions','settlement_authorizations','members','credits','transfer_claims','revocations','audit_events'];
const tables={membership:[...financial,'journal_binding','outbox','journal_receipts'],journal:['heads','entries']};
const uuid=()=>crypto.randomUUID(),hash=()=>crypto.randomBytes(32).toString('hex'),day=86400000;
const canon=x=>j.canonical(x);
function sorted(rows){return rows.slice().sort((a,b)=>canon(a).localeCompare(canon(b),'en'));}
const numeric={price_decisions:['rate_usdc'],settlement_authorizations:['rate_usdc','expected_atomic','confirmed_atomic'],members:['locked_max_rate_usdc'],
 outbox:['outbox_order'],journal_receipts:['sequence','checkpoint_sequence'],heads:['sequence'],entries:['sequence']};
async function snapshot(db,side){const state={};for(const t of tables[side]){
 const extra=(numeric[t]||[]).map(k=>`'${k}',t.${k}::text`).join(',');
 state[t]=sorted((await db.query(side,`SELECT to_jsonb(t)${extra?'||jsonb_build_object('+extra+')':''} AS record FROM ${side==='membership'?'imperian_membership':'imperian_journal'}.${t} t`)).rows.map(r=>r.record));
 }return state;}
function equal(a,b){assert.equal(canon(a),canon(b));}
async function grant(db){
 await db.exec('membership',`REVOKE ALL ON SCHEMA imperian_membership FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA imperian_membership FROM PUBLIC; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_membership FROM PUBLIC;
  GRANT USAGE ON SCHEMA imperian_membership TO membership_writer,membership_reader,membership_operator,outbox_reader,journal_ack;
  GRANT EXECUTE ON FUNCTION imperian_membership.apply_credit(uuid) TO membership_writer;
  GRANT EXECUTE ON FUNCTION imperian_membership.has_paid_period(text) TO membership_reader;
  GRANT EXECUTE ON FUNCTION imperian_membership.revoke_member(text,uuid,text) TO membership_operator;
  GRANT EXECUTE ON FUNCTION imperian_membership.read_pending_outbox(integer) TO outbox_reader;
  GRANT EXECUTE ON FUNCTION imperian_membership.acknowledge_journal(uuid,uuid,uuid,bigint,text,text,text,text) TO journal_ack;`);
 await db.exec('journal',`REVOKE ALL ON SCHEMA imperian_journal FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA imperian_journal FROM PUBLIC; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_journal FROM PUBLIC;
  GRANT USAGE ON SCHEMA imperian_journal TO journal_writer,journal_reader;
  GRANT EXECUTE ON FUNCTION imperian_journal.append_event(uuid,uuid,bigint,text,text) TO journal_writer;
  GRANT EXECUTE ON FUNCTION imperian_journal.read_head(uuid),imperian_journal.read_entries(uuid,bigint,integer) TO journal_reader;`);
}
async function permissions(db){
 const functions={membership_writer:['apply_credit'],membership_reader:['has_paid_period'],membership_operator:['revoke_member'],
  outbox_reader:['read_pending_outbox'],journal_ack:['acknowledge_journal'],imperian_auth_runtime:[],journal_writer:['append_event'],journal_reader:['read_entries','read_head']};
 for(const side of Object.keys(roles)){
  const schema=side==='membership'?'imperian_membership':'imperian_journal';
  assert.equal((await db.query(side,'SELECT 1 FROM information_schema.routine_privileges WHERE specific_schema=$1 AND grantee=$2',[schema,'PUBLIC'])).rows.length,0);
  for(const role of roles[side]){
   const flags=(await db.query(side,`SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1`,[role])).rows[0];
   for(const value of Object.values(flags))assert.equal(value,false);
   assert.equal((await db.query(side,'SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)',[role])).rows.length,0);
   assert.equal((await db.query(side,'SELECT 1 FROM information_schema.role_table_grants WHERE table_schema=$1 AND grantee=$2',[schema,role])).rows.length,0);
   const grants=(await db.query(side,'SELECT routine_name FROM information_schema.role_routine_grants WHERE specific_schema=$1 AND grantee=$2',[schema,role])).rows.map(r=>r.routine_name).sort();
   assert.deepEqual(grants,functions[role]);
  }
 }
}
async function schemaIdentity(db){const result={};for(const side of Object.keys(roles)){
 const schema=side==='membership'?'imperian_membership':'imperian_journal';
 result[side]=(await db.query(side,`SELECT p.proname AS name,pg_get_function_identity_arguments(p.oid) AS arguments,
  pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname=$1 ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)`,[schema])).rows;
 }return result;}
async function authorization(ctx,fields={}){
 const at=fields.at||new Date(Date.now()-10000),decision=hash(),publicRate=fields.publicRate||49;
 await ctx.db.query('membership','INSERT INTO imperian_membership.price_decisions VALUES($1,$2,$3,$4,$5)',
  [decision,publicRate,new Date(at.getTime()-day),new Date(at.getTime()+day),hash()]);
 const a={id:uuid(),invoice:uuid(),wallet:'0x'+crypto.randomBytes(20).toString('hex'),rail:'USDC_POLYGON',ref:'0x'+hash()+':0',rate:publicRate,
  at,start:at,end:new Date(at.getTime()+30*day),...fields};a.refs=fields.refs||[a.ref];
 await ctx.db.query('membership',`INSERT INTO imperian_membership.settlement_authorizations VALUES
  ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)`,[a.id,a.invoice,a.wallet,a.rail,a.ref,a.refs,decision,a.rate,
   new Date(at.getTime()-1000),new Date(at.getTime()+60000),at,a.start,a.end,hash(),fields.amount||String(a.rate*1000000)]);return a;
}
async function create(db){
 await db.installOutbox();const ctx={db,stream:uuid(),epoch:uuid(),open:true,expected:new Set(),floor:{sequence:'0',hash:j.ZERO},keys:crypto.generateKeyPairSync('ed25519')};
 await db.bind(ctx.stream,ctx.epoch);ctx.publicKey=ctx.keys.publicKey.export({format:'pem',type:'spki'});
 ctx.owner={query:(...args)=>db.query('membership',...args)};
 ctx.journalOwner=new j.PgReconciliationJournal({query:(...args)=>db.query('journal',...args)},ctx.stream,ctx.epoch);
 ctx.services={writer:new PgMembershipStore(db.as('membership','membership_writer')),reader:new PgMembershipStore(db.as('membership','membership_reader')),
  operator:new PgMembershipStore(db.as('membership','membership_operator'))};
 ctx.io={outboxReader:db.as('membership','outbox_reader'),ackClient:db.as('membership','journal_ack'),
  journalReader:new j.PgReconciliationJournal(db.as('journal','journal_reader'),ctx.stream,ctx.epoch),
  journalWriter:new j.PgReconciliationJournal(db.as('journal','journal_writer'),ctx.stream,ctx.epoch)};
 ctx.api={read:async wallet=>{held(ctx);return ctx.services.reader.hasPaidPeriod(wallet);},
  credit:async id=>{held(ctx);const r=await ctx.services.writer.applyCredit(id);ctx.expected.add(id);return r;},
  revoke:async wallet=>{held(ctx);const id=uuid();await ctx.services.operator.revoke(wallet,id,hash());ctx.expected.add(id);return id;},
  publish:async()=>{held(ctx);return o.publishPending(ctx.io);},ack:async()=>{held(ctx);const p=issue(ctx,await ctx.io.journalReader.read());return o.acknowledgeVerified(ctx.io,p.signed,p.policy);}};
 await permissions(db);ctx.schema=await schemaIdentity(db);return ctx;
}
function held(ctx){if(!ctx.open)throw Error('CI_INTEGRATED_RECOVERY_HELD');}
function coverage(ctx){return {PRICING:'ci-reviewed-cut',USDC_POLYGON:'ci-finalized-cut',XMR:'ci-unlocked-cut',
 MEMBERSHIP:'ci-committed:'+ctx.expected.size+':'+crypto.createHash('sha256').update([...ctx.expected].sort().join('\n')).digest('hex')};}
function issue(ctx,bundle,{allowIncomplete=false}={}){
 const ids=bundle.entries.map(r=>JSON.parse(r.text).event_id);
 if(!allowIncomplete)assert.deepEqual(ids.slice().sort(),[...ctx.expected].sort(),'CI_SOURCE_CUT_INCOMPLETE');
 const now=Date.now(),counts=Object.fromEntries(j.SOURCES.map(s=>[s,'0']));for(const row of bundle.entries){const e=JSON.parse(row.text);counts[e.source]=(BigInt(counts[e.source])+1n).toString();}
 const policy={stream_id:ctx.stream,epoch:ctx.epoch,issuer_id:'ci-external-fixture-issuer',key_id:'ci-key-1',public_key:ctx.publicKey,request_nonce:hash(),
  coverage:coverage(ctx),minimum:{...ctx.floor},now_ms:now,max_entries:1000,max_bytes:8388608};
 const checkpoint={schema_version:'1',stream_id:ctx.stream,epoch:ctx.epoch,issuer_id:policy.issuer_id,key_id:policy.key_id,request_nonce:policy.request_nonce,
  issued_at:new Date(now-1000).toISOString(),expires_at:new Date(now+60000).toISOString(),head:bundle.head,coverage:policy.coverage,event_counts:counts};
 const signed={checkpoint,signature:crypto.sign(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+canon(checkpoint)),ctx.keys.privateKey).toString('base64url')};
 return {signed,policy};
}
async function drain(ctx){for(let i=0;i<100;i++){
 const rows=(await ctx.io.outboxReader.query('SELECT * FROM imperian_membership.read_pending_outbox(1)')).rows;if(!rows.length)return;
 await ctx.api.publish();await ctx.api.ack();
 }throw Error('CI_DRAIN_LIMIT');}
// A checkpoint is requested only after the fixture's known complete source cut
// has been published; multiple pending records are published/ACKed in source order.
async function one(ctx){await ctx.api.publish();const bundle=await ctx.io.journalReader.read();
 const p=issue(ctx,bundle);await o.acknowledgeVerified(ctx.io,p.signed,p.policy);}
async function seed(ctx){
 ctx.a=await authorization(ctx);await ctx.api.credit(ctx.a.id);await one(ctx);
 const old=new Date(Date.now()-40*day);ctx.expired=await authorization(ctx,{at:old,end:new Date(old.getTime()+30*day)});await ctx.api.credit(ctx.expired.id);await one(ctx);
 ctx.pending=await authorization(ctx,{publicRate:30,rail:'XMR',ref:'xmr:8'+'1'.repeat(94),refs:[hash(),hash()],amount:'900719925474099300001'});
 await ctx.api.credit(ctx.pending.id);assert.equal(await ctx.api.read(ctx.pending.wallet),false);
}
async function afterBackup(ctx){
 await one(ctx);await ctx.api.revoke(ctx.a.wallet);await one(ctx);
 ctx.b=await authorization(ctx,{publicRate:30});await ctx.api.credit(ctx.b.id);await one(ctx);
 ctx.renewal=await authorization(ctx,{wallet:ctx.b.wallet,publicRate:99,rate:30,start:ctx.b.end,end:new Date(ctx.b.end.getTime()+30*day)});
 await ctx.api.credit(ctx.renewal.id);await one(ctx);
 ctx.c=await authorization(ctx);await ctx.api.credit(ctx.c.id);await ctx.api.publish();assert.equal(await ctx.api.read(ctx.c.wallet),false);
 const bundle=await ctx.io.journalReader.read(),p=issue(ctx,bundle);j.verifyCompleteJournal(bundle,p.signed,p.policy);ctx.floor={...bundle.head};
 return canon({bundle,...p.signed});
}
function verifiedExport(ctx,text){
 const archive=JSON.parse(text),{bundle,checkpoint,signature}=archive;
 assert.equal(checkpoint.issuer_id,'ci-external-fixture-issuer');assert.equal(checkpoint.key_id,'ci-key-1');
 assert.ok(crypto.verify(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+canon(checkpoint)),ctx.publicKey,Buffer.from(signature,'base64url')));
 equal(bundle.head,ctx.floor);equal(checkpoint.head,ctx.floor);
 const fresh=issue(ctx,bundle);j.verifyCompleteJournal(bundle,fresh.signed,fresh.policy);return bundle;
}
async function freeze(ctx){ctx.open=false;await ctx.db.reopen();
 for(const side of Object.keys(roles))for(const role of roles[side]){
  await ctx.db.query(side,`ALTER ROLE ${role} NOLOGIN`);
  await ctx.db.query(side,'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()',[role]);
 }await blocked(ctx);
}
async function blocked(ctx){assert.equal(ctx.open,false);
 for(const [side,names] of Object.entries(roles))for(const name of names){const r=(await ctx.db.query(side,'SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[name])).rows[0];assert.equal(r.rolcanlogin,false);}
 await assert.rejects(ctx.api.read(ctx.a.wallet),/CI_INTEGRATED_RECOVERY_HELD/);
 await assert.rejects(ctx.api.credit(ctx.a.id),/CI_INTEGRATED_RECOVERY_HELD/);
}
const pkeys={price_decisions:'decision_id',settlement_authorizations:'authorization_id',members:'wallet_address',credits:'authorization_id',
 transfer_claims:'rail,transfer_ref',revocations:'wallet_address',audit_events:'event_id',outbox:'event_id'};
function project(bundle){const maps=Object.fromEntries([...financial,'outbox'].map(t=>[t,new Map()]));
 const put=(t,row)=>{assert.ok(row&&typeof row==='object');const key=pkeys[t].split(',').map(k=>row[k]).join('\n'),old=maps[t].get(key);
  if(old&&t!=='members')equal(old,row);
  if(old&&t==='members'){assert.equal(old.locked_max_rate_usdc,row.locked_max_rate_usdc,'CI_ORIGINAL_CEILING_CONFLICT');assert.equal(old.created_at,row.created_at);}
  maps[t].set(key,row);};
 for(const entry of bundle.entries){const e=JSON.parse(entry.text),p=e.payload;
  assert.equal(e.source,'MEMBERSHIP');assert.equal(e.source_event_id,e.event_id);assert.equal(p.outbox_schema,'1');
  assert.equal(p.audit.event_id,e.event_id);assert.equal(p.member.wallet_address,p.audit.wallet_address);
  if(e.kind==='CREDIT_COMMITTED'){
   assert.ok(!maps.revocations.has(p.member.wallet_address),'CI_CREDIT_AFTER_REVOCATION');
   assert.equal(p.credit.authorization_id,e.event_id);assert.equal(p.authorization.authorization_id,e.event_id);assert.equal(p.audit.kind,'CREDIT');
   assert.equal(p.credit.wallet_address,p.member.wallet_address);assert.equal(p.authorization.wallet_address,p.member.wallet_address);
   assert.equal(p.credit.period_start,p.authorization.period_start);assert.equal(p.credit.period_end,p.authorization.period_end);
   assert.equal(p.member.paid_through,p.credit.period_end);assert.equal(p.price_decision.decision_id,p.authorization.decision_id);
   const prior=maps.members.get(p.member.wallet_address),publicRate=p.price_decision.rate_usdc;
   assert.ok(['30','49','99','199','300'].includes(publicRate));
   assert.equal(p.authorization.rate_usdc,String(Math.min(Number(prior?.locked_max_rate_usdc??publicRate),Number(publicRate))));
   assert.equal(p.member.locked_max_rate_usdc,prior?.locked_max_rate_usdc??p.authorization.rate_usdc);
   assert.equal(typeof p.authorization.expected_atomic,'string');assert.equal(typeof p.authorization.confirmed_atomic,'string');
   put('price_decisions',p.price_decision);put('settlement_authorizations',p.authorization);put('credits',p.credit);
   assert.equal(p.transfer_claims.length,p.authorization.transfer_refs.length);
   for(const claim of p.transfer_claims){assert.equal(claim.authorization_id,e.event_id);assert.equal(claim.rail,p.authorization.rail);
    assert.ok(p.authorization.transfer_refs.includes(claim.transfer_ref));put('transfer_claims',claim);}
  }else{assert.equal(e.kind,'MEMBERSHIP_REVOKED');assert.equal(p.audit.kind,'REVOKE');assert.equal(p.revocation.revocation_id,e.event_id);
   assert.equal(p.revocation.wallet_address,p.member.wallet_address);put('revocations',p.revocation);}
  put('members',p.member);put('audit_events',p.audit);
  put('outbox',{event_id:e.event_id,wallet_address:p.member.wallet_address,kind:e.kind,occurred_at:e.occurred_at,payload:p});
 }return Object.fromEntries(Object.entries(maps).map(([t,m])=>[t,sorted([...m.values()])]));
}
async function validateState(ctx,bundle){const expected=project(bundle),actual=await snapshot(ctx.db,'membership');
 for(const t of financial)equal(actual[t],expected[t]);
 equal(actual.outbox.map(({outbox_order,...r})=>r).sort((a,b)=>canon(a).localeCompare(canon(b),'en')),expected.outbox);
 assert.equal(actual.journal_binding.length,1);assert.equal(actual.journal_binding[0].stream_id,ctx.stream);assert.equal(actual.journal_binding[0].epoch,ctx.epoch);
 const entries=new Map(bundle.entries.map(e=>[JSON.parse(e.text).event_id,e]));
 for(const r of actual.journal_receipts){const entry=entries.get(r.event_id);assert.ok(entry);assert.equal(r.stream_id,ctx.stream);assert.equal(r.epoch,ctx.epoch);
  assert.equal(r.sequence,entry.sequence);assert.equal(r.entry_hash,entry.hash);assert.equal(r.previous_hash,entry.previous_hash);
  assert.equal(r.checkpoint_sha256,crypto.createHash('sha256').update(r.checkpoint_text).digest('hex'));
  const signed=JSON.parse(r.checkpoint_text),c=signed.checkpoint;assert.equal(c.stream_id,ctx.stream);assert.equal(c.epoch,ctx.epoch);
  assert.equal(c.issuer_id,'ci-external-fixture-issuer');assert.equal(c.key_id,'ci-key-1');assert.equal(c.head.sequence,r.checkpoint_sequence);assert.equal(c.head.hash,r.checkpoint_hash);
  const prefix=bundle.entries[Number(BigInt(r.checkpoint_sequence)-1n)];assert.ok(prefix);assert.equal(prefix.hash,r.checkpoint_hash);
  assert.ok(crypto.verify(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+canon(c)),ctx.publicKey,Buffer.from(signed.signature,'base64url')));
 }
 assert.equal((await ctx.db.query('membership',`SELECT tgenabled FROM pg_trigger WHERE tgname='membership_outbox_after_audit' AND NOT tgisinternal`)).rows[0]?.tgenabled,'O');
 return actual;
}
async function reconstructMembership(ctx){assert.equal(ctx.open,false);const bundle=await ctx.journalOwner.read(),p=issue(ctx,bundle);
 j.verifyCompleteJournal(bundle,p.signed,p.policy);const expected=project(bundle),db=ctx.db;
 await db.exec('membership','BEGIN');try{
  await db.exec('membership','SET LOCAL synchronous_commit=on; ALTER TABLE imperian_membership.audit_events DISABLE TRIGGER membership_outbox_after_audit');
  for(const t of financial)for(const row of expected[t]){
   await db.query('membership',`INSERT INTO imperian_membership.${t} SELECT * FROM jsonb_populate_record(NULL::imperian_membership.${t},$1::jsonb)
    ON CONFLICT (${pkeys[t]}) DO NOTHING`,[JSON.stringify(row)]);
   if(t==='members'){
    const r=await db.query('membership',`UPDATE imperian_membership.members SET paid_through=greatest(paid_through,$2::timestamptz)
     WHERE wallet_address=$1 AND locked_max_rate_usdc IS NOT DISTINCT FROM $3::integer AND created_at=$4::timestamptz RETURNING wallet_address`,
     [row.wallet_address,row.paid_through,row.locked_max_rate_usdc,row.created_at]);assert.equal(r.rows.length,1,'CI_ORIGINAL_CEILING_CONFLICT');
   }
  }
  for(const row of expected.outbox)await db.query('membership',`INSERT INTO imperian_membership.outbox(event_id,wallet_address,kind,occurred_at,payload)
   SELECT event_id,wallet_address,kind,occurred_at,payload FROM jsonb_populate_record(NULL::imperian_membership.outbox,$1::jsonb) ON CONFLICT(event_id) DO NOTHING`,[JSON.stringify(row)]);
  await db.exec('membership','ALTER TABLE imperian_membership.audit_events ENABLE TRIGGER membership_outbox_after_audit');
  await validateState(ctx,bundle); // Validate old receipts before adding missing ones.
  for(const entry of bundle.entries){const event=JSON.parse(entry.text);
   await db.query('membership','SELECT imperian_membership.acknowledge_journal($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5,$6,$7,$8)',
    [event.event_id,ctx.stream,ctx.epoch,entry.sequence,entry.previous_hash,entry.hash,entry.text,canon(p.signed)]);
  }
  const state=await validateState(ctx,bundle);assert.equal(state.journal_receipts.length,bundle.entries.length);
  await db.exec('membership','COMMIT');
 }catch(e){await db.exec('membership','ROLLBACK');throw e;}
 await blocked(ctx);
}
async function reconstructJournal(ctx,text){assert.equal(ctx.open,false);const target=verifiedExport(ctx,text),current=await ctx.journalOwner.read();
 assert.ok(current.entries.length<=target.entries.length,'CI_EXPORT_BEHIND_JOURNAL');
 for(let i=0;i<current.entries.length;i++)equal(current.entries[i],target.entries[i]);
 await ctx.db.exec('journal','BEGIN');try{
  await ctx.db.exec('journal','SET LOCAL synchronous_commit=on');let head=current.head;
  for(const e of target.entries.slice(current.entries.length)){
   const r=(await ctx.db.query('journal','SELECT * FROM imperian_journal.append_event($1::uuid,$2::uuid,$3::bigint,$4,$5)',
    [ctx.stream,ctx.epoch,head.sequence,head.hash,e.text])).rows[0];assert.equal(r.sequence_text,e.sequence);assert.equal(r.entry_hash_text,e.hash);head={sequence:e.sequence,hash:e.hash};
  }
  equal(head,target.head);await ctx.db.exec('journal','COMMIT');
 }catch(e){await ctx.db.exec('journal','ROLLBACK');throw e;}
 equal(await ctx.journalOwner.read(),target);await blocked(ctx);
}
async function qualifyAndOpen(ctx){assert.equal(ctx.open,false);try{
 const bundle=await ctx.journalOwner.read(),p=issue(ctx,bundle);j.verifyCompleteJournal(bundle,p.signed,p.policy);
 const state=await validateState(ctx,bundle);assert.equal(state.journal_receipts.length,bundle.entries.length);
 equal(await schemaIdentity(ctx.db),ctx.schema);
 await grant(ctx.db);await permissions(ctx.db);await blocked(ctx);
 for(const side of Object.keys(roles))for(const role of roles[side])await ctx.db.query(side,`ALTER ROLE ${role} LOGIN`);
 ctx.floor={...bundle.head};ctx.open=true;
 }catch(e){ctx.open=false;for(const side of Object.keys(roles))for(const role of roles[side])await ctx.db.query(side,`ALTER ROLE ${role} NOLOGIN`).catch(()=>{});throw e;}
}
async function replaceEmbedded(ctx,side,state){assert.equal(ctx.open,false);const schema=side==='membership'?'imperian_membership':'imperian_journal';
 await ctx.db.exec(side,'DROP SCHEMA '+schema+' CASCADE');
 const migration=name=>fs.readFileSync(path.join(__dirname,'../../migrations',name),'utf8');
 if(side==='membership'){await ctx.db.exec(side,migration('imperian-membership-v1.sql'));await ctx.db.exec(side,migration('imperian-membership-outbox-v1.sql'));
  await ctx.db.exec(side,'ALTER TABLE imperian_membership.audit_events DISABLE TRIGGER membership_outbox_after_audit');
 }else await ctx.db.exec(side,migration('imperian-reconciliation-journal-v1.sql'));
 for(const t of tables[side])for(const row of state[t])await ctx.db.query(side,`INSERT INTO ${schema}.${t} ${t==='outbox'?'OVERRIDING SYSTEM VALUE ':''}
  SELECT * FROM jsonb_populate_record(NULL::${schema}.${t},$1::jsonb)`,[JSON.stringify(row)]);
 if(side==='membership')await ctx.db.exec(side,`ALTER TABLE imperian_membership.audit_events ENABLE TRIGGER membership_outbox_after_audit;
  SELECT setval(pg_get_serial_sequence('imperian_membership.outbox','outbox_order'),coalesce((SELECT max(outbox_order) FROM imperian_membership.outbox),1),EXISTS(SELECT 1 FROM imperian_membership.outbox));`);
}
function sealFile(file,text){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,text);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}assert.equal(fs.readFileSync(file,'utf8'),text);}
async function assertions(ctx){
 assert.equal(await ctx.api.read(ctx.a.wallet),false);assert.equal(await ctx.api.read(ctx.expired.wallet),false);
 for(const member of [ctx.pending,ctx.b,ctx.c])assert.equal(await ctx.api.read(member.wallet),true);
 const before=await snapshot(ctx.db,'membership');assert.equal(await ctx.api.credit(ctx.b.id),'DUPLICATE');equal(await snapshot(ctx.db,'membership'),before);
 // Deliberate replay attempt uses an owner transaction solely for trusted fixture
 // inputs. Rollback removes those inputs too; no unmatched accounting rows remain.
 await ctx.db.exec('membership','BEGIN');try{
  const replay=await authorization(ctx,{rail:'XMR',ref:'xmr:8'+'2'.repeat(94),refs:[ctx.pending.refs[0]],amount:'900719925474099300001'});
  await assert.rejects(new PgMembershipStore(ctx.owner).applyCredit(replay.id),e=>e.code==='23505');
 }finally{await ctx.db.exec('membership','ROLLBACK');}equal(await snapshot(ctx.db,'membership'),before);
}
async function runMatrix(ctx,io){
 const stop=async()=>{await freeze(ctx);await io.blockCheck();};
 const restore=async(side,slot='old')=>{assert.equal(ctx.open,false);await io.restore(side,slot);await blocked(ctx);await io.blockCheck();};
 await stop();await restore('membership');
 assert.equal(await new PgMembershipStore(ctx.owner).hasPaidPeriod(ctx.a.wallet),true);
 await assert.rejects(ctx.api.read(ctx.a.wallet),/CI_INTEGRATED_RECOVERY_HELD/);
 io.passed('membership-only old backup resurrects an ACKed revocation while all consumers remain blocked');
 await ctx.db.query('membership',"UPDATE imperian_membership.journal_receipts SET checkpoint_sha256=repeat('f',64) WHERE event_id=$1",[ctx.a.id]);
 const badReceipt=await snapshot(ctx.db,'membership');await assert.rejects(reconstructMembership(ctx));
 equal(await snapshot(ctx.db,'membership'),badReceipt);await io.blockCheck();
 io.passed('tampered restored receipt fails signature/evidence validation and rolls back reconstruction');
 await restore('membership');
 await ctx.db.query('membership','UPDATE imperian_membership.members SET locked_max_rate_usdc=300 WHERE wallet_address=$1',[ctx.a.wallet]);
 const poisoned=await snapshot(ctx.db,'membership');await assert.rejects(reconstructMembership(ctx),/CI_ORIGINAL_CEILING_CONFLICT/);
 equal(await snapshot(ctx.db,'membership'),poisoned);await io.blockCheck();
 assert.equal((await ctx.db.query('membership',"SELECT tgenabled FROM pg_trigger WHERE tgname='membership_outbox_after_audit' AND NOT tgisinternal")).rows[0].tgenabled,'O');
 io.passed('failed reconstruction rolls back every partial row and trigger change without reopening');
 await restore('membership');await reconstructMembership(ctx);await qualifyAndOpen(ctx);await assertions(ctx);
 io.passed('signed current journal reconstructs membership, exact outbox evidence and missing receipts before guarded reopen');

 await stop();await restore('journal');const oldJournal=await ctx.journalOwner.read();
 assert.equal(await new PgMembershipStore(ctx.owner).hasPaidPeriod(ctx.b.wallet),true); // SQL fact alone cannot qualify recovery.
 assert.throws(()=>issue(ctx,oldJournal),/CI_SOURCE_CUT_INCOMPLETE/);
 const stale=issue(ctx,oldJournal,{allowIncomplete:true});assert.throws(()=>j.verifyCompleteJournal(oldJournal,stale.signed,stale.policy));
 await assert.rejects(qualifyAndOpen(ctx));await io.blockCheck();
 io.passed('journal-only rollback is rejected by external source cut and monotonic floor despite stored membership receipts');
 await reconstructJournal(ctx,io.readExport());await reconstructMembership(ctx);await qualifyAndOpen(ctx);await assertions(ctx);
 io.passed('verified sealed export repairs the journal prefix and preserves replay protection and revocation');

 await stop();await restore('membership');await restore('journal');
 assert.equal(await new PgMembershipStore(ctx.owner).hasPaidPeriod(ctx.a.wallet),true);
 const stalePair=await ctx.journalOwner.read(),badProof=issue(ctx,stalePair,{allowIncomplete:true});
 assert.throws(()=>j.verifyCompleteJournal(stalePair,badProof.signed,badProof.policy));await assert.rejects(qualifyAndOpen(ctx));await io.blockCheck();
 io.passed('mutually consistent old membership and journal backups cannot bypass an independently retained floor');
 const tampered=JSON.parse(io.readExport());tampered.bundle.entries.at(-1).text=tampered.bundle.entries.at(-1).text.replace('CREDIT_COMMITTED','MEMBERSHIP_REVOKED');
 const before=await snapshot(ctx.db,'journal');await assert.rejects(reconstructJournal(ctx,JSON.stringify(tampered)));
 equal(await snapshot(ctx.db,'journal'),before);await io.blockCheck();
 io.passed('tampered external export is rejected without changing restored journal history');
 await reconstructJournal(ctx,io.readExport());await reconstructMembership(ctx);await qualifyAndOpen(ctx);await assertions(ctx);
 io.passed('joint recovery restores ceilings, periods, all transfer claims, revocations, original audits and verified receipt eligibility');

 ctx.d=await authorization(ctx);await ctx.api.credit(ctx.d.id);assert.equal(await ctx.api.read(ctx.d.wallet),false);
 await io.save('membership','pending');await stop();await restore('membership');
 const incomplete=await ctx.journalOwner.read();assert.throws(()=>issue(ctx,incomplete),/CI_SOURCE_CUT_INCOMPLETE/);
 await assert.rejects(reconstructMembership(ctx));await assert.rejects(qualifyAndOpen(ctx));await io.blockCheck();
 io.passed('lost unpublished post-backup outbox event fails source completeness and cannot be invented from the journal');
 await restore('membership','pending');
 const recoveryIo={outboxReader:ctx.owner,journalReader:ctx.journalOwner,journalWriter:ctx.journalOwner};
 assert.equal((await o.publishPending(recoveryIo)).status,'JOURNALED_PENDING_VERIFICATION');
 await reconstructMembership(ctx);await qualifyAndOpen(ctx);await assertions(ctx);assert.equal(await ctx.api.read(ctx.d.wallet),true);
 io.passed('trusted pending backup supplies the missing outbox; publication, fresh proof and durable receipt are required before reopening');
 await freeze(ctx);await io.blockCheck();
}
module.exports={roles,financial,tables,canon,equal,snapshot,grant,permissions,authorization,create,issue,one,drain,seed,afterBackup,verifiedExport,
 freeze,blocked,project,validateState,reconstructMembership,reconstructJournal,qualifyAndOpen,replaceEmbedded,sealFile,runMatrix,assertions,schemaIdentity};
