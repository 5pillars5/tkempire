'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util');
const {mkdtempSync,rmSync,existsSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {createHash}=require('node:crypto'),{performance}=require('node:perf_hooks');
const {createCapacity,initialState,CapacityError,DEFAULT}=require('./atomic-capacity.cjs');
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),'wallet-durable-')),socket=join(dir,'redis.sock');
let server,seq=0;
async function redis(args){const {stdout}=await exec('redis-cli',['-s',socket,'--json',...args.map(String)],{timeout:15000,maxBuffer:8000000});return JSON.parse(stdout)}
async function setLarge(key,value){
 const child=spawn('redis-cli',['-s',socket,'--json','-x','SET',key],{stdio:['pipe','pipe','pipe']});
 const result=new Promise((resolve,reject)=>{let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(out)):reject(Error('SET failed '+err)));});
 child.stdin.on('error',()=>{});child.stdin.end(value);assert.equal(await result,'OK');
}
async function start(){
 server=spawn('redis-server',['--port','0','--unixsocket',socket,'--unixsocketperm','700','--save','','--appendonly','yes','--appendfsync','always','--auto-aof-rewrite-percentage','0','--maxmemory-policy','noeviction','--dir',dir],{stdio:'ignore'});
 let err;server.on('error',e=>{err=e});
 for(let i=0;i<150;i++){if(err)throw err;if(existsSync(socket)){try{if(await redis(['PING'])==='PONG')return}catch{}}await sleep(40)}
 throw Error('private Redis did not start');
}
async function stop(signal){if(server&&server.exitCode===null&&server.signalCode===null){const done=new Promise(r=>server.once('close',r));server.kill(signal);await done}server=null}
before(start);after(async()=>{await stop('SIGTERM');rmSync(dir,{recursive:true,force:true})});
async function fixture(limits={},transport=redis){const namespace='research-wallet-capacity-durable-'+(++seq);const client=(r=transport)=>createCapacity(r,{namespace,limits});const c=client();assert.equal(await redis(['SET',c.stateKey,initialState(c.policy),'NX']),'OK');return {c,client}}
const deny=(p,code)=>assert.rejects(p,e=>e instanceof CapacityError&&e.code===code);
const state=async c=>JSON.parse(await redis(['GET',c.stateKey]));
const spent=s=>Object.values(s.buckets).reduce((a,b)=>a+b,0);
async function restart(signal){await stop(signal);await start()}
test('AOF always preserves acknowledged cache, transfer and active reservation across clean restart',async()=>{
 const {c,client}=await fixture();const owner=await c.reserve('saved',100);await c.publish('saved',owner,'saved-data',60000);
 const pending=await c.reserve('pending',100),before=await state(c);assert.equal(before.dirty,false);
 await restart('SIGTERM');const next=client();assert.deepEqual(await state(next),before);
 await deny(next.reserve('pending',100),'LEASE_BUSY');assert.equal(await next.read('saved'),'saved-data');
 assert.equal(await next.publish('pending',pending,'pending-data',60000),true);
 assert.ok(spent(await state(next))>spent(before));
});
test('AOF always preserves acknowledged transfer charges and payload across abrupt disposable process termination',async()=>{
 const {c,client}=await fixture();const owner=await c.reserve('saved',200);await c.publish('saved',owner,'acknowledged',60000);
 const before=await state(c);await restart('SIGKILL');assert.deepEqual(await state(client()),before);
 assert.equal(await client().read('saved'),'acknowledged');
 const policy=await redis(['CONFIG','GET','appendfsync']);assert.equal(policy.appendfsync,'always');
});
test('actual Lua runtime faults after dirty marker and after payload write persist across restart',async()=>{
 for(const afterPayload of [false,true]){
  const {c,client}=await fixture();const owner=await c.reserve('a',100);const clean=await state(c);
  const fault=client(async args=>{
   const a=[...args],needle=afterPayload?"redis.call('SET',KEYS[2],payload,'PX',ttl)":"s.dirty=true;persist()";
   assert.equal(a[1].split(needle).length,2);
   a[1]=a[1].replace(needle,needle+"\n redis.call('HSET',KEYS[1],'test-fault','x')"); // WRONGTYPE after persistent dirty marker
   return redis(a);
  });
  await deny(fault.publish('a',owner,'fault-payload',60000),'REDIS_UNAVAILABLE');
  const dirty=await state(c);assert.equal(dirty.dirty,true);assert.equal(spent(dirty),spent(clean));
  assert.equal(await redis(['GET',c.cacheKey('a')]),afterPayload?'fault-payload':null);
  await deny(c.read('a'),'STATE_INVALID');await deny(c.reserve('b',1),'STATE_INVALID');
  await restart('SIGTERM');assert.equal((await state(c)).dirty,true);await deny(client().read('a'),'STATE_INVALID');
 }
});
test('missing persisted state cannot be silently reinitialized after restart',async()=>{
 const {c,client}=await fixture();const owner=await c.reserve('a',100);await c.publish('a',owner,'payload',60000);
 await redis(['DEL',c.stateKey]);await restart('SIGTERM');
 await deny(client().read('a'),'STATE_MISSING');await deny(client().reserve('b',1),'STATE_MISSING');
 assert.equal(await redis(['EXISTS',c.stateKey]),0);assert.equal(await redis(['GET',c.cacheKey('a')]),'payload');
});
test('full 30-day minute-window and maximum entry cardinality: measured local latency and accounting',async()=>{
 const {c}=await fixture();const [sec,micro]=await redis(['TIME']),now=Number(sec)*1000+Math.floor(Number(micro)/1000),base=Math.floor(now/DEFAULT.bucket)*DEFAULT.bucket;
 const s=JSON.parse(initialState(c.policy));s.last=now;
 for(let i=0;i<43200;i++)s.buckets[String(base-i*60000)]=1000000;
 const digest=createHash('sha1').update('x').digest('hex');
 for(let i=0;i<512;i++){const key='full-'+i,id=createHash('sha256').update(JSON.stringify(key)).digest('hex');s.entries[id]={n:1,exp:now+3600000,digest,max:0,untilAt:0,owner:''};}
 const pairs=[];for(let i=0;i<512;i++)pairs.push(c.cacheKey('full-'+i),'x');assert.equal(await redis(['MSET',...pairs]),'OK');
 assert.equal(await redis(['EVAL',"for _,k in ipairs(KEYS) do redis.call('PEXPIRE',k,3600000) end return #KEYS",512,...Array.from({length:512},(_,i)=>c.cacheKey('full-'+i))]),512);
 const encoded=JSON.stringify(s);await setLarge(c.stateKey,encoded);
 const times=[];for(let i=0;i<20;i++){const t=performance.now();assert.equal(await c.read('full-'+i),'x');times.push(performance.now()-t)}
 const concurrent=await Promise.all(Array.from({length:16},async(_,i)=>{const t=performance.now();assert.equal(await c.read('full-'+i),'x');return performance.now()-t}));
 const p95=arr=>[...arr].sort((a,b)=>a-b)[Math.ceil(arr.length*.95)-1];
 const end=await state(c),memory=await redis(['MEMORY','USAGE',c.stateKey]);
 assert.equal(Object.keys(end.entries).length,512);assert.ok(Object.keys(end.buckets).length>=43198);
 // Allow one expired minute during benchmark; no transfer undercount beyond actual pruned bucket.
 const expected=43200000000+36*(6+8192);assert.ok(spent(end)<=expected&&spent(end)>=expected-2000000);
 const evidence={seeded_buckets:43200,entries:512,seed_json_bytes:Buffer.byteLength(encoded),redis_state_bytes:memory,sequential_p95_ms:p95(times),concurrent_p95_ms:p95(concurrent),max_ms:Math.max(...times,...concurrent),reserved_transfer:spent(end),redis_version:(await exec('redis-server',['--version'])).stdout.trim(),persistence:'appendfsync always'};
 console.log('FULL_WINDOW_EVIDENCE='+JSON.stringify(evidence));
 assert.ok(evidence.sequential_p95_ms<=500,'local sequential p95 exceeds 500ms research gate');assert.ok(evidence.concurrent_p95_ms<=2500,'local concurrent p95 exceeds 2500ms research gate');
});
