'use strict';
// Synthetic CI-only records and reconciliation oracle. Never import in application code.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {PgMembershipStore}=require('../../lib/imperian-membership-store');
const roles=['membership_writer','membership_reader','membership_operator'];
const tables=['price_decisions','settlement_authorizations','members','credits','transfer_claims','revocations','audit_events'];
const keys=['decision_id','authorization_id','wallet_address','authorization_id','rail,transfer_ref','wallet_address','event_id'];
const migration=()=>fs.readFileSync(path.join(__dirname,'../../migrations/imperian-membership-v1.sql'),'utf8');
const uuid=()=>crypto.randomUUID(),hash=()=>crypto.randomBytes(32).toString('hex'),wallet=()=>`0x${crypto.randomBytes(20).toString('hex')}`;
const exec=(db,sql)=>db.exec?db.exec(sql):db.query(sql);
async function grant(db){
 await exec(db,`REVOKE ALL ON SCHEMA imperian_membership FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA imperian_membership FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_membership FROM PUBLIC;
  GRANT USAGE ON SCHEMA imperian_membership TO membership_writer,membership_reader,membership_operator;
  GRANT EXECUTE ON FUNCTION imperian_membership.apply_credit(uuid) TO membership_writer;
  GRANT EXECUTE ON FUNCTION imperian_membership.has_paid_period(text) TO membership_reader;
  GRANT EXECUTE ON FUNCTION imperian_membership.revoke_member(text,uuid,text) TO membership_operator;`);
}
async function setup(db){
 await exec(db,migration());const name=(await db.query('SELECT current_database() AS name')).rows[0].name;
 if(!/^[a-z0-9_]+$/.test(name))throw Error('UNEXPECTED_CI_DATABASE');
 await exec(db,`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`);
 for(const r of roles)await exec(db,`CREATE ROLE ${r} LOGIN PASSWORD 'membership-recovery-ci-only-runtime'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  GRANT CONNECT ON DATABASE "${name}" TO ${r};`);
 await grant(db);
}
async function restricted(db,role){
 const r=(await db.query(`SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls
  FROM pg_roles WHERE rolname=current_user`)).rows[0];assert.equal(r.name,role);
 for(const key of ['rolsuper','rolcreatedb','rolcreaterole','rolinherit','rolreplication','rolbypassrls'])assert.equal(r[key],false);
 assert.equal((await db.query(`SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)`)).rows.length,0);
 assert.equal((await db.query(`SELECT 1 FROM information_schema.role_table_grants WHERE grantee=current_user AND table_schema='imperian_membership'`)).rows.length,0);
 const f=(await db.query(`SELECT routine_name FROM information_schema.role_routine_grants
  WHERE grantee=current_user AND specific_schema='imperian_membership'`)).rows.map(x=>x.routine_name);
 assert.deepEqual(f,[{membership_writer:'apply_credit',membership_reader:'has_paid_period',membership_operator:'revoke_member'}[role]]);
 for(const sql of ['DELETE FROM imperian_membership.revocations','UPDATE imperian_membership.members SET locked_max_rate_usdc=300',
  'TRUNCATE imperian_membership.transfer_claims','CREATE TABLE imperian_membership.forbidden (x int)','SET ROLE postgres'])
  await assert.rejects(db.query(sql),e=>e.code==='42501');
}
async function assertNoPublicFunctions(db){
 assert.equal((await db.query(`SELECT 1 FROM information_schema.routine_privileges
  WHERE specific_schema='imperian_membership' AND grantee='PUBLIC'`)).rows.length,0);
 const functions=(await db.query(`SELECT p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='imperian_membership'`)).rows;
 assert.equal(functions.length,3);for(const r of functions){assert.equal(r.prosecdef,true);assert.deepEqual(r.proconfig,['search_path=pg_catalog']);}
}
function gate(){return {enabled:false,
 service(db){const store=new PgMembershipStore(db),g=this;
  return Object.fromEntries(['hasPaidPeriod','applyCredit','revoke'].map(name=>[name,async(...args)=>{
   if(!g.enabled)throw Error('CI_MEMBERSHIP_GATE_CLOSED');return store[name](...args);
  }]));}};}
async function authorization(db,overrides={}){
 const at=overrides.at||new Date(Date.now()-60000),decision=hash(),rate=overrides.publicRate||49;
 await db.query('INSERT INTO imperian_membership.price_decisions VALUES($1,$2,$3,$4,$5)',
  [decision,rate,new Date(at.getTime()-86400000),new Date(at.getTime()+86400000),hash()]);
 const a={id:uuid(),invoice:uuid(),wallet:wallet(),rail:'USDC_POLYGON',ref:'0x'+hash()+':0',rate,
  at,start:at,end:new Date(at.getTime()+30*86400000),...overrides};a.refs=overrides.refs||[a.ref];
 await db.query(`INSERT INTO imperian_membership.settlement_authorizations VALUES
  ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)`,
  [a.id,a.invoice,a.wallet,a.rail,a.ref,a.refs,decision,a.rate,new Date(at.getTime()-1000),
   new Date(at.getTime()+3600000),at,a.start,a.end,hash(),String(a.rate*1000000)]);
 return a;
}
const normalized=x=>Array.isArray(x)?x.map(normalized):x&&typeof x==='object'?
 Object.fromEntries(Object.keys(x).sort().map(k=>[k,normalized(x[k])])):x;
