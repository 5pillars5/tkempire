'use strict';
const assert=require('node:assert/strict'),{setTimeout:delay}=require('node:timers/promises');
const {requireContext,FourStoreRecoveryControl,sides,schemas,runtime}=require('./helpers/imperian-four-store-recovery-control');
const {openFourStoreDb}=require('./helpers/imperian-four-store-recovery-db'),f=require('./helpers/imperian-four-store-recovery-fixture');
async function main(){const context=requireContext(); // Before Docker, network, database mutation or operational file writes.
 const control=new FourStoreRecoveryControl(context);control.verify();let db,ctx;const evidence=[];
 try{db=await openFourStoreDb();assert.equal(db.real,true);ctx=await f.create(db);
  async function restart(){ctx.open=false;const before={},starts={};for(const side of sides){before[side]=await f.snapshot(db,side);starts[side]=(await db.query(side,
   'SELECT pg_postmaster_start_time() AS started,(SELECT system_identifier::text FROM pg_control_system()) AS cluster')).rows[0];}
   await db.disconnect();for(const side of sides)control.stop(side);
   for(const side of sides){const {Pool}=require('pg');const role={membership:'membership_reader',journal:'journal_reader',custody:'checkpoint_reader',anchor:'consumer_anchor_reader'}[side];
    const pool=new Pool({connectionString:runtime(side,role),max:1,connectionTimeoutMillis:500,query_timeout:1000});pool.on('error',()=>{});
    try{if(side==='membership')await assert.rejects(new (require('../lib/imperian-membership-store').PgMembershipStore)(pool).hasPaidPeriod(ctx.a.wallet));
     else if(side==='journal')await assert.rejects(new (require('../lib/imperian-reconciliation-journal').PgReconciliationJournal)(pool,ctx.stream,ctx.epoch).read());
     else if(side==='custody')await assert.rejects(new (require('../lib/imperian-checkpoint-authority').PgCheckpointCustody)({reader:pool,requester:pool,issuer:pool},ctx.stream,ctx.epoch).read());
     else await assert.rejects(new (require('../lib/imperian-consumer-anchor').PgConsumerAnchor)({reader:pool,writer:pool},ctx.consumer,ctx.stream,ctx.epoch).read());
    }finally{await pool.end();}}
   for(const side of sides)control.start(side);const deadline=Date.now()+30000;
   for(const side of sides)while(!control.ready(side)){if(Date.now()>deadline)throw Error('FOUR_STORE_RESTART_TIMEOUT');await delay(300);}
   await db.resume();ctx.bind();for(const side of sides){const after=(await db.query(side,
    'SELECT pg_postmaster_start_time() AS started,(SELECT system_identifier::text FROM pg_control_system()) AS cluster')).rows[0];
    assert.equal(after.cluster,starts[side].cluster);assert(after.started.getTime()>starts[side].started.getTime());f.equal(await f.snapshot(db,side),before[side]);}
  }
  await f.runMatrix(ctx,{restart,save:async(side,slot)=>control.dump(side,slot),
   restore:async(side,slot)=>{assert.equal(ctx.open,false);control.target(side);control.file(side,slot);
    await db.query(side,'DROP SCHEMA '+schemas[side]+' CASCADE');control.restore(side,slot);},
   passed:name=>{evidence.push(name);console.log('PASS '+name);}});
  assert.equal(evidence.length,19);console.log(JSON.stringify({suite:'imperian-four-store-recovery',passed:evidence.length,failed:0,
   actualFourServerRestarts:true,customDumpRestoreFour:true,actualMembershipSql:true,actualRestrictedJournalAck:true,
   sourceKeysAndOwnAnchorRecoveryWitnessAreFixtures:true,liveServicesTouched:false}));
 }finally{if(ctx){ctx.open=false;for(const side of sides)for(const role of f.roles(side))try{await db.exec(side,`ALTER ROLE ${role} NOLOGIN`);}catch{ /* Disposable runner cleanup contains unavailable services. */ }}
  if(db)await db.close().catch(()=>{});if(control.verified&&sides.every(s=>control.ready(s)))control.cleanup();}
}
if(require.main===module)main().catch(e=>{console.error('FAIL four-store recovery CI: '+e.message);process.exitCode=1;});
module.exports={main};
