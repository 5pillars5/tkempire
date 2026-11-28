'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),cp=require('node:child_process'),path=require('node:path');
const {PGlite}=require('@electric-sql/pglite');
const {ADMIN,requireContext,verifyContainer,MembershipCiControl}=require('./helpers/imperian-membership-ci-control');
const f=require('./helpers/imperian-membership-recovery-fixture');
function env(){return {CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',
 IMPERIAN_MEMBERSHIP_CI_CONTROL:'1',IMPERIAN_MEMBERSHIP_CI_CONTAINER_ID:'a'.repeat(64),
 GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',IMPERIAN_MEMBERSHIP_CI_ADMIN_URL:ADMIN};}
function inspection(c){return [{Id:c.id,Config:{Image:'postgres:16',Env:['POSTGRES_DB=imperian_membership_recovery_test',
 'POSTGRES_USER=postgres','POSTGRES_PASSWORD=membership-recovery-ci-only'],Labels:{'imperian.membership-ci':'disposable',
 'imperian.membership-ci-run':c.run}},NetworkSettings:{Ports:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:'5432'}]}}}];}
test('membership recovery refuses non-CI, untrusted database and container targets before mutations',()=>{
 for(const [key,value] of [['CI','false'],['GITHUB_ACTIONS','false'],['RUNNER_ENVIRONMENT','self-hosted'],['RUNNER_OS','Windows'],
  ['IMPERIAN_MEMBERSHIP_CI_CONTROL','0'],['IMPERIAN_MEMBERSHIP_CI_CONTAINER_ID','production'],
  ['GITHUB_RUN_ID','123;bad'],['GITHUB_RUN_ATTEMPT','1/2'],['IMPERIAN_MEMBERSHIP_CI_ADMIN_URL','postgres://remote/production'],
  ['IMPERIAN_AUTH_DATABASE_URL','live'],['IMPERIAN_MEMBERSHIP_DATABASE_URL','live'],['DATABASE_URL','live']])
  assert.throws(()=>requireContext({...env(),[key]:value},'linux'));
 assert.throws(()=>requireContext(env(),'win32'));const c=requireContext(env(),'linux');verifyContainer(c,inspection(c));
 for(const change of [d=>{d.Id='b'.repeat(64);},d=>{d.Config.Image='other';},d=>{d.Config.Env=[];},
  d=>{d.Config.Labels['imperian.membership-ci-run']='other';},d=>{d.NetworkSettings.Ports={};}]){
  const d=inspection(c);change(d[0]);assert.throws(()=>verifyContainer(c,d));
 }
});
test('membership Docker controls use only the verified container, membership schema and private dump',()=>{
 const c=requireContext(env(),'linux'),calls=[];
 const control=new MembershipCiControl(c,args=>{calls.push(args);return args[0]==='inspect'?JSON.stringify(inspection(c)):'';});
 for(const action of ['dump','stop','start','restore','cleanup'])assert.throws(()=>control[action]());assert.equal(calls.length,0);
 control.verify();control.dump();control.stop();control.start();control.restore();control.cleanup();
 assert.deepEqual(calls,[['inspect',c.id],
  ['exec','--user','postgres',c.id,'pg_dump','--username=postgres','--dbname=imperian_membership_recovery_test','--format=custom','--schema=imperian_membership','--file='+c.dump],
  ['stop','--time','10',c.id],['start',c.id],
  ['exec','--user','postgres',c.id,'pg_restore','--username=postgres','--dbname=imperian_membership_recovery_test','--single-transaction','--exit-on-error','--no-owner','--no-privileges',c.dump],
  ['exec','--user','postgres',c.id,'rm','-f','--',c.dump]]);
});
test('recovery entry point refuses an ordinary local invocation before external work',()=>{
 const r=cp.spawnSync(process.execPath,[path.join(__dirname,'imperian-membership-postgres-recovery.cjs')],
  {encoding:'utf8',env:{...process.env,IMPERIAN_MEMBERSHIP_CI_CONTROL:'0'}});
 assert.equal(r.status,1);assert.match(r.stderr,/REFUSE_NON_DISPOSABLE_MEMBERSHIP_CI_TARGET/);
});
test('embedded negative restore and atomic synthetic reconciliation preserve payment history and revocation',async()=>{
 const db=new PGlite(),g=f.gate();
 const as=role=>({query:async(...args)=>{await db.exec(`SET SESSION AUTHORIZATION ${role}`);
  try{return await db.query(...args);}finally{await db.exec('SET SESSION AUTHORIZATION postgres');}}});
 const services={writer:g.service(as('membership_writer')),reader:g.service(as('membership_reader')),operator:g.service(as('membership_operator'))};
 try{
  await f.setup(db);for(const role of f.roles)await f.restricted(as(role),role);await f.assertNoPublicFunctions(db);
  g.enabled=true;const fixture=await f.seed(db,services),old=await f.snapshot(db),journal=await f.afterBackup(db,services,fixture);
  g.enabled=false;await assert.rejects(services.reader.hasPaidPeriod(fixture.b.wallet),/CI_MEMBERSHIP_GATE_CLOSED/);
  // Simulates the old data with embedded SQL, NOT Docker restart or pg_restore.
  await db.exec('DROP SCHEMA imperian_membership CASCADE');await db.exec(f.migration());await f.insertRows(db,old);
  await f.negativeControl(db,fixture);const unsafe=await f.snapshot(db);
  const bad=structuredClone(journal);bad.members.find(x=>x.wallet_address===fixture.a.wallet).locked_max_rate_usdc=300;
  await assert.rejects(f.reconcileSyntheticJournal(db,bad));f.equalState(await f.snapshot(db),unsafe);
  assert.equal(g.enabled,false);await f.reconcileSyntheticJournal(db,journal);await f.grant(db);
  await f.assertNoPublicFunctions(db);for(const role of f.roles)await f.restricted(as(role),role);
  g.enabled=true;await f.afterRecovery(db,services,fixture,journal);
 }finally{g.enabled=false;await db.close();}
});
