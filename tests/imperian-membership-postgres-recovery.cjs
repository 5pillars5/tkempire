'use strict';
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {requireContext,MembershipCiControl,url}=require('./helpers/imperian-membership-ci-control');
const f=require('./helpers/imperian-membership-recovery-fixture');

async function main(){
 const context=requireContext(); // Before Docker, network, SQL or file writes.
 const control=new MembershipCiControl(context);control.verify();
 const {Pool}=require('pg'),g=f.gate();let admin,runtime={},backup=false;
 const makePool=connectionString=>{
  // One connection per pool keeps the administrator's BEGIN/COMMIT sequences
  // pinned. Separate role pools still provide independent runtime connections.
  const p=new Pool({connectionString,max:1,connectionTimeoutMillis:1000,query_timeout:3000,statement_timeout:2500});
  p.on('error',()=>{});return p;
 };
 const closeRuntime=async()=>{await Promise.all(Object.values(runtime).map(p=>p.end()));runtime={};};
 const openRuntime=()=>{for(const role of f.roles)runtime[role]=makePool(url(role));
  return {writer:g.service(runtime.membership_writer),reader:g.service(runtime.membership_reader),operator:g.service(runtime.membership_operator)};};
 const passed=name=>{evidence.push(name);console.log('PASS '+name);},evidence=[];
 try{
  admin=makePool(context.admin);await f.setup(admin);let services=openRuntime();
  for(const role of f.roles)await f.restricted(runtime[role],role);
  await f.assertNoPublicFunctions(admin);passed('restricted writer, reader and operator grants and denials');
  g.enabled=true;const fixture=await f.seed(admin,services);
  control.dump();backup=true;passed('schema-scoped custom-format backup with active membership and pending payment');
  const journal=await f.afterBackup(admin,services,fixture);
  passed('post-backup credits, original ceiling, transfer claims, revocation and audits captured in synthetic external oracle');
  const before=(await admin.query(`SELECT pg_postmaster_start_time() AS started,
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
  await closeRuntime();await admin.end();admin=null;control.stop();
  const unavailable=makePool(url('membership_reader')),noCredit=makePool(url('membership_writer'));
  try{
   await assert.rejects(g.service(unavailable).hasPaidPeriod(fixture.b.wallet));
   await assert.rejects(g.service(noCredit).applyCredit(fixture.b.id));
  }finally{await Promise.all([unavailable.end(),noCredit.end()]);}
  passed('actual server outage rejects paid-period lookup and credit');
  control.start();const deadline=Date.now()+30000;
  while(!control.ready()){if(Date.now()>deadline)throw Error('MEMBERSHIP_CI_START_TIMEOUT');await delay(300);}
  admin=makePool(context.admin);services=openRuntime();
  const after=(await admin.query(`SELECT pg_postmaster_start_time() AS started,
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
  assert.equal(after.cluster,before.cluster);assert.ok(after.started.getTime()>before.started.getTime());
  f.equalState(await f.snapshot(admin),journal);
  assert.equal(await services.reader.hasPaidPeriod(fixture.a.wallet),false);
  assert.equal(await services.reader.hasPaidPeriod(fixture.expired.wallet),false);
  assert.equal(await services.writer.applyCredit(fixture.b.id),'DUPLICATE');
  passed('new server start, same cluster, all membership records and replay protection persist');

  g.enabled=false;
  await assert.rejects(services.reader.hasPaidPeriod(fixture.b.wallet),/CI_MEMBERSHIP_GATE_CLOSED/);
  await assert.rejects(services.writer.applyCredit(fixture.b.id),/CI_MEMBERSHIP_GATE_CLOSED/);
  await assert.rejects(services.operator.revoke(fixture.b.wallet,'unused','unused'),/CI_MEMBERSHIP_GATE_CLOSED/);
  for(const role of f.roles){
   await admin.query(`ALTER ROLE ${role} NOLOGIN`);
   await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()',[role]);
  }
  await closeRuntime();
  async function assertBlocked(){for(const role of f.roles){const p=makePool(url(role));
   try{await assert.rejects(p.query('SELECT 1'),e=>e.code==='28000');}finally{await p.end();}}}
  await assertBlocked();passed('CI gate closed and every membership runtime role blocked before restore');
  await admin.query('DROP SCHEMA imperian_membership CASCADE');control.restore();
  const unsafe=await f.snapshot(admin);await f.negativeControl(admin,fixture);
  await assertBlocked();assert.equal(g.enabled,false);
  passed('negative control proves revoked access resurrection and lost-payment replay while runtime stays blocked');
  const incomplete=structuredClone(journal);
  incomplete.members.find(x=>x.wallet_address===fixture.a.wallet).locked_max_rate_usdc=300;
  await assert.rejects(f.reconcileSyntheticJournal(admin,incomplete));
  f.equalState(await f.snapshot(admin),unsafe);assert.equal(g.enabled,false);await assertBlocked();
  passed('invalid reconciliation rolls back all changes and cannot reopen runtime access');
  await f.reconcileSyntheticJournal(admin,journal);f.equalState(await f.snapshot(admin),journal);
  await f.grant(admin);await f.assertNoPublicFunctions(admin);await assertBlocked();
  passed('complete synthetic reconciliation restores exact ceilings, periods, proofs, revocations and original audit records');
  // Only after complete comparison and re-grants, reopen CI-only logins, validate
  // their grants, then reopen this test harness. No production feature flag changes.
  for(const role of f.roles)await admin.query(`ALTER ROLE ${role} LOGIN`);
  services=openRuntime();for(const role of f.roles)await f.restricted(runtime[role],role);
  g.enabled=true;await f.afterRecovery(admin,services,fixture,journal);
  passed('old payments and revoked wallets remain denied; fresh credit and revocation work after guarded reopen');
  console.log(JSON.stringify({suite:'imperian-membership-postgres-recovery',passed:evidence.length,failed:0,
   actualServerStopStart:true,customDumpRestore:true,syntheticJournalOnly:true,liveServicesTouched:false}));
 }finally{
  g.enabled=false;
  if(admin)for(const role of f.roles)await admin.query(`ALTER ROLE ${role} NOLOGIN`).catch(()=>{});
  await Promise.allSettled([closeRuntime(),admin?.end()]);
  if(backup&&control.ready())control.cleanup();
 }
}
if(require.main===module)main().catch(e=>{console.error('FAIL membership recovery CI: '+e.message);process.exitCode=1;});
module.exports={main};
