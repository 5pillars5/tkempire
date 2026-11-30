'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),cp=require('node:child_process'),path=require('node:path');
const {sides,names,ports,admin,requireContext,FourStoreRecoveryControl}=require('./helpers/imperian-four-store-recovery-control');
function environment(){const e={CI:'true',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Linux',GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'2',IMPERIAN_FOUR_STORE_RECOVERY_CI_CONTROL:'1'};
 for(const [i,s] of sides.entries()){e['IMPERIAN_FOUR_STORE_RECOVERY_'+s.toUpperCase()+'_URL']=admin(s);e['IMPERIAN_FOUR_STORE_RECOVERY_'+s.toUpperCase()+'_CONTAINER_ID']='abcd'[i].repeat(64);}return e;}
function inspect(c,side){return [{Id:c.ids[side],Config:{Image:'postgres:16',Env:['POSTGRES_USER=postgres','POSTGRES_PASSWORD=four-store-recovery-ci-only-admin','POSTGRES_DB='+names[side]],
 Labels:{'imperian.four-store-recovery':'disposable','imperian.four-store-side':side,'imperian.four-store-run':c.run}},NetworkSettings:{Ports:{'5432/tcp':[{HostIp:'127.0.0.1',HostPort:ports[side]}]}}}];}
test('four-store recovery refuses live settings, wrong URLs, self-hosted runners and shared containers before work',()=>{
 for(const [key,value] of [['CI','false'],['RUNNER_ENVIRONMENT','self-hosted'],['GITHUB_RUN_ID','123/x'],['IMPERIAN_FOUR_STORE_RECOVERY_CI_CONTROL','0'],
  ['DATABASE_URL','live'],['IMPERIAN_CONSUMER_ANCHOR_DATABASE_URL','live'],['IMPERIAN_CHECKPOINT_TEST_DATABASE_URL','live'],
  ['IMPERIAN_FOUR_STORE_RECOVERY_ANCHOR_URL',admin('custody')],['IMPERIAN_FOUR_STORE_RECOVERY_ANCHOR_CONTAINER_ID','b'.repeat(64)]])
  assert.throws(()=>requireContext({...environment(),[key]:value},'linux'));
 assert.throws(()=>requireContext(environment(),'win32'));assert.doesNotThrow(()=>requireContext(environment(),'linux'));
});
test('four-store recovery inspects all four identities, images, labels, database names and published ports',()=>{
 const c=requireContext(environment(),'linux');for(const corruptSide of sides)for(const mutate of [d=>{d.Id='e'.repeat(64);},d=>{d.Config.Image='other';},d=>{d.Config.Labels['imperian.four-store-run']='other';},
  d=>{d.Config.Env=[];},d=>{d.NetworkSettings.Ports={};}]){const control=new FourStoreRecoveryControl(c,args=>{const side=sides.find(s=>c.ids[s]===args[1]),d=inspect(c,side);if(side===corruptSide)mutate(d[0]);return JSON.stringify(d);});
  assert.throws(()=>control.verify());assert.equal(control.verified,false);}
});
test('four-store Docker commands require verified fixed targets, schema-scoped backups and fixed slots',()=>{
 const c=requireContext(environment(),'linux'),calls=[],control=new FourStoreRecoveryControl(c,args=>{calls.push(args);return args[0]==='inspect'?JSON.stringify(inspect(c,sides.find(s=>c.ids[s]===args[1]))):'';});
 assert.throws(()=>control.stop('anchor'));assert.equal(calls.length,0);control.verify();
 for(const s of sides){control.dump(s,'old');control.stop(s);control.start(s);control.restore(s,'current');}
 assert.throws(()=>control.dump('other','old'));assert.throws(()=>control.dump('anchor','pending'));control.dump('membership','pending');assert.throws(()=>control.restore('anchor','../../other'));
 for(const s of sides){assert(calls.some(a=>a.includes('pg_dump')&&a.includes('--file='+control.file(s,'old'))));
  assert(calls.some(a=>a.includes('pg_restore')&&a.includes('--single-transaction')&&a.includes('--exit-on-error')&&a.includes('--no-owner')&&a.includes('--no-privileges')&&a.at(-1)===control.file(s,'current')));}
});
test('four-store restart/restore entry refuses ordinary local execution before Docker or SQL',()=>{
 const r=cp.spawnSync(process.execPath,[path.join(__dirname,'imperian-four-store-postgres-recovery.cjs')],{encoding:'utf8',env:{...process.env,IMPERIAN_FOUR_STORE_RECOVERY_CI_CONTROL:'0'}});
 assert.equal(r.status,1);assert.match(r.stderr,/REFUSE_NON_DISPOSABLE_FOUR_STORE_RECOVERY/);
});
