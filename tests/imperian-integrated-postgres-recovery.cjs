'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const {setTimeout:delay}=require('node:timers/promises');
const {requireContext,IntegratedCiControl,runtime}=require('./helpers/imperian-integrated-ci-control');
const {openOutboxDb}=require('./helpers/imperian-outbox-db');
const f=require('./helpers/imperian-integrated-recovery-fixture');
const {PgMembershipStore}=require('../lib/imperian-membership-store');
const {PgReconciliationJournal}=require('../lib/imperian-reconciliation-journal');
async function main(){
 const context=requireContext(); // Before Docker, network, SQL or file writes.
 const control=new IntegratedCiControl(context);control.verify();let db,ctx,exported=false;
 const evidence=[],passed=name=>{evidence.push(name);console.log('PASS '+name);};
 try{
  db=await openOutboxDb();assert.equal(db.real,true);ctx=await f.create(db);await f.seed(ctx);
  passed('both current membership migrations and journal schema run under separate restricted roles');
  control.dump('membership');control.dump('journal');
  passed('independent custom-format backups include pending outbox and pre-incident receipts');
  const text=await f.afterBackup(ctx);f.sealFile(context.exportPath,text);exported=true;
  f.verifiedExport(ctx,fs.readFileSync(context.exportPath,'utf8'));
  passed('complete signed journal export is fsynced outside both databases with an independently retained fixture floor');
  const state={membership:await f.snapshot(db,'membership'),journal:await f.snapshot(db,'journal')},starts={};
  for(const side of ['membership','journal'])starts[side]=(await db.query(side,`SELECT pg_postmaster_start_time() AS started,
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
  await db.disconnect();for(const side of ['membership','journal'])control.stop(side);
  const {Pool}=require('pg');
  for(const side of ['membership','journal']){
   const pool=new Pool({connectionString:runtime(side,side==='membership'?'membership_reader':'journal_reader'),max:1,
    connectionTimeoutMillis:500,query_timeout:1000});pool.on('error',()=>{});
   try{if(side==='membership')await assert.rejects(new PgMembershipStore(pool).hasPaidPeriod(ctx.b.wallet));
    else await assert.rejects(new PgReconciliationJournal(pool,ctx.stream,ctx.epoch).read());
   }finally{await pool.end();}
  }
  for(const side of ['membership','journal'])control.start(side);
  const deadline=Date.now()+30000;
  for(const side of ['membership','journal'])while(!control.ready(side)){if(Date.now()>deadline)throw Error('INTEGRATED_RESTART_TIMEOUT');await delay(300);}
  await db.resume();
  for(const side of ['membership','journal']){
   const now=(await db.query(side,`SELECT pg_postmaster_start_time() AS started,
    (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
   assert.equal(now.cluster,starts[side].cluster);assert.ok(now.started.getTime()>starts[side].started.getTime());
   f.equal(await f.snapshot(db,side),state[side]);
  }
  passed('actual stop/start of both clusters denies outages and preserves every outbox, receipt and journal record');
  async function blockCheck(){await f.blocked(ctx);
   for(const [side,roles] of Object.entries(f.roles))for(const role of roles){const {Client}=require('pg'),client=new Client({connectionString:runtime(side,role),connectionTimeoutMillis:1000});
    client.on('error',()=>{});try{await assert.rejects(client.connect(),e=>e.code==='28000');}finally{await client.end();}}
  }
  await f.runMatrix(ctx,{
   async save(side,slot){control.dump(side,slot);},
   async restore(side,slot){assert.equal(ctx.open,false);control.target(side);control.file(side,slot);
    await db.query(side,'DROP SCHEMA '+(side==='membership'?'imperian_membership':'imperian_journal')+' CASCADE');control.restore(side,slot);},
   readExport:()=>fs.readFileSync(context.exportPath,'utf8'),blockCheck,passed
  });
  console.log(JSON.stringify({suite:'imperian-integrated-recovery',passed:evidence.length,failed:0,actualBothServerRestarts:true,
   customDumpRestoreBoth:true,outboxMigrationIncluded:true,signedJournalReconstruction:true,externalSourceAndFloorAreFixtures:true,liveServicesTouched:false}));
 }finally{
  if(ctx){ctx.open=false;if(db)for(const [side,roles] of Object.entries(f.roles))for(const role of roles)
   await db.query(side,`ALTER ROLE ${role} NOLOGIN`).catch(()=>{});}
  if(db)await db.close().catch(()=>{});
  if(control.verified&&control.ready('membership')&&control.ready('journal'))control.cleanup();
  if(exported)fs.unlinkSync(context.exportPath);
 }
}
if(require.main===module)main().catch(e=>{console.error('FAIL integrated recovery CI: '+e.message);process.exitCode=1;});
module.exports={main};
