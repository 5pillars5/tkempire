'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const {admin,requireContext,IntegratedCiControl}=require('./helpers/imperian-integrated-ci-control');
const {openOutboxDb}=require('./helpers/imperian-outbox-db');
const f=require('./helpers/imperian-integrated-recovery-fixture');
function env(){return {CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',RUNNER_TEMP:'/home/runner/work/_temp',
 IMPERIAN_INTEGRATED_CI_CONTROL:'1',GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',IMPERIAN_INTEGRATED_MEMBERSHIP_CONTAINER_ID:'a'.repeat(64),
 IMPERIAN_INTEGRATED_JOURNAL_CONTAINER_ID:'b'.repeat(64),IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL:admin('membership'),IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL:admin('journal')};}
function inspect(c,side){return [{Id:c.ids[side],Config:{Image:'postgres:16',Env:['POSTGRES_USER=postgres','POSTGRES_PASSWORD=outbox-ci-only-admin',
 'POSTGRES_DB=imperian_outbox_'+side+'_test'],Labels:{'imperian.integrated-ci':'disposable','imperian.integrated-side':side,'imperian.integrated-run':c.run}},
 NetworkSettings:{Ports:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:side==='membership'?'5432':'5433'}]}}}];}
test('integrated controller refuses untrusted environment, shared IDs and misplaced export directory',()=>{
 for(const [key,value] of [['CI','false'],['RUNNER_ENVIRONMENT','self-hosted'],['RUNNER_TEMP','/tmp/other'],['GITHUB_RUN_ID','123/other'],
  ['IMPERIAN_INTEGRATED_CI_CONTROL','0'],['IMPERIAN_INTEGRATED_JOURNAL_CONTAINER_ID','a'.repeat(64)],
  ['IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL','postgres://remote/production'],['DATABASE_URL','live'],['IMPERIAN_JOURNAL_DATABASE_URL','live']])
  assert.throws(()=>requireContext({...env(),[key]:value},'linux'));
 assert.throws(()=>requireContext(env(),'win32'));
 const c=requireContext(env(),'linux');
 for(const change of [d=>{d.Config.Labels['imperian.integrated-side']='other';},d=>{d.Id='c'.repeat(64);},d=>{d.NetworkSettings.Ports={};}]){
  const control=new IntegratedCiControl(c,args=>{const side=args[1]===c.ids.membership?'membership':'journal',d=inspect(c,side);change(d[0]);return JSON.stringify(d);});
  assert.throws(()=>control.verify());assert.equal(control.verified,false);
 }
});
test('integrated Docker commands are limited to two verified containers, fixed schemas and backup slots',()=>{
 const c=requireContext(env(),'linux'),calls=[],control=new IntegratedCiControl(c,args=>{calls.push(args);
  return args[0]==='inspect'?JSON.stringify(inspect(c,args[1]===c.ids.membership?'membership':'journal')):'';});
 assert.throws(()=>control.stop('membership'));assert.equal(calls.length,0);control.verify();
 for(const side of ['membership','journal']){control.dump(side);control.stop(side);control.start(side);control.restore(side);}
 assert.throws(()=>control.dump('other'));assert.throws(()=>control.restore('membership','../../other'));
 for(const side of ['membership','journal']){
  assert.ok(calls.some(a=>a[0]==='stop'&&a.at(-1)===c.ids[side]));
  assert.ok(calls.some(a=>a.includes('pg_dump')&&a.includes('--schema='+(side==='membership'?'imperian_membership':'imperian_journal'))&&a.includes('--file='+control.file(side,'old'))));
  assert.ok(calls.some(a=>a.includes('pg_restore')&&a.includes('--single-transaction')&&a.includes('--no-privileges')&&a.at(-1)===control.file(side,'old')));
 }
});
test('integrated entry point refuses ordinary local execution before external work',()=>{
 const r=cp.spawnSync(process.execPath,[path.join(__dirname,'imperian-integrated-postgres-recovery.cjs')],
  {encoding:'utf8',env:{...process.env,IMPERIAN_INTEGRATED_CI_CONTROL:'0'}});assert.equal(r.status,1);assert.match(r.stderr,/REFUSE_NON_DISPOSABLE_INTEGRATED_CI_TARGET/);
});
test('embedded integrated recovery matrix enforces signed reconstruction and all rollback holds',async()=>{
 const db=await openOutboxDb(),directory=fs.mkdtempSync(path.join(os.tmpdir(),'imperian-integrated-test-')),file=path.join(directory,'sealed-export.json');let ctx;
 try{
  ctx=await f.create(db);await f.seed(ctx);const saved={};
  const save=async(side,slot='old')=>{saved[side+':'+slot]=await f.snapshot(db,side);};
  await save('membership');await save('journal');f.sealFile(file,await f.afterBackup(ctx));
  const before={membership:await f.snapshot(db,'membership'),journal:await f.snapshot(db,'journal')};await db.reopen();
  for(const side of ['membership','journal'])f.equal(await f.snapshot(db,side),before[side]);
  const evidence=[];await f.runMatrix(ctx,{save,restore:(side,slot)=>f.replaceEmbedded(ctx,side,saved[side+':'+slot]),
   readExport:()=>fs.readFileSync(file,'utf8'),blockCheck:()=>f.blocked(ctx),passed:name=>evidence.push(name)});
  assert.equal(evidence.length,11);assert.equal(ctx.open,false);
 }finally{
  if(ctx)ctx.open=false;await db.close();const resolved=path.resolve(directory),base=path.resolve(os.tmpdir())+path.sep;
  if(!resolved.startsWith(base)||!path.basename(resolved).startsWith('imperian-integrated-test-'))throw Error('UNSAFE_INTEGRATED_TEST_CLEANUP');
  fs.rmSync(resolved,{recursive:true,force:true});
 }
});
