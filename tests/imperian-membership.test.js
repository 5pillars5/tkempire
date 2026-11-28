'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {PgMembershipStore}=require('../lib/imperian-membership-store');
const {openMembershipDb,testUrl}=require('./helpers/imperian-membership-db');
const id=()=>crypto.randomUUID(),hash=()=>crypto.randomBytes(32).toString('hex');
const wallet=()=>`0x${crypto.randomBytes(20).toString('hex')}`,day=86400000;
let db,writer,reader,operator;
before(async()=>{db=await openMembershipDb();writer=new PgMembershipStore(db.as('membership_writer'));
 reader=new PgMembershipStore(db.as('membership_reader'));operator=new PgMembershipStore(db.as('membership_operator'));});
after(async()=>{if(db)await db.close();});
async function authorization(overrides={}){
 const settled=new Date(Date.now()-10000),decision=hash(),publicRate=overrides.publicRate||49;
 await db.query(`INSERT INTO imperian_membership.price_decisions VALUES($1,$2,$3,$4,$5)`,
  [decision,publicRate,new Date(settled.getTime()-day),new Date(settled.getTime()+day),hash()]);
 const a={id:id(),invoice:id(),wallet:wallet(),rail:'USDC_POLYGON',ref:`0x${hash()}:0`,
  decision,rate:publicRate,quoted:new Date(settled.getTime()-1000),expires:new Date(settled.getTime()+60000),
  settled,start:settled,end:new Date(settled.getTime()+30*day),...overrides};
 a.refs=overrides.refs||[a.ref];
 a.expectedAtomic=overrides.expectedAtomic||String(a.rate*1000000);
 a.confirmedAtomic=overrides.confirmedAtomic||a.expectedAtomic;
 await db.query(`INSERT INTO imperian_membership.settlement_authorizations
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
  [a.id,a.invoice,a.wallet,a.rail,a.ref,a.refs,a.decision,a.rate,a.quoted,a.expires,a.settled,a.start,a.end,hash(),a.expectedAtomic,a.confirmedAtomic]);
 return a;
}
async function counts(w){return (await db.query(`SELECT
 (SELECT count(*)::int FROM imperian_membership.credits WHERE wallet_address=$1) AS credits,
 (SELECT count(*)::int FROM imperian_membership.audit_events WHERE wallet_address=$1) AS events`,[w])).rows[0];}

test('test fixture refuses non-CI, external, alternate database and URL options before connection',()=>{
 const previous=process.env.CI;
 try{delete process.env.CI;assert.throws(()=>testUrl('postgres://localhost:5432/imperian_membership_test'));
  process.env.CI='true';for(const u of ['postgres://remote.example:5432/imperian_membership_test',
   'postgres://localhost:5432/production','postgres://localhost:5433/imperian_membership_test',
   'postgres://localhost:5432/imperian_membership_test?host=remote.example'])assert.throws(()=>testUrl(u));
 }finally{if(previous===undefined)delete process.env.CI;else process.env.CI=previous;}
});
test('unknown wallet is ineligible; caller-controlled grants and missing authorizations cannot create a member',async()=>{
 const w=wallet();assert.equal(await reader.hasPaidPeriod(w),false);
 await assert.rejects(writer.applyCredit(id()));assert.deepEqual(await counts(w),{credits:0,events:0});
 await assert.rejects(reader.hasPaidPeriod('bad'),/INVALID_WALLET/);
});
test('first atomic credit records immutable cap, paid period, transfer claim and audit; replay never extends',async()=>{
 const a=await authorization();assert.equal(await writer.applyCredit(a.id),'CREDITED');
 assert.equal(await reader.hasPaidPeriod(a.wallet.toUpperCase().replace('0X','0x')),true);
 assert.equal(await writer.applyCredit(a.id),'DUPLICATE');assert.deepEqual(await counts(a.wallet),{credits:1,events:1});
 const m=(await db.query('SELECT * FROM imperian_membership.members WHERE wallet_address=$1',[a.wallet])).rows[0];
 assert.equal(m.locked_max_rate_usdc,49);assert.equal(new Date(m.paid_through).getTime(),a.end.getTime());
 assert.equal((await db.query('SELECT * FROM imperian_membership.transfer_claims WHERE authorization_id=$1',[a.id])).rows.length,1);
});
test('renewal follows min(original ceiling, approved public price), preserving the ceiling after a decrease',async()=>{
 const a=await authorization();await writer.applyCredit(a.id);
 const low=await authorization({wallet:a.wallet,publicRate:30,start:a.end,end:new Date(a.end.getTime()+30*day)});
 assert.equal(await writer.applyCredit(low.id),'CREDITED');
 const high=await authorization({wallet:a.wallet,publicRate:99,rate:49,start:low.end,end:new Date(low.end.getTime()+30*day)});
 assert.equal(await writer.applyCredit(high.id),'CREDITED');
 const m=(await db.query('SELECT locked_max_rate_usdc FROM imperian_membership.members WHERE wallet_address=$1',[a.wallet])).rows[0];
 assert.equal(m.locked_max_rate_usdc,49);
});
test('wrong rate, stale price decision, future settlement and overlapping period roll back all state',async()=>{
 const a=await authorization();await writer.applyCredit(a.id);
 for(const override of [{rate:99},{quoted:new Date(Date.now()-3*day)},
  {settled:new Date(Date.now()+5000)},{start:new Date(a.end.getTime()-1)}]){
  const bad=await authorization({wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*day),...override});
  await assert.rejects(writer.applyCredit(bad.id));
 }
 assert.deepEqual(await counts(a.wallet),{credits:1,events:1});
});
test('XMR claims each contributing transaction globally; cross-invoice reuse rolls back the second wallet',async()=>{
 const refs=[hash(),hash()],a=await authorization({rail:'XMR',ref:'xmr:8'+'1'.repeat(94),refs});
 await writer.applyCredit(a.id);
 const b=await authorization({rail:'XMR',ref:'xmr:8'+'2'.repeat(94),refs:[refs[1]]});
 await assert.rejects(writer.applyCredit(b.id),e=>e.code==='23505');
 assert.equal(await reader.hasPaidPeriod(b.wallet),false);assert.deepEqual(await counts(b.wallet),{credits:0,events:0});
 assert.equal((await db.query('SELECT * FROM imperian_membership.members WHERE wallet_address=$1',[b.wallet])).rows.length,0);
});
test('malformed, null, duplicate and noncanonical settlement references cannot be credited',async()=>{
 for(const fields of [{ref:'0x'+hash()+':00'},{refs:[null]},
  {rail:'XMR',ref:'xmr:8'+'3'.repeat(94),refs:['bogus']},
  {rail:'XMR',ref:'xmr:8'+'4'.repeat(94),refs:Array(2).fill('a'.repeat(64))}]){
  const a=await authorization(fields);await assert.rejects(writer.applyCredit(a.id));
  assert.deepEqual(await counts(a.wallet),{credits:0,events:0});
 }
});
test('invoice and rail payment reference cannot be rebound to another authorization',async()=>{
 const a=await authorization();
 await assert.rejects(authorization({invoice:a.invoice}),e=>e.code==='23505');
 await assert.rejects(authorization({ref:a.ref}),e=>e.code==='23505');
});
test('amount and quote constraints reject short coverage, wrong USDC units and late settlement',async()=>{
 for(const bad of [{expectedAtomic:'1'}, {confirmedAtomic:'1'},
  {rail:'XMR',expectedAtomic:'1.1',confirmedAtomic:'2'},
  {end:'infinity'},
  {rail:'XMR',expectedAtomic:'90071992547409930001',confirmedAtomic:'90071992547409930000'},
  {expires:new Date(Date.now()-60000)}])await assert.rejects(authorization(bad),e=>e.code==='23514');
 const a=await authorization({rail:'XMR',ref:'xmr:8'+'5'.repeat(94),refs:[hash()],
  expectedAtomic:'90071992547409930000',confirmedAtomic:'90071992547409930001'});
 assert.equal(await writer.applyCredit(a.id),'CREDITED');
});
test('cap, credit, audit and transfer uniqueness persist across embedded engine or connection-pool reopen',async()=>{
 const a=await authorization();await writer.applyCredit(a.id);await db.reopen();
 assert.equal(await reader.hasPaidPeriod(a.wallet),true);assert.equal(await writer.applyCredit(a.id),'DUPLICATE');
 const m=(await db.query('SELECT locked_max_rate_usdc FROM imperian_membership.members WHERE wallet_address=$1',[a.wallet])).rows[0];
 assert.equal(m.locked_max_rate_usdc,49);assert.deepEqual(await counts(a.wallet),{credits:1,events:1});
 await assert.rejects(authorization({ref:a.ref}),e=>e.code==='23505');
});
test('expired period is denied using database time; renewal after lapse begins at the new settlement',async()=>{
 const old=new Date(Date.now()-40*day),a=await authorization({quoted:new Date(old.getTime()-1000),
  settled:old,expires:new Date(old.getTime()+60000),start:old,end:new Date(old.getTime()+30*day)});
 // Deliberately approved historical decision, set only by fixture owner.
 await db.query('UPDATE imperian_membership.price_decisions SET valid_from=$1 WHERE decision_id=$2',
  [new Date(old.getTime()-day),a.decision]);
 await writer.applyCredit(a.id);assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 const b=await authorization({wallet:a.wallet});await writer.applyCredit(b.id);
 assert.equal(await reader.hasPaidPeriod(a.wallet),true);
});
test('persistent revocation blocks new credits including before first payment; replay does not restore eligibility',async()=>{
 const a=await authorization();await writer.applyCredit(a.id);
 await operator.revoke(a.wallet,id(),hash());await operator.revoke(a.wallet,id(),hash());
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);assert.equal(await writer.applyCredit(a.id),'DUPLICATE');
 const b=await authorization({wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*day)});
 await assert.rejects(writer.applyCredit(b.id),/MEMBERSHIP_REVOKED/);
 const c=await authorization();await operator.revoke(c.wallet,id(),hash());
 await assert.rejects(writer.applyCredit(c.id),/MEMBERSHIP_REVOKED/);
 await db.reopen();assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 assert.deepEqual(await counts(a.wallet),{credits:1,events:2});
});
test('an audit insertion failure rolls back member, credit and transfer claim atomically',async()=>{
 const a=await authorization();
 await db.exec(`CREATE FUNCTION imperian_membership.fail_audit_ci() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'CI_AUDIT_FAILURE'; END $$;
  CREATE TRIGGER fail_audit_ci BEFORE INSERT ON imperian_membership.audit_events
  FOR EACH ROW EXECUTE FUNCTION imperian_membership.fail_audit_ci();`);
 try{await assert.rejects(writer.applyCredit(a.id),/CI_AUDIT_FAILURE/);
  assert.deepEqual(await counts(a.wallet),{credits:0,events:0});
  assert.equal((await db.query('SELECT * FROM imperian_membership.transfer_claims WHERE authorization_id=$1',[a.id])).rows.length,0);
 }finally{await db.exec('DROP TRIGGER fail_audit_ci ON imperian_membership.audit_events; DROP FUNCTION imperian_membership.fail_audit_ci()');}
 assert.equal(await writer.applyCredit(a.id),'CREDITED');
});
test('separate roles cannot edit caps, seed trusted inputs, delete audits, bypass revocation or assume owner',async()=>{
 for(const [role,queries] of Object.entries({
  membership_writer:[`UPDATE imperian_membership.members SET locked_max_rate_usdc=300`,
   `INSERT INTO imperian_membership.price_decisions VALUES('${hash()}',30,now(),now()+interval '1 day','${hash()}')`,
   'DELETE FROM imperian_membership.audit_events','TRUNCATE imperian_membership.credits',
   `SELECT imperian_membership.revoke_member('${wallet()}','${id()}','${hash()}')`,
   'CREATE TABLE imperian_membership.forbidden (x int)','SET ROLE postgres'],
  membership_reader:[`SELECT imperian_membership.apply_credit('${id()}')`,'SELECT * FROM imperian_membership.members'],
  membership_operator:[`SELECT imperian_membership.apply_credit('${id()}')`,'DELETE FROM imperian_membership.revocations'],
  imperian_auth_runtime:[`SELECT imperian_membership.has_paid_period('${wallet()}')`]
 }))for(const sql of queries)await assert.rejects(db.as(role).query(sql),e=>e.code==='42501',role+': '+sql);
 const tableGrants=await db.query(`SELECT 1 FROM information_schema.role_table_grants
  WHERE table_schema='imperian_membership' AND grantee IN
  ('membership_writer','membership_reader','membership_operator','imperian_auth_runtime')`);
 assert.equal(tableGrants.rows.length,0);
 const cfg=(await db.query(`SELECT p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='imperian_membership'`)).rows;
 assert.equal(cfg.length,3);for(const r of cfg){assert.equal(r.prosecdef,true);assert.deepEqual(r.proconfig,['search_path=pg_catalog']);}
});
test('lookup rejects database outages and invalid wallets without allowing access',async()=>{
 const unavailable=new PgMembershipStore({query:async()=>{throw Error('DB_UNAVAILABLE');}});
 await assert.rejects(unavailable.hasPaidPeriod(wallet()),/DB_UNAVAILABLE/);
 await assert.rejects(reader.hasPaidPeriod('bad'),/INVALID_WALLET/);
});
test('PostgreSQL independent connections credit a duplicate once and serialize competing renewals',async t=>{
 if(!db.real){t.skip('Requires proposed disposable PostgreSQL CI job; embedded engine serializes queries');return;}
 const a=await authorization();assert.deepEqual((await Promise.all([writer.applyCredit(a.id),writer.applyCredit(a.id)])).sort(),['CREDITED','DUPLICATE']);
 const b=await authorization({wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*day)});
 const c=await authorization({wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*day)});
 const result=await Promise.allSettled([writer.applyCredit(b.id),writer.applyCredit(c.id)]);
 assert.equal(result.filter(r=>r.status==='fulfilled'&&r.value==='CREDITED').length,1);
 assert.equal(result.filter(r=>r.status==='rejected'&&/INVALID_CREDIT_POLICY/.test(r.reason.message)).length,1);
 assert.deepEqual(await counts(a.wallet),{credits:2,events:2});
});
test('PostgreSQL credit/revocation race always ends denied with no later payment bypass',async t=>{
 if(!db.real){t.skip('Requires proposed disposable PostgreSQL CI job');return;}
 const a=await authorization();await Promise.allSettled([writer.applyCredit(a.id),operator.revoke(a.wallet,id(),hash())]);
 assert.equal(await reader.hasPaidPeriod(a.wallet),false);
 const b=await authorization({wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*day)});
 await assert.rejects(writer.applyCredit(b.id),/MEMBERSHIP_REVOKED/);
});
