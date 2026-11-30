'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {Wallet}=require('ethers');
const a=require('../lib/imperian-auth.js');
const {PgAuthStore,hash,databaseStore}=require('../lib/imperian-auth-store.js');
const {createHandlers}=require('../lib/imperian-auth-handlers.js');
const {openTestDb}=require('./helpers/imperian-auth-db.js');
const headers={host:'tkempire.io',origin:'https://tkempire.io'};
let db,wallet,previous;
before(async()=>{
 previous={};for(const k of ['IMPERIAN_SESSION_SECRET','IMPERIAN_ALLOWED_HOSTS','IMPERIAN_DURABLE_AUTH_ENABLED','IMPERIAN_AUTH_DATABASE_URL'])previous[k]=process.env[k];
 process.env.IMPERIAN_SESSION_SECRET='k'.repeat(72);
 process.env.IMPERIAN_ALLOWED_HOSTS='tkempire.io,www.tkempire.io';
 process.env.IMPERIAN_DURABLE_AUTH_ENABLED='1';
 delete process.env.IMPERIAN_AUTH_DATABASE_URL;
 db=await openTestDb({durable:true,real:true});wallet=Wallet.createRandom();
});
after(async()=>{if(db)await db.close();for(const [k,v] of Object.entries(previous||{})){
 if(v===undefined)delete process.env[k];else process.env[k]=v;
}});
function res(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(d){this.data=d;return this;}};}
function store(){return new PgAuthStore({query:(...args)=>(db.authQuery||db.query)(...args)});}
function handlers(authStore=store()){return createHandlers({storeFactory:()=>authStore});}
async function issue(h=handlers()){
 const r=res();await h.challenge({method:'POST',headers},r);assert.equal(r.code,200);
 const cookie=r.headers['Set-Cookie'].split(';')[0];
 const body={address:wallet.address,message:a.message(r.data.challenge,wallet.address)};
 body.signature=await wallet.signMessage(body.message);
 return {cookie,body,challenge:r.data.challenge};
}
async function login(input,h=handlers()){
 const r=res();await h.session({method:'POST',headers:{...headers,cookie:input.cookie},body:input.body},r);return r;
}
function sessionCookie(r){return r.headers['Set-Cookie'].find(s=>s.startsWith('imperian_session=')).split(';')[0];}
async function read(cookie,h=handlers(),extra={}){const r=res();await h.session({method:'GET',headers:{host:headers.host,cookie,...extra}},r);return r;}
async function revoke(cookie,h=handlers(),extra={}){const r=res();await h.session({method:'DELETE',headers:{...headers,cookie,...extra}},r);return r;}

