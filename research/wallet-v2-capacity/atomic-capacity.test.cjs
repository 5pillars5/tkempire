'use strict';
// Disposable Redis only. No production addresses, credentials or network listener.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util');
const {mkdtempSync,rmSync,existsSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {createCapacity,initialState,CapacityError,charge}=require('./atomic-capacity.cjs');
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),'wallet-capacity-')),socket=join(dir,'redis.sock');
let server,seq=0;
async function redis(args){const {stdout}=await exec('redis-cli',['-s',socket,'--json',...args.map(String)],{timeout:10000,maxBuffer:4000000});return JSON.parse(stdout)}
before(async()=>{
 server=spawn('redis-server',['--port','0','--unixsocket',socket,'--unixsocketperm','700','--save','','--appendonly','no','--maxmemory-policy','noeviction','--dir',dir],{stdio:'ignore'});
 let error;server.on('error',e=>{error=e});
 for(let i=0;i<100;i++){if(error)throw error;if(existsSync(socket)){try{if(await redis(['PING'])==='PONG'){assert.deepEqual(await redis(['CONFIG','GET','maxmemory-policy']),{'maxmemory-policy':'noeviction'});return}}catch(e){if(e.code==='ERR_ASSERTION')throw e}}await sleep(50)}
 throw Error('private Redis did not start');
});
after(async()=>{if(server&&server.exitCode===null&&server.pid){const closed=new Promise(r=>server.once('close',r));server.kill('SIGTERM');await closed}rmSync(dir,{recursive:true,force:true})});
async function fixture(limits={},transport=redis){const namespace='research-wallet-capacity-case-'+(++seq);const client=(r=transport)=>createCapacity(r,{namespace,limits});const c=client();assert.equal(await redis(['SET',c.stateKey,initialState(c.policy),'NX']),'OK');return {c,client}}
const deny=(p,code)=>assert.rejects(p,e=>e instanceof CapacityError&&e.code===code);
const state=async c=>JSON.parse(await redis(['GET',c.stateKey]));
const spent=s=>Object.values(s.buckets).reduce((a,b)=>a+b,0);
test('real Redis concurrent reservation cannot overshoot cache ceiling',async()=>{
 const {c,client}=await fixture({cap:100000});
 const out=await Promise.allSettled(Array.from({length:16},(_,i)=>client().reserve('key-'+i,25000)));
 assert.equal(out.filter(x=>x.status==='fulfilled').length,2);
 for(const x of out.filter(x=>x.status==='rejected'))assert.equal(x.reason.code,'CACHE_CAPACITY');
 const s=await state(c);assert.equal(Object.keys(s.entries).length,2);assert.ok(Object.values(s.entries).reduce((a,r)=>a+charge(r.max),0)<=100000);
});
test('same key lease, replacement delta, cache hit and integrity',async()=>{
 const {c,client}=await fixture({cap:60000});
 const owner=await c.reserve('a',25000);await deny(client().reserve('a',25000),'LEASE_BUSY');
 const payload='x'.repeat(25000);assert.equal(await c.publish('a',owner,payload,60000),true);
 assert.equal(await client().read('a'),payload);
 const next=await client().reserve('a',30000);assert.equal(await c.publish('a',next,'new',60000),true);assert.equal(await client().read('a'),'new');
 assert.ok(await client().reserve('b',25000));
 await redis(['SET',c.cacheKey('a'),'bad','PX',60000]);await deny(c.read('a'),'CACHE_INTEGRITY');
});
test('lease expiration releases reservation and stale writer cannot publish',async()=>{
 const {c}=await fixture({cap:35000,lease:250});
 const old=await c.reserve('a',25000);await deny(c.reserve('b',25000),'CACHE_CAPACITY');await sleep(350);
 const next=await c.reserve('a',25000);await deny(c.publish('a',old,'stale',1000),'LEASE_INVALID');assert.equal(await c.publish('a',next,'fresh',1000),true);
 assert.equal(await c.read('a'),'fresh');
});
test('payload TTL reclaims capacity using Redis time',async()=>{
 const {c}=await fixture({cap:35000});
 const o=await c.reserve('a',25000);await c.publish('a',o,'x'.repeat(25000),1000);await deny(c.reserve('b',25000),'CACHE_CAPACITY');
 await sleep(1100);assert.equal(await c.read('a'),null);assert.ok(await c.reserve('b',25000));
});
test('bandwidth ceiling charges hits before returning data and never refunds',async()=>{
 const {c}=await fixture({transfer:325000});
 const o=await c.reserve('a',25000);await c.publish('a',o,'x'.repeat(25000),60000);
 assert.equal((await c.read('a')).length,25000);const s=await state(c);assert.equal(spent(s),324576);
 await deny(c.read('a'),'BANDWIDTH');assert.equal(spent(await state(c)),324576);
});
test('concurrent transfer reservations cannot overshoot',async()=>{
 const {c,client}=await fixture({transfer:40000});
 const out=await Promise.allSettled(Array.from({length:12},(_,i)=>client().reserve('a'+i,1)));
 assert.equal(out.filter(x=>x.status==='fulfilled').length,2);for(const x of out.filter(x=>x.status==='rejected'))assert.equal(x.reason.code,'BANDWIDTH');
 assert.equal(spent(await state(c)),32780);
});
test('rolling window conservatively expires buckets, not client-clock values',async()=>{
 const {c}=await fixture({transfer:20000,window:800,bucket:100});
 await c.reserve('a',1);await deny(c.reserve('b',1),'BANDWIDTH');await sleep(1000);assert.ok(await c.reserve('b',1));
});
test('lost reserve response keeps charge and blocks duplicate lease',async()=>{
 const {c,client}=await fixture();const lost=client(async args=>{await redis(args);throw Error('simulated response loss')});
 await deny(lost.reserve('a',100),'REDIS_UNAVAILABLE');await deny(c.reserve('a',100),'LEASE_BUSY');assert.equal(spent(await state(c)),16984);
});
test('missing malformed dirty and mismatched state fail closed without auto initialization',async()=>{
 const {c,client}=await fixture();const good=await redis(['GET',c.stateKey]);
 await redis(['DEL',c.stateKey]);await deny(c.read('a'),'STATE_MISSING');assert.equal(await redis(['EXISTS',c.stateKey]),0);
 await redis(['SET',c.stateKey,'{broken']);await deny(c.read('a'),'STATE_INVALID');
 const dirty=JSON.parse(good);dirty.dirty=true;await redis(['SET',c.stateKey,JSON.stringify(dirty)]);await deny(c.reserve('a',1),'STATE_INVALID');
 const wrong=JSON.parse(good);wrong.policy.cap--;await redis(['SET',c.stateKey,JSON.stringify(wrong)]);await deny(c.read('a'),'POLICY_MISMATCH');
 await redis(['SET',c.stateKey,good]);assert.equal(await client().read('a'),null);
});
test('transport unavailable is fail closed, existing reservations survive new clients',async()=>{
 const {c,client}=await fixture();const o=await c.reserve('a',100);
 await deny(client(async()=>{throw Error('unreachable')}).read('a'),'REDIS_UNAVAILABLE');
 await deny(client().reserve('a',100),'LEASE_BUSY');assert.equal(await client().publish('a',o,'ok',1000),true);assert.equal(await c.read('a'),'ok');
});
test('entry cardinality and malformed counter fail closed',async()=>{
 const {c}=await fixture({entries:1});await c.reserve('a',1);await deny(c.reserve('b',1),'CACHE_ENTRIES');
 const s=await state(c);s.buckets[Object.keys(s.buckets)[0]]='bad';await redis(['SET',c.stateKey,JSON.stringify(s)]);await deny(c.read('a'),'STATE_INVALID');
});
