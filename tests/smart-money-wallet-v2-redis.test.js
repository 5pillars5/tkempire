'use strict';
// No external service, credentials, or production data: a private Redis
// subprocess with TCP disabled, a unique Unix socket and persistence disabled.
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {mkdtempSync,rmSync,existsSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {createBudget,redisFromEnv,protectedInfo,BudgetError,LIMIT}=require('../lib/smart-money-wallet-budget.js');
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),'wallet-redis-')),socket=join(dir,'redis.sock');
let server;
async function redis(args){
 try{
  const {stdout}=await exec('redis-cli',['-s',socket,'--json',...args.map(String)],{timeout:10000,maxBuffer:4000000});
  return JSON.parse(stdout);
 }catch{throw new BudgetError('BUDGET_UNAVAILABLE');}
}
const rolling='empire:{wallet-v2}:rolling',admission='empire:{wallet-v2}:admit';
const charged=async()=> (await redis(['ZRANGE',rolling,'0','-1'])).reduce((a,s)=>a+Number(s.split('|').at(-1)),0);
const id=k=>createHash('sha256').update(JSON.stringify(k)).digest('hex');
const lease=k=>'empire:{wallet-v2}:lease:'+id(k);
const client=()=>createBudget(args=>redis(args));
const rejected=(p,code)=>assert.rejects(p,e=>e instanceof BudgetError&&e.code===code);
before(async()=>{
 server=spawn('redis-server',['--port','0','--unixsocket',socket,'--unixsocketperm','700','--save','','--appendonly','no','--maxmemory-policy','noeviction','--dir',dir],{stdio:'ignore'});
 let error;server.on('error',e=>{error=e;});
 for(let i=0;i<100;i++){
  if(error)throw error;
  if(existsSync(socket)){try{if(await redis(['PING'])==='PONG')return;}catch{}}
  await sleep(50);
 }
 throw Error('Private Redis did not start');
});
after(async()=>{
 if(server&&server.exitCode===null&&server.pid){const closed=new Promise(r=>server.once('close',r));server.kill('SIGTERM');await closed;}
 rmSync(dir,{recursive:true,force:true});
});
beforeEach(async()=>assert.equal(await redis(['FLUSHDB']),'OK'));
test('concurrent distinct instances cannot exceed global rolling weight',async()=>{
 let loads=0;
 const out=await Promise.allSettled(Array.from({length:20},(_,i)=>client().read(['unique',i],120,60000,async()=>{loads++;await sleep(50);return {i};})));
 assert.equal(loads,2);
 assert.equal(out.filter(x=>x.status==='fulfilled').length,2);
 for(const x of out.filter(x=>x.status==='rejected'))assert.equal(x.reason.code,'UPSTREAM_BUDGET');
 assert.equal(await charged(),240);assert.ok(await charged()<=LIMIT);
});
test('same-key in-flight lease blocks duplicate upstream load, then shared cache hits',async()=>{
 const key=['same','range'];let release,entered,loads=0;
 const gate=new Promise(r=>{release=r}),ready=new Promise(r=>{entered=r});
 const first=client().read(key,120,60000,async()=>{loads++;entered();await gate;return {rows:[1,2]};});
 await ready;
 try{
  const other=await Promise.allSettled(Array.from({length:12},()=>client().read(key,120,60000,async()=>{loads++;return null;})));
  assert.equal(other.filter(x=>x.status==='rejected'&&x.reason.code==='REQUEST_IN_FLIGHT').length,12);
  assert.equal(loads,1);
 }finally{release();}
 assert.deepEqual(await first,{rows:[1,2]});
 const cached=await client().read(key,120,60000,async()=>{loads++;return null;});
 assert.deepEqual(cached,{rows:[1,2]});assert.equal(loads,1);assert.equal(await charged(),120);
});
test('successful refund never exceeds reserved weight; failed requests retain it',async()=>{
 const c=client();
 assert.deepEqual(await c.read(['partial-weight'],120,60000,async()=>[1],()=>21),[1]);
 assert.equal(await charged(),21);
 await assert.rejects(c.read(['failed'],120,60000,async()=>{throw Error('upstream down');}),/upstream down/);
 assert.equal(await charged(),141);
 await c.read(['null'],120,60000,async()=>null);
 assert.equal(await charged(),261);
 await rejected(c.read(['denied'],120,60000,async()=>assert.fail('budget bypass')),'UPSTREAM_BUDGET');
});
test('expired lease owner cannot publish or release a successor lease',async()=>{
 const key=['lease'];let release,entered;
 const gate=new Promise(r=>{release=r}),ready=new Promise(r=>{entered=r});
 const first=client().read(key,120,60000,async()=>{entered();await gate;return 'old';});
 const rejectedFirst=rejected(first,'BUDGET_UNAVAILABLE');await ready;
 assert.equal(await redis(['PEXPIRE',lease(key),1]),1);await sleep(30);
 assert.equal(await client().read(key,120,60000,async()=> 'new'),'new');
 release();await rejectedFirst;
 assert.equal(await client().read(key,120,60000,async()=>assert.fail('stale overwrote cache')),'new');
 assert.equal(await charged(),240);
});
test('server clock expires old reservations, while admission is shared across clients',async()=>{
 const c=client();await c.read(['old'],300,60000,async()=>1);
 const members=await redis(['ZRANGE',rolling,'0','-1']);
 // Shift score only in this disposable database to exercise exact window expiry.
 await redis(['ZADD',rolling,0,members[0]]);
 await c.read(['new'],300,60000,async()=>2);assert.equal(await charged(),300);
 for(let offset=0;offset<220;offset+=20)await Promise.all(Array.from({length:20},()=>client().admit()));
 const out=await Promise.allSettled(Array.from({length:40},()=>client().admit()));
 assert.equal(out.filter(x=>x.status==='fulfilled').length,20);
 assert.equal(out.filter(x=>x.status==='rejected'&&x.reason.code==='REQUEST_LIMIT').length,20);
 assert.equal(await redis(['ZCARD',admission]),240);
});
test('REST configuration and errors fail closed; injected REST transport executes actual Redis scripts',async()=>{
 assert.throws(()=>redisFromEnv({}),e=>e.code==='BUDGET_UNCONFIGURED');
 assert.throws(()=>redisFromEnv({WALLET_V2_REDIS_REST_URL:'http://example.invalid',WALLET_V2_REDIS_REST_TOKEN:'x'}),e=>e.code==='BUDGET_UNCONFIGURED');
 const env={WALLET_V2_REDIS_REST_URL:'https://example.invalid',WALLET_V2_REDIS_REST_TOKEN:'test-only'};
 const down=createBudget(redisFromEnv(env,async()=>{throw Error('offline');}));
 let calls=0;await rejected(down.read(['blocked'],120,60000,async()=>{calls++;return 1;}),'BUDGET_UNAVAILABLE');assert.equal(calls,0);
 const actual=createBudget(redisFromEnv(env,async(url,opts)=>{
  assert.equal(url,'https://example.invalid');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,'Bearer test-only');
  return {ok:true,json:async()=>({result:await redis(JSON.parse(opts.body))})};
 }));
 const info=protectedInfo(actual,async()=>{calls++;return [1,2,3];},0);
 const request={type:'userFillsByTime',user:'0x'+'a'.repeat(40),startTime:0,endTime:0,aggregateByTime:false};
 assert.deepEqual(await info(request,1000),[1,2,3]);assert.deepEqual(await info(request,1000),[1,2,3]);
 assert.equal(calls,1);assert.equal(await charged(),21);
 await rejected(info({type:'order'},1000),'UNAPPROVED_INFO_TYPE');
});
