'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {openFourStoreDb}=require('./helpers/imperian-four-store-recovery-db'),f=require('./helpers/imperian-four-store-recovery-fixture');
const {sides}=require('./helpers/imperian-four-store-recovery-control');
test('four-store recovery matrix uses real member credit/outbox/ACK/eligibility SQL and existing custodied verifier',async()=>{
 const db=await openFourStoreDb();let ctx;try{ctx=await f.create(db);const saved={},evidence=[];
  await f.runMatrix(ctx,{save:async(side,slot)=>{saved[side+':'+slot]=await f.snapshot(db,side);},
   restore:(side,slot)=>f.replaceEmbedded(ctx,side,saved[side+':'+slot]),
   restart:async()=>{ctx.open=false;const before={};for(const side of sides)before[side]=await f.snapshot(db,side);
    await db.reopen();ctx.bind();for(const side of sides)f.equal(await f.snapshot(db,side),before[side]);},
   passed:name=>evidence.push(name)});
  assert.equal(evidence.length,19);assert.equal(ctx.open,false);
 }finally{if(ctx)ctx.open=false;await db.close();}
});
