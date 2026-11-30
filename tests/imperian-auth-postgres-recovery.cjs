'use strict';
// Destructive controls are restricted to this job's labelled disposable service.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {requireContext,CiPostgresControl}=require('./helpers/imperian-auth-ci-control.js');
const {prepareRuntime,grantRuntime,assertRestricted,ROLE}=require('./helpers/imperian-auth-ci-role.js');
const {PgAuthStore,hash}=require('../lib/imperian-auth-store.js');
const {createHandlers}=require('../lib/imperian-auth-handlers.js');
const a=require('../lib/imperian-auth.js');
const headers={host:'tkempire.io',origin:'https://tkempire.io'};
const OLD_KEY='ci-only-old-challenge-key-'.repeat(4),NEW_KEY='ci-only-new-challenge-key-'.repeat(4);
function response(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(d){this.data=d;return this;}};}
function handlers(db){return createHandlers({storeFactory:()=>new PgAuthStore(db)});}
async function read(cookie,db){const r=response();await handlers(db).session({method:'GET',headers:{...headers,cookie}},r);return r;}
async function issue(db,wallet){
 const r=response();await handlers(db).challenge({method:'POST',headers},r);assert.equal(r.code,200);
 const body={address:wallet.address,message:a.message(r.data.challenge,wallet.address)};
 body.signature=await wallet.signMessage(body.message);
 return {body,challenge:r.data.challenge,cookie:r.headers['Set-Cookie'].split(';')[0]};
}
async function login(i,db){const r=response();await handlers(db).session({method:'POST',headers:{...headers,cookie:i.cookie},body:i.body},r);return r;}
function cookie(r){return r.headers['Set-Cookie'].find(x=>x.startsWith('imperian_session=')).split(';')[0];}
async function revoke(c,db){const r=response();await handlers(db).session({method:'DELETE',headers:{...headers,cookie:c}},r);assert.equal(r.code,200);}