test('default handlers stay disabled until the feature gate and database are configured',async()=>{
 delete process.env.IMPERIAN_DURABLE_AUTH_ENABLED;
 let r=res();await require('../api/imperian/challenge.js')({method:'POST',headers},r);assert.equal(r.code,503);
 process.env.IMPERIAN_DURABLE_AUTH_ENABLED='1';
 r=res();await require('../api/imperian/challenge.js')({method:'POST',headers},r);assert.equal(r.code,503);
 assert.throws(()=>databaseStore());
});
test('challenge nonce is persisted only as a hash',async()=>{
 const i=await issue();const r=await db.query('SELECT nonce_hash FROM imperian_auth.login_nonces WHERE nonce_hash=$1',[hash(i.challenge.nonce)]);
 assert.equal(r.rows.length,1);assert.notEqual(r.rows[0].nonce_hash,i.challenge.nonce);
});
test('database configuration rejects URL overrides that could disable verified TLS',()=>{
 const previousUrl=process.env.IMPERIAN_AUTH_DATABASE_URL;
 try{
  for(const suffix of ['?ssl=0','?sslmode=disable','?sslrootcert=/tmp/file',
   '?uselibpqcompat=true','?statement_timeout=0','#fragment']){
   process.env.IMPERIAN_AUTH_DATABASE_URL='postgres://runtime:unused@db.example.test/auth'+suffix;
   assert.throws(()=>databaseStore());
  }
  process.env.IMPERIAN_AUTH_DATABASE_URL='postgres://runtime:unused@%2fvar%2frun/auth';
  assert.throws(()=>databaseStore());
 }finally{if(previousUrl===undefined)delete process.env.IMPERIAN_AUTH_DATABASE_URL;else process.env.IMPERIAN_AUTH_DATABASE_URL=previousUrl;}
});
test('simultaneous logins through independent handler instances consume a nonce exactly once',async()=>{
 const i=await issue();const r=await Promise.all([login(i,handlers()),login(i,handlers())]);
 assert.deepEqual(r.map(x=>x.code).sort(),[200,403]);
 assert.equal((await login(i)).code,403);
 assert.equal(r.find(x=>x.code===200).data.entitlement,'NOT_ENABLED');
});
test('database expiry rejects an otherwise valid signed challenge',async()=>{
 const i=await issue();await db.query(`UPDATE imperian_auth.login_nonces SET
  created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE nonce_hash=$1`,[hash(i.challenge.nonce)]);
 assert.equal((await login(i)).code,403);
});
test('invalid signature cannot consume a valid nonce',async()=>{
 const i=await issue();const wrong={...i,body:{...i.body,signature:'0x'+'00'.repeat(65)}};
 assert.equal((await login(wrong)).code,403);assert.equal((await login(i)).code,200);
});
test('an unpersisted or wrong-domain signed challenge cannot create a session',async()=>{
 const d=a.challengeData(headers.host),body={address:wallet.address,message:a.message(d,wallet.address)};
 body.signature=await wallet.signMessage(body.message);
 const cookie='imperian_challenge='+a.sign({...d,exp:Date.parse(d.expirationTime)},a.key());
 assert.equal((await login({cookie,body})).code,403);
 const i=await issue(),r=res();
 await handlers().session({method:'POST',headers:{host:'www.tkempire.io',origin:'https://www.tkempire.io',cookie:i.cookie},body:i.body},r);
 assert.equal(r.code,403);assert.equal((await login(i)).code,200);
});
test('a failed session insert rolls back nonce consumption',async()=>{
 const i=await issue(),s=store(),id='a'.repeat(64);
 await db.query(`INSERT INTO imperian_auth.sessions (session_hash,wallet_address,domain,expires_at)
  VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`,[hash(id),wallet.address.toLowerCase(),headers.host]);
 await assert.rejects(s.exchange(i.challenge,wallet.address.toLowerCase(),id));
 assert.equal(await s.exchange(i.challenge,wallet.address.toLowerCase(),'b'.repeat(64)),true);
});
test('session and consumed nonce survive store reopen and new handlers',async()=>{
 const i=await issue(),r=await login(i),cookie=sessionCookie(r);await db.reopen();
 assert.equal((await read(cookie)).data.status,'wallet_authenticated');
 assert.equal((await login(i)).code,403);
});
test('logout revokes a copied cookie across handlers and store reopen',async()=>{
 const cookie=sessionCookie(await login(await issue()));
 assert.equal((await revoke(cookie)).code,200);
 assert.equal((await read(cookie)).data.status,'not_authenticated');
 await db.reopen();assert.equal((await read(cookie)).data.status,'not_authenticated');
 assert.equal((await revoke(cookie)).code,200);
});
test('expired database session is denied before cookie max age',async()=>{
 const cookie=sessionCookie(await login(await issue())),id=cookie.split('=')[1];
 await db.query(`UPDATE imperian_auth.sessions SET created_at=clock_timestamp()-interval '2 days',
  expires_at=clock_timestamp()-interval '1 second' WHERE session_hash=$1`,[hash(id)]);
 assert.equal((await read(cookie)).data.status,'not_authenticated');
});
test('legacy signed cookies, unknown ids and a different allowed domain cannot authenticate',async()=>{
 const legacy=a.sign({kind:'session',address:wallet.address,id:'x',exp:Date.now()+60000},a.key());
 assert.equal((await read('imperian_session='+legacy)).data.status,'not_authenticated');
 assert.equal((await read('imperian_session='+'f'.repeat(64))).data.status,'not_authenticated');
 const cookie=sessionCookie(await login(await issue()));
 assert.equal((await read(cookie,handlers(),{host:'www.tkempire.io'})).data.status,'not_authenticated');
});
test('cross-origin login and logout are denied without revoking the session',async()=>{
 const h=handlers(),r=res();await h.challenge({method:'POST',headers:{...headers,origin:'https://evil.test'}},r);assert.equal(r.code,403);
 const i=await issue(),bad=res();await h.session({method:'POST',headers:{...headers,cookie:i.cookie,origin:'https://evil.test'},body:i.body},bad);assert.equal(bad.code,403);
 const cookie=sessionCookie(await login(i));assert.equal((await revoke(cookie,h,{origin:'https://evil.test'})).code,403);
 assert.equal((await read(cookie)).data.status,'wallet_authenticated');
});
test('store outages fail closed on challenge, login, lookup and logout without issuing cookies',async()=>{
 const fail=async()=>{throw Error('secret connection string must not escape');};
 const h=handlers({issue:fail,exchange:fail,lookup:fail,revoke:fail});
 const r=res();await h.challenge({method:'POST',headers},r);
 const i=await issue(),cookie=sessionCookie(await login(await issue()));
 for(const response of [r,await login(i,h),await read(cookie,h),await revoke(cookie,h)]){
  assert.equal(response.code,503);assert.equal(response.headers['Set-Cookie'],undefined);
  assert.deepEqual(response.data,{status:'wallet_auth_unavailable'});
 }
});
test('only the current session is revoked and no raw session token is stored',async()=>{
 const c1=sessionCookie(await login(await issue())),c2=sessionCookie(await login(await issue()));
 const id=c1.split('=')[1],r=await db.query('SELECT session_hash FROM imperian_auth.sessions WHERE session_hash=$1',[hash(id)]);
 assert.equal(r.rows.length,1);assert.notEqual(r.rows[0].session_hash,id);
 await revoke(c1);assert.equal((await read(c2)).data.status,'wallet_authenticated');
});
