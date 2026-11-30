'use strict';
const assert=require('node:assert/strict'),{setTimeout:delay}=require('node:timers/promises');
const {requireContext,CheckpointRecoveryControl,sides,schemas,runtime}=require('./helpers/imperian-checkpoint-recovery-control');
const {openRecoveryDb,definitions}=require('./helpers/imperian-checkpoint-recovery-db');
const f=require('./helpers/imperian-checkpoint-recovery-fixture');
async function main(){const context=requireContext(); // Before Docker, network, SQL or file operations.
 const control=new CheckpointRecoveryControl(context);control.verify();let db,ctx;const passed=[];
 try{db=await openRecoveryDb();assert.equal(db.real,true);ctx=await f.create(db);
  for(const role of ['consumer_anchor_reader','consumer_anchor_writer','imperian_auth_runtime'])for(const sql of [
   'UPDATE imperian_consumer_anchor.anchors SET revision=0','DELETE FROM imperian_consumer_anchor.advancements',
   'CREATE TABLE imperian_consumer_anchor.forbidden(x int)','SET ROLE postgres'])await assert.rejects(db.as('anchor',role).query(sql),e=>e.code==='42501');
  await f.append(ctx);const candidate=await f.issue(ctx),previous=await ctx.anchorStore.read();
  const {PgConsumerAnchor}=require('../lib/imperian-consumer-anchor');
  const races=await Promise.allSettled(['raceone','racetwo'].map(label=>new PgConsumerAnchor({reader:db.as('anchor','consumer_anchor_reader',label),
   writer:db.as('anchor','consumer_anchor_writer',label)},ctx.consumer,ctx.stream,ctx.epoch).advance(previous,candidate.receipt)));
  assert.equal(races.filter(r=>r.status==='fulfilled').length,1);assert.equal(races.filter(r=>r.status==='rejected').length,1);
  assert.match(races.find(r=>r.status==='rejected').reason.message,/ANCHOR_COMPARE_AND_SWAP/);await f.accept(ctx);await f.privileges(ctx);
  passed.push('restricted concurrent anchor writers');console.log('PASS restricted anchor writers cannot edit tables; one CAS writer wins without duplicate advancement');
  async function restart(){const before={},starts={};for(const side of sides){before[side]=await f.snapshot(db,side);starts[side]=(await db.query(side,
   'SELECT pg_postmaster_start_time() AS started,(SELECT system_identifier::text FROM pg_control_system()) AS cluster')).rows[0];}
   await db.disconnect();for(const side of sides)control.stop(side);
   for(const side of sides){const {Pool}=require('pg');const pool=new Pool({connectionString:runtime(side,Object.keys(definitions[side].roles)[0]),max:1,connectionTimeoutMillis:500,query_timeout:1000});pool.on('error',()=>{});
    try{if(side==='anchor')await assert.rejects(new (require('../lib/imperian-consumer-anchor').PgConsumerAnchor)({reader:pool,writer:pool},ctx.consumer,ctx.stream,ctx.epoch).read());
     else if(side==='custody')await assert.rejects(new (require('../lib/imperian-checkpoint-authority').PgCheckpointCustody)({reader:pool,requester:pool,issuer:pool},ctx.stream,ctx.epoch).read());
     else await assert.rejects(new (require('../lib/imperian-reconciliation-journal').PgReconciliationJournal)(pool,ctx.stream,ctx.epoch).read());
    }finally{await pool.end();}}
   for(const side of sides)control.start(side);const deadline=Date.now()+30000;
   for(const side of sides)while(!control.ready(side)){if(Date.now()>deadline)throw Error('CHECKPOINT_RECOVERY_RESTART_TIMEOUT');await delay(300);}
   await db.resume();ctx.bind();for(const side of sides){const after=(await db.query(side,
    'SELECT pg_postmaster_start_time() AS started,(SELECT system_identifier::text FROM pg_control_system()) AS cluster')).rows[0];
    assert.equal(after.cluster,starts[side].cluster);assert(after.started.getTime()>starts[side].started.getTime());f.equal(await f.snapshot(db,side),before[side]);}
  }
  await f.runMatrix(ctx,{restart,save:async(side,slot)=>control.dump(side,slot),
   restore:async(side,slot)=>{assert.equal(ctx.open,false);control.target(side);control.file(side,slot);
    await db.query(side,'DROP SCHEMA '+schemas[side]+' CASCADE');control.restore(side,slot);},
   passed:name=>{passed.push(name);console.log('PASS '+name);}});
  console.log(JSON.stringify({suite:'imperian-checkpoint-recovery',passed:passed.length,failed:0,actualThreeServerRestarts:true,
   customDumpRestoreThree:true,durableConsumerAnchor:true,sourceKeysAndRecoveryWitnessAreFixtures:true,liveServicesTouched:false}));
 }finally{if(ctx){ctx.open=false;for(const side of sides)for(const role of [...Object.keys(definitions[side].roles),'imperian_auth_runtime'])
   try{await db.exec(side,`ALTER ROLE ${role} NOLOGIN`);}catch{ /* Runner service cleanup still contains an unavailable test cluster. */ }}
  if(db)await db.close().catch(()=>{});if(control.verified&&sides.every(s=>control.ready(s)))control.cleanup();}
}
if(require.main===module)main().catch(e=>{console.error('FAIL checkpoint recovery CI: '+e.message);process.exitCode=1;});
module.exports={main};