async function main(){
 const context=requireContext(); // Must pass before Docker, network, SQL or filesystem writes.
 const control=new CiPostgresControl(context);control.verify();
 const {Pool}=require('pg'),{Wallet}=require('ethers');
 let admin,runtime,second,outage;
 const makePool=(url,timeout=2000)=>{
  const p=new Pool({connectionString:url,max:4,connectionTimeoutMillis:timeout,
   query_timeout:3000,statement_timeout:2500});p.on('error',()=>{});return p;
 };
 const close=async p=>{if(p)await p.end();};
 const evidence=[];let backup=false;
 function passed(name){evidence.push(name);console.log('PASS '+name);}
 try{
  admin=makePool(context.admin);
  await admin.query(fs.readFileSync(path.join(__dirname,'../migrations/imperian-auth-v1.sql'),'utf8'));
  await prepareRuntime(admin);
  await admin.query(`ALTER ROLE ${ROLE} LOGIN PASSWORD 'imperian-ci-only-runtime'`);
  runtime=makePool(context.runtime);second=makePool(context.runtime);
  await assertRestricted(runtime);passed('restricted runtime grants and privilege denials');
  process.env.IMPERIAN_DURABLE_AUTH_ENABLED='1';
  process.env.IMPERIAN_ALLOWED_HOSTS=headers.host;
  process.env.IMPERIAN_SESSION_SECRET=OLD_KEY;
  const wallet=Wallet.createRandom();
  const used=await issue(runtime,wallet);
  const raced=await Promise.all([login(used,runtime),login(used,second)]);
  assert.deepEqual(raced.map(x=>x.code).sort(),[200,403]);
  const session=cookie(raced.find(x=>x.code===200));
  assert.equal((await read(session,second)).data.status,'wallet_authenticated');
  const pending=await issue(runtime,wallet);
  control.dump();backup=true;passed('schema-scoped custom-format backup before revocation');
  await revoke(session,runtime);
  assert.equal((await read(session,second)).data.status,'not_authenticated');
  passed('single-use race and cross-connection revocation under restricted role');
  const before=(await admin.query(`SELECT pg_postmaster_start_time() AS started,
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
  await close(runtime);runtime=null;await close(second);second=null;await close(admin);admin=null;
  control.stop();
  outage=makePool(context.runtime,500);
  assert.equal((await read(session,outage)).code,503);
  await close(outage);outage=null;passed('actual server outage fails closed');
  control.start();
  const deadline=Date.now()+30000;
  while(!control.ready()){if(Date.now()>deadline)throw Error('CI_POSTGRES_START_TIMEOUT');await delay(300);}
  admin=makePool(context.admin);runtime=makePool(context.runtime);second=makePool(context.runtime);
  const after=(await admin.query(`SELECT pg_postmaster_start_time() AS started,
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster`)).rows[0];
  assert.equal(after.cluster,before.cluster);assert.ok(after.started.getTime()>before.started.getTime());
  assert.equal((await read(session,runtime)).data.status,'not_authenticated');
  assert.equal((await login(used,second)).code,403);
  passed('new PostgreSQL start time, same cluster, persisted revocation and consumed nonce');

  // Freeze access before restoring old data. Runtime connections cannot observe the
  // deliberately unsafe negative control, even if the application gate were bypassed.
  process.env.IMPERIAN_DURABLE_AUTH_ENABLED='0';
  assert.equal((await read(session,runtime)).code,503);
  await close(runtime);runtime=null;await close(second);second=null;
  await admin.query(`ALTER ROLE ${ROLE} NOLOGIN`);
  await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()',[ROLE]);
  const blocked=makePool(context.runtime,500);
  try{await assert.rejects(blocked.query('SELECT 1'));}finally{await close(blocked);}
  await admin.query('DROP SCHEMA imperian_auth CASCADE');
  control.restore();
  const restored=new PgAuthStore(admin),id=session.split('=')[1];
  assert.equal(await restored.lookup(id,headers.host),wallet.address.toLowerCase());
  const nonce=(await admin.query(`SELECT expires_at > clock_timestamp() AS fresh
   FROM imperian_auth.login_nonces WHERE nonce_hash=$1`,[hash(pending.challenge.nonce)])).rows[0];
  assert.equal(nonce?.fresh,true,'Negative control must include a time-valid restored nonce');
  assert.equal((await read(session,admin)).code,503);
  passed('negative control: old backup resurrects data while gate and role remain blocked');
  await admin.query(`BEGIN;
   DELETE FROM imperian_auth.login_nonces;
   UPDATE imperian_auth.sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
   COMMIT;`);
  await grantRuntime(admin);
  process.env.IMPERIAN_SESSION_SECRET=NEW_KEY;
  await admin.query(`ALTER ROLE ${ROLE} LOGIN`);
  runtime=makePool(context.runtime);await assertRestricted(runtime);
  process.env.IMPERIAN_DURABLE_AUTH_ENABLED='1'; // CI process only, after invalidation and re-grants.
  assert.equal((await read(session,runtime)).data.status,'not_authenticated');
  assert.equal((await login(pending,runtime)).code,403); // Old HMAC key rejected.
  const resigned={...pending,cookie:'imperian_challenge='+a.sign({...pending.challenge,
   exp:Date.parse(pending.challenge.expirationTime)},NEW_KEY)};
  assert.equal((await login(resigned,runtime)).code,403); // Cleared nonce independently rejected.
  assert.equal((await login(used,runtime)).code,403);
  passed('restore invalidation, nonce purge and challenge-key rotation reject pre-backup proofs');
  const fresh=await login(await issue(runtime,wallet),runtime);assert.equal(fresh.code,200);
  assert.equal(fresh.data.entitlement,'NOT_ENABLED');
  await revoke(cookie(fresh),runtime);assert.equal((await read(cookie(fresh),runtime)).data.status,'not_authenticated');
  passed('fresh login and revocation work under restored restricted grants without entitlement');
  console.log(JSON.stringify({suite:'imperian-postgres-recovery',passed:evidence.length,failed:0,
   actualServerStopStart:true,customDumpRestore:true,runtimeRole:ROLE,liveServicesTouched:false}));
 }finally{
  process.env.IMPERIAN_DURABLE_AUTH_ENABLED='0';
  await Promise.allSettled([close(runtime),close(second),close(outage),close(admin)]);
  if(backup&&control.ready())control.cleanup(); // Backup stays inside the disposable container.
 }
}
if(require.main===module)main().catch(e=>{console.error('FAIL PostgreSQL recovery CI: '+e.message);process.exitCode=1;});
module.exports={main};