async function snapshot(db){
 const state={};for(const table of tables)state[table]=(await db.query(
  `SELECT to_jsonb(t) AS record FROM imperian_membership.${table} AS t ORDER BY to_jsonb(t)::text`)).rows.map(x=>x.record);
 return state;
}
function equalState(a,b){assert.deepEqual(normalized(a),normalized(b));}
async function insertRows(db,state){
 assert.deepEqual(Object.keys(state),tables);
 for(let i=0;i<tables.length;i++)for(const record of state[tables[i]])await db.query(
  `INSERT INTO imperian_membership.${tables[i]} SELECT * FROM jsonb_populate_record(NULL::imperian_membership.${tables[i]},$1::jsonb)
   ON CONFLICT (${keys[i]}) DO NOTHING`,[JSON.stringify(record)]);
}
async function reconcileSyntheticJournal(db,journal){
 // This known-complete in-memory fixture is deliberately outside the old dump.
 // It is NOT a production journal, provider reconciliation or recovery service.
 await exec(db,'BEGIN');try{
  await insertRows(db,journal);
  for(const row of journal.members){
   const r=await db.query(`UPDATE imperian_membership.members SET paid_through=$2::timestamptz
    WHERE wallet_address=$1 AND locked_max_rate_usdc IS NOT DISTINCT FROM $3 RETURNING wallet_address`,
    [row.wallet_address,row.paid_through,row.locked_max_rate_usdc]);
   assert.equal(r.rows.length,1,'Recovery cannot replace an original price ceiling');
  }
  equalState(await snapshot(db),journal);await exec(db,'COMMIT');
 }catch(e){await exec(db,'ROLLBACK');throw e;}
}
async function seed(db,services){
 const a=await authorization(db),b=await authorization(db,{publicRate:30,rail:'XMR',ref:'xmr:8'+'1'.repeat(94),refs:[hash(),hash()]});
 const expired=await authorization(db,{at:new Date(Date.now()-40*86400000)});
 assert.equal(await services.writer.applyCredit(a.id),'CREDITED');
 assert.equal(await services.writer.applyCredit(expired.id),'CREDITED');
 assert.equal(await services.reader.hasPaidPeriod(expired.wallet),false);
 assert.equal(await services.reader.hasPaidPeriod(a.wallet),true);assert.equal(await services.reader.hasPaidPeriod(b.wallet),false);
 return {a,b,expired};
}
async function afterBackup(db,services,fixture){
 const {a,b}=fixture;
 assert.equal(await services.reader.hasPaidPeriod(fixture.expired.wallet),false);
 fixture.renewal=await authorization(db,{wallet:b.wallet,publicRate:99,rate:30,start:b.end,end:new Date(b.end.getTime()+30*86400000)});
 assert.equal(await services.writer.applyCredit(b.id),'CREDITED');
 assert.equal(await services.writer.applyCredit(fixture.renewal.id),'CREDITED');
 await services.operator.revoke(a.wallet,uuid(),hash());
 assert.equal(await services.reader.hasPaidPeriod(a.wallet),false);assert.equal(await services.reader.hasPaidPeriod(b.wallet),true);
 return snapshot(db);
}
async function negativeControl(db,fixture){
 const s=new PgMembershipStore(db),{a,b}=fixture;
 assert.equal(await s.hasPaidPeriod(a.wallet),true,'Old backup resurrects revoked paid access');
 assert.equal(await s.hasPaidPeriod(b.wallet),false,'Post-backup credit was lost');
 const before=await snapshot(db);assert.equal(before.transfer_claims.some(x=>b.refs.includes(x.transfer_ref)),false);
 await exec(db,'BEGIN');try{
  assert.equal(await s.applyCredit(b.id),'CREDITED','Old backup makes an already used payment creditable again');
 }finally{await exec(db,'ROLLBACK');}
 equalState(await snapshot(db),before);
}
async function afterRecovery(db,services,fixture,journal){
 equalState(await snapshot(db),journal);
 const {a,b}=fixture;
 assert.equal(await services.reader.hasPaidPeriod(fixture.expired.wallet),false);
 assert.equal(await services.reader.hasPaidPeriod(a.wallet),false);assert.equal(await services.reader.hasPaidPeriod(b.wallet),true);
 assert.equal(await services.writer.applyCredit(b.id),'DUPLICATE');
 assert.equal(await services.writer.applyCredit(fixture.renewal.id),'DUPLICATE');
 equalState(await snapshot(db),journal); // Replays must change neither periods nor audits.
 const blocked=await authorization(db,{wallet:a.wallet,start:a.end,end:new Date(a.end.getTime()+30*86400000)});
 await assert.rejects(services.writer.applyCredit(blocked.id),/MEMBERSHIP_REVOKED/);
 const replay=await authorization(db,{rail:'XMR',ref:'xmr:8'+'2'.repeat(94),refs:[b.refs[0]]});
 await assert.rejects(services.writer.applyCredit(replay.id),e=>e.code==='23505');
 assert.equal(await services.reader.hasPaidPeriod(replay.wallet),false);
 const fresh=await authorization(db);assert.equal(await services.writer.applyCredit(fresh.id),'CREDITED');
 await services.operator.revoke(fresh.wallet,uuid(),hash());assert.equal(await services.reader.hasPaidPeriod(fresh.wallet),false);
}
module.exports={roles,tables,migration,exec,setup,grant,restricted,assertNoPublicFunctions,gate,snapshot,equalState,
 insertRows,reconcileSyntheticJournal,seed,afterBackup,negativeControl,afterRecovery};
