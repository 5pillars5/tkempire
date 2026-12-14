'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util'),{mkdtempSync,rmSync,existsSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {createCapacity,initialState,SCRIPT}=require('./atomic-capacity.cjs');
const {createMeter,meterInitial,createProviderTransport,createIntegratedBudget,createCandidateRoute}=require('./wallet-api-integration.cjs');
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),'wallet-api-integration-'));let seq=0,servers=[];
async function instance(name){
 const socket=join(dir,name+'.sock');
 const child=spawn('redis-server',['--port','0','--unixsocket',socket,'--unixsocketperm','700','--save','','--appendonly','no','--maxmemory-policy','noeviction','--dir',dir],{stdio:'ignore'});
 servers.push(child);let error;child.on('error',e=>error=e);
 const call=async args=>{const {stdout}=await exec('redis-cli',['-s',socket,'--json',...args.map(String)],{timeout:10000,maxBuffer:4000000});return JSON.parse(stdout)};
 for(let i=0;i<100;i++){if(error)throw error;if(existsSync(socket))try{if(await call(['PING'])==='PONG')return call}catch{}await sleep(40)}
 throw Error('redis did not start');
}
let control,provider;
before(async()=>{control=await instance('control');provider=await instance('provider')});
after(async()=>{await Promise.all(servers.map(c=>c.exitCode===null&&c.signalCode===null?new Promise(r=>{c.once('close',r);c.kill('SIGTERM')}):Promise.resolve()));rmSync(dir,{recursive:true,force:true})});
async function fixture({limit=60000000000,capacityLimits={maxPayload:25000},behavior}={}){
 const namespace='research-wallet-capacity-integration-'+(++seq),calls=[];
 const sendOnce=async(body,max)=>{
  const a=JSON.parse(body);calls.push({op:a[5],bytes:Buffer.byteLength(body),max});
  const run=async()=>JSON.stringify({result:await provider(a)});
  return behavior?behavior(a,run):run();
 };
 const meter=createMeter(control,namespace,limit),cap=createCapacity(provider,{namespace,limits:capacityLimits});
 assert.equal(await control(['SET',meter.stateKey,meterInitial(limit),'NX']),'OK');
 assert.equal(await provider(['SET',cap.stateKey,initialState(cap.policy),'NX']),'OK');
 const transport=()=>createProviderTransport({meter:createMeter(control,namespace,limit),sendOnce,maxPayload:capacityLimits.maxPayload??2100000});
 const client=()=>createCapacity(transport(),{namespace,limits:capacityLimits});
 const budget=()=>createIntegratedBudget({controlRedis:control,sendOnce,namespace,limit,capacityLimits});
 const spend=async()=>Object.values(JSON.parse(await control(['GET',meter.stateKey])).buckets).reduce((a,b)=>a+b,0);
 return {meter,cap,calls,client,budget,spend,transport};
}
test('actual provider Redis publication permit single use across instances',async()=>{
 const f=await fixture(),a=f.client(),b=f.client(),owner=await a.reserve('k',100);
 const out=await Promise.allSettled([a.publish('k',owner,'payload',60000),b.publish('k',owner,'payload',60000)]);
 assert.equal(out.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(f.calls.filter(x=>x.op==='publish').length,1);
 assert.equal(await b.read('k'),'payload');assert.ok(await f.spend()>0);
});
test('wrong key, oversized and replayed publication rejected before provider transport',async()=>{
 const f=await fixture(),a=f.client(),o=await a.reserve('a',10);
 await assert.rejects(a.publish('b',o,'x',1000));
 await assert.rejects(a.publish('a',o,'x'.repeat(11),1000));
 assert.equal(f.calls.filter(x=>x.op==='publish').length,0);
 await a.publish('a',o,'x',60000);await assert.rejects(a.publish('a',o,'x',60000));
 assert.equal(f.calls.filter(x=>x.op==='publish').length,1);
});
test('lost publication response retains debit and permanently consumes permit for its lease',async()=>{
 const f=await fixture({behavior:async(a,run)=>{const raw=await run();if(a[5]==='publish')throw Error('lost response');return raw}});
 const a=f.client(),o=await a.reserve('a',100);const before=await f.spend();
 await assert.rejects(a.publish('a',o,'ok',60000));const after=await f.spend();assert.ok(after>before);
 await assert.rejects(f.client().publish('a',o,'ok',60000));assert.equal(await f.spend(),after);
 assert.equal(f.calls.filter(x=>x.op==='publish').length,1);assert.equal(await a.read('a'),'ok');
});
test('meter missing and exhaustion deny before provider traffic including failed replies',async()=>{
 const f=await fixture({limit:200000,behavior:async()=>{throw Error('failed provider')}});
 await assert.rejects(f.client().read('a'));const spent=await f.spend();assert.ok(spent>0);
 assert.equal(f.calls.length,1);
 await assert.rejects(f.client().read('a'));assert.equal(f.calls.length,1);assert.equal(await f.spend(),spent);
 await control(['DEL',f.meter.stateKey]);await assert.rejects(f.client().reserve('b',1));assert.equal(f.calls.length,1);
});
test('concurrent metering cannot exceed shared provider envelope',async()=>{
 const f=await fixture({limit:40000});
 const out=await Promise.allSettled(Array.from({length:8},(_,i)=>f.client().reserve('k'+i,10)));
 assert.ok(out.some(x=>x.status==='fulfilled'));assert.ok(out.some(x=>x.status==='rejected'));
 assert.ok(await f.spend()<=40000);assert.equal(f.calls.length,out.filter(x=>x.status==='fulfilled').length);
});
test('candidate API real route uses original admission and capacity-only shared evidence cache',async()=>{
 const f=await fixture(),A='0x'+'a'.repeat(40),asof=Math.floor(Date.now()/300000)*300000;
 const W={updated_at:new Date().toISOString(),wallets:[{address:A,rank:1,month:{vlm:5,pnl:1}}]};
 let loads=0,watch=0;
 const routeFor=()=>createCandidateRoute({budget:f.budget(),env:{VERCEL:'1',WALLET_V2_VISITOR_KEY:'x'.repeat(32)},watchlist:async()=>{watch++;return W},info:async b=>{loads++;return b.type==='clearinghouseState'?{assetPositions:[]}:[]}});
 const call=async(url,headers={'x-vercel-forwarded-for':'192.0.2.1'},method='GET')=>{
  const r={headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.code=n;return this},json(v){this.body=v;return this}};
  await routeFor()({method,url,headers},r);return r;
 };
 const url='/api/smart-money?wallet='+A+'&view=meta&asof='+asof;
 const first=await call(url);assert.equal(first.code,200,JSON.stringify(first.body));assert.equal(first.body.execution_authority,'none');
 const n=loads,initialWatch=watch,second=await call(url);assert.equal(second.code,200);assert.equal(loads,n);assert.equal(watch,initialWatch);
 assert.equal((await call(url,{})).code,503);assert.equal((await call(url,undefined,'POST')).code,405);
 assert.equal((await call(url.replace(A,'0x'+'b'.repeat(40)))).code,404);assert.equal(loads,n);
 const keys=await control(['KEYS','research:*:controls:cache:*']);assert.equal(keys.length,0);
 assert.ok((await f.spend())>0);
});
test('capacity denial and provider outage are fail closed, no evidence returned',async()=>{
 const f=await fixture({capacityLimits:{maxPayload:25000,cap:1500}}),b=f.budget();await b.admit('v');
 let loads=0;await assert.rejects(b.read(['large'],1,60000,async()=>{loads++;return 'x'.repeat(2000)},undefined,'v'),e=>e.code==='BUDGET_UNAVAILABLE');assert.equal(loads,1);
 assert.equal(f.calls.filter(x=>x.op==='publish').length,0);
 await control(['DEL',f.meter.stateKey]);
 await assert.rejects(b.read(['next'],1,60000,async()=>{loads++;return []},undefined,'v'),e=>e.code==='BUDGET_UNAVAILABLE');assert.equal(loads,1);
});

