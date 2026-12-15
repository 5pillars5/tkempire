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

test('per-visitor admission is atomic, rejected traffic does not consume the shared allowance',async()=>{
 const {VISITOR_REQUEST_LIMIT}=require('../lib/smart-money-wallet-budget.js');
 const spam=await Promise.allSettled(Array.from({length:40},()=>client().admit('visitor-a')));
 assert.equal(spam.filter(x=>x.status==='fulfilled').length,VISITOR_REQUEST_LIMIT);
 assert.ok(spam.filter(x=>x.status==='rejected').every(x=>x.reason.code==='VISITOR_REQUEST_LIMIT'));
 await client().admit('visitor-b');
 assert.equal(await redis(['ZCARD',admission]),VISITOR_REQUEST_LIMIT+1);
});
test('per-visitor rolling upstream weight leaves capacity for another visitor; refunds and cache hits shared',async()=>{
 const {VISITOR_WEIGHT_LIMIT}=require('../lib/smart-money-wallet-budget.js');
 const read=(key,weight,visitor,actual)=>client().read(key,weight,60000,async()=>({key}),actual,visitor);
 await read(['a'],120,'a');
 await rejected(read(['b'],120,'a'),'VISITOR_UPSTREAM_BUDGET');
 await read(['b'],120,'b');assert.equal(await charged(),240);
 assert.deepEqual(await client().read(['a'],120,60000,async()=>assert.fail('cache miss'),undefined,'b'),{key:['a']});
 assert.equal(await charged(),240);
 await read(['refund'],40,'a',()=>20);
 assert.equal(await charged(),260);
 await rejected(read(['overflow'],41,'a'),'VISITOR_UPSTREAM_BUDGET');
 assert.equal(VISITOR_WEIGHT_LIMIT,180);
});
test('visitor identity ignores spoofable forwarding chain and groups IPv6 /64; missing identity fails closed',()=>{
 const {visitorFromRequest}=require('../lib/smart-money-wallet-budget.js'),env={VERCEL:'1',WALLET_V2_VISITOR_KEY:'x'.repeat(32)};
 const req=(ip,spoof='')=>({headers:{'x-vercel-forwarded-for':ip,'x-forwarded-for':spoof}});
 assert.equal(visitorFromRequest(req('192.0.2.1','203.0.113.2'),env),visitorFromRequest(req('192.0.2.1'),env));
 assert.equal(visitorFromRequest(req('192.0.2.1'),env),visitorFromRequest(req('::ffff:192.0.2.1'),env));
 assert.equal(visitorFromRequest(req('2001:db8:1:2::1'),env),visitorFromRequest(req('2001:db8:1:2::2'),env));
 assert.notEqual(visitorFromRequest(req('2001:db8:1:2::1'),env),visitorFromRequest(req('2001:db8:1:3::1'),env));
 assert.throws(()=>visitorFromRequest(req('192.0.2.1, 192.0.2.2'),env),e=>e.code==='VISITOR_ID_UNAVAILABLE');
 assert.throws(()=>visitorFromRequest(req('192.0.2.1'),{}),e=>e.code==='VISITOR_ID_UNAVAILABLE');
});
test('disposable Redis capacity samples: raw cache payload and allocator overhead',async()=>{
 // Payloads model small and saturated fill pages; actual production distributions are separate.
 const {MAX_BYTES}=require('../lib/smart-money-wallet-budget.js');
 const measurements=[];
 for(const bytes of [25000,500000,MAX_BYTES-100]){
  const value='x'.repeat(bytes-2),key=['capacity',bytes],cacheKey='empire:{wallet-v2}:cache:'+id(key);
  const serialized=JSON.stringify(value);
  // stdin avoids the OS command argument size limit for saturated pages.
  const cli=spawn('redis-cli',['-s',socket,'-x','SET',cacheKey],{stdio:['pipe','pipe','pipe']});
  const exit=new Promise((resolve,reject)=>{cli.on('error',reject);cli.on('close',resolve);});cli.stdin.end(serialized);assert.equal(await exit,0);
  assert.equal(await redis(['PEXPIRE',cacheKey,600000]),1);
  const memory=await redis(['MEMORY','USAGE',cacheKey,'SAMPLES','0']);
  const stored=await redis(['STRLEN',cacheKey]);assert.equal(stored,bytes);assert.ok(memory>=stored);
  measurements.push({payload_bytes:stored,redis_key_memory_bytes:memory,ratio:memory/stored,ttl_ms:await redis(['PTTL',cacheKey])});
 }
 // INFO is a Redis text response, not a JSON reply. Keep the strict JSON
 // decoder for all functional assertions and use the same private socket here.
 const {stdout:info}=await exec('redis-cli',['-s',socket,'--raw','INFO','memory'],{timeout:10000,maxBuffer:4000000});
 assert.match(info,/(?:^|\r?\n)# Memory(?:\r?\n|$)/);
 const fields=Object.fromEntries(info.split(/\r?\n/).filter(line=>/^[a-z_]+:\d+$/.test(line)).map(line=>{const [k,v]=line.split(':');return [k,Number(v)]}));
 for(const k of ['used_memory','used_memory_peak','used_memory_rss'])assert.ok(Number.isSafeInteger(fields[k])&&fields[k]>0,'missing Redis INFO memory field '+k);
 assert.ok(fields.used_memory>=measurements.reduce((sum,m)=>sum+m.redis_key_memory_bytes,0),'total memory must cover sample keys');
 console.log('WALLET_REDIS_CAPACITY='+JSON.stringify({synthetic:true,measurements,redis_memory:fields}));
});
