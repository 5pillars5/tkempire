'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const fs=require('node:fs'),path=require('node:path');
const {PgAuthStore}=require('../lib/imperian-auth-store.js');
const {prepareRuntime,assertRestricted}=require('./helpers/imperian-auth-ci-role.js');
const {ADMIN,RUNTIME,requireContext,verifyContainer,CiPostgresControl}=require('./helpers/imperian-auth-ci-control.js');
function env(){return {CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',
 IMPERIAN_AUTH_CI_CONTROL:'1',IMPERIAN_AUTH_CI_CONTAINER_ID:'a'.repeat(64),GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',
 IMPERIAN_AUTH_CI_ADMIN_URL:ADMIN,IMPERIAN_AUTH_CI_RUNTIME_URL:RUNTIME};}
function inspection(c){return [{Id:c.id,Config:{Image:'postgres:16',Env:['POSTGRES_DB=imperian_auth_test'],
 Labels:{'imperian.auth-ci':'disposable','imperian.auth-ci-run':c.run}},NetworkSettings:{Ports:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:'5432'}]}}}];}
test('recovery controller rejects non-CI, untrusted container and database targets before commands',()=>{
 for(const [key,value] of [['CI','false'],['GITHUB_ACTIONS','false'],['RUNNER_ENVIRONMENT','self-hosted'],
  ['IMPERIAN_AUTH_CI_CONTROL','0'],['IMPERIAN_AUTH_CI_CONTAINER_ID','production'],
  ['GITHUB_RUN_ID','123;rm'],['IMPERIAN_AUTH_CI_ADMIN_URL','postgres://localhost/production'],
  ['IMPERIAN_AUTH_CI_RUNTIME_URL',ADMIN],['IMPERIAN_AUTH_DATABASE_URL','any-live-setting']])
  assert.throws(()=>requireContext({...env(),[key]:value},'linux'));
 assert.throws(()=>requireContext(env(),'win32'));
 const c=requireContext(env(),'linux');assert.equal(verifyContainer(c,inspection(c)).Id,c.id);
 for(const mutate of [d=>{d.Id='b'.repeat(64);},d=>{d.Config.Image='other';},
  d=>{d.Config.Labels['imperian.auth-ci-run']='other';},d=>{d.NetworkSettings.Ports={};}]){
  const d=inspection(c);mutate(d[0]);assert.throws(()=>verifyContainer(c,d));
 }
});
test('stop/start/restore commands are scoped to the verified container and fixed CI backup path',()=>{
 const c=requireContext(env(),'linux'),calls=[];
 const control=new CiPostgresControl(c,args=>{calls.push(args);return args[0]==='inspect'?JSON.stringify(inspection(c)):'';});
 assert.throws(()=>control.stop());assert.equal(calls.length,0);
 control.verify();control.dump();control.stop();control.start();control.restore();control.cleanup();
 assert.deepEqual(calls.find(x=>x[0]==='stop'),['stop','--time','10',c.id]);
 assert.deepEqual(calls.find(x=>x[0]==='start'),['start',c.id]);
 assert.ok(calls.some(x=>x.includes('pg_dump')&&x.includes('--file='+c.dump)));
 assert.ok(calls.some(x=>x.includes('pg_restore')&&x.includes('--single-transaction')));
});
test('exact runtime grants allow auth SQL but deny schema, role and unrelated-data access',async()=>{
 const db=new PGlite();
 try{
  await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/imperian-auth-v1.sql'),'utf8'));
  await prepareRuntime(db);await db.query('SET SESSION AUTHORIZATION imperian_auth_runtime');
  await assertRestricted(db);
  const s=new PgAuthStore(db),d=require('../lib/imperian-auth.js').challengeData('tkempire.io');
  await s.issue(d);assert.equal(await s.exchange(d,'0x'+'a'.repeat(40),'1'.repeat(64)),true);
  assert.equal(await s.lookup('1'.repeat(64),'tkempire.io'),'0x'+'a'.repeat(40));
  await s.revoke('1'.repeat(64),'tkempire.io');assert.equal(await s.lookup('1'.repeat(64),'tkempire.io'),null);
 }finally{await db.query('RESET SESSION AUTHORIZATION');await db.close();}
});