test('actual atomic command field layout and permit size remain aligned',async()=>{
 const permits=[],consumes=[],debits=[],requests=[];
 const meter={register:async(...a)=>permits.push(a),consume:async(...a)=>consumes.push(a),debit:async n=>debits.push(n)};
 const transport=createProviderTransport({meter,maxPayload:25000,sendOnce:async body=>{
  const a=JSON.parse(body);requests.push(a);
  assert.equal(a[1],SCRIPT);assert.equal(a[2],2);
  if(a[5]==='reserve')return JSON.stringify({result:['OK',a[15]]});
  return JSON.stringify({result:['OK','PUBLISHED']});
 }});
 const c=createCapacity(transport,{namespace:'research-wallet-capacity-layout',limits:{maxPayload:25000}});
 const owner=await c.reserve('a',123);
 assert.equal(requests[0][14],123);assert.equal(requests[0][15],owner);assert.equal(permits.length,1);
 assert.equal(permits[0][1],123);assert.ok(permits[0][2]>0&&permits[0][2]<=15000);
 await c.publish('a',owner,'payload',1000);
 assert.deepEqual(requests[1].slice(14),[owner,'payload',1000]);
 assert.equal(consumes.length,1);assert.equal(consumes[0][0],permits[0][0]);assert.equal(consumes[0][2],7);assert.equal(debits.length,1);
});
test('late reserve ACK cannot create a fresh full-lifetime permit',async()=>{
 let registered=0;
 const meter={debit:async()=>{},register:async()=>{registered++}};
 const transport=createProviderTransport({meter,permitMs:50,maxPayload:25000,sendOnce:async body=>{
  await sleep(80);return JSON.stringify({result:['OK',JSON.parse(body)[15]]});
 }});
 const c=createCapacity(transport,{namespace:'research-wallet-capacity-late',limits:{maxPayload:25000,lease:50}});
 await assert.rejects(c.reserve('a',10));assert.equal(registered,0);
});
test('candidate preserves original visitor, global request and weight limits',async()=>{
 const f=await fixture(),b=f.budget(),other=f.budget();
 for(let i=0;i<24;i++)await b.admit('one');
 await assert.rejects(other.admit('one'),e=>e.code==='VISITOR_REQUEST_LIMIT');
 for(let i=0;i<216;i++)await b.admit('unique-'+i);
 await assert.rejects(other.admit('extra'),e=>e.code==='REQUEST_LIMIT');
 assert.equal(f.calls.length,0);
 const w=await fixture(),x=w.budget(),y=w.budget();
 await x.read('one',120,60000,async()=>({a:1}),undefined,'v1');
 await assert.rejects(y.read('two',120,60000,async()=>({a:2}),undefined,'v1'),e=>e.code==='VISITOR_UPSTREAM_BUDGET');
 await y.read('three',120,60000,async()=>({a:3}),undefined,'v2');
 await assert.rejects(x.read('four',120,60000,async()=>({a:4}),undefined,'v3'),e=>e.code==='UPSTREAM_BUDGET');
 let loads=0;assert.deepEqual(await y.read('one',120,60000,async()=>{loads++;return null},undefined,'v1'),{a:1});assert.equal(loads,0);
});
test('control store bounded fixture at full minute-window and active visitor cardinality',async()=>{
 const f=await fixture(),raw=JSON.parse(await control(['GET',f.meter.stateKey]));
 const [sec,micro]=await control(['TIME']),now=Number(sec)*1000+Math.floor(Number(micro)/1000),base=Math.floor(now/60000)*60000;
 raw.last=now;for(let i=0;i<43200;i++)raw.buckets[String(base-i*60000)]=1000000;
 const payload=JSON.stringify(raw),child=spawn('redis-cli',['-s',join(dir,'control.sock'),'--json','-x','SET',f.meter.stateKey],{stdio:['pipe','pipe','pipe']});
 const result=new Promise((resolve,reject)=>{let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(out)):reject(Error(err)));});
 child.stdin.end(payload);assert.equal(await result,'OK');
 const start=performance.now();await f.meter.debit(10000);const debitMs=performance.now()-start;
 const b=f.budget();for(let i=0;i<240;i++)await b.admit('sample-'+i);
 const [meterMemory,keys]=await Promise.all([control(['MEMORY','USAGE',f.meter.stateKey]),control(['KEYS','research:*:controls:visitor-admit:sample-*'])]);
 // Visitor identifiers in this isolated direct-budget fixture are synthetic.
 assert.equal(keys.length,240);
 const memory=await control(['EVAL',"local n=0; for _,k in ipairs(KEYS) do n=n+(redis.call('MEMORY','USAGE',k) or 0) end; return n",keys.length,...keys]);
 console.log('CONTROL_STORE_EVIDENCE='+JSON.stringify({minuteBuckets:43200,seedBytes:Buffer.byteLength(payload),meterMemoryBytes:meterMemory,visitorKeys:keys.length,visitorKeyMemoryBytes:memory,debitMs}));
 assert.ok(meterMemory>=Buffer.byteLength(payload));assert.ok(memory>0);assert.ok(debitMs<1000);
});
