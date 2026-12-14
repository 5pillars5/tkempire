'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {spawn,execFile}=require('node:child_process'),{promisify}=require('node:util');
const {mkdtempSync,rmSync,existsSync,mkdirSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {randomBytes}=require('node:crypto');
const {createCapacity}=require('./atomic-capacity.cjs');
const {createIncrementalMeter,meterKeys,seedState,bucketValue,signature,WINDOW,BUCKET}=require('./incremental-meter.cjs');
const {createBoundedProvider,createSizeAwareBudget,providerSeed}=require('./size-aware-integration.cjs');
const exec=promisify(execFile),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const dir=mkdtempSync(join(tmpdir(),'wallet-size-aware-'));
let seq=0;const servers={};
async function stop(name,signal='SIGTERM'){const c=servers[name]?.child;if(c&&c.exitCode===null&&c.signalCode===null){const done=new Promise(r=>c.once('close',r));c.kill(signal);await done}}
async function start(name){
 const d=join(dir,name);if(!existsSync(d))mkdirSync(d);const socket=join(d,'r.sock');
 const child=spawn('redis-server',['--port','0','--unixsocket',socket,'--unixsocketperm','700','--dir',d,'--save','','--appendonly','yes','--appendfsync','always','--auto-aof-rewrite-percentage','0','--maxmemory-policy','noeviction'],{stdio:'ignore'});
 servers[name]={child,socket};let err;child.on('error',e=>err=e);
 for(let i=0;i<150;i++){if(err)throw err;if(existsSync(socket))try{if(await redis(name,['PING'])==='PONG')return}catch{}await sleep(40)}
 throw Error('private Redis not ready');
}
async function redis(name,args){
 // Redis protocol via redis-cli --pipe is not needed for ordinary commands.
 // -x puts the large publication payload in the final argument only; EVAL payload
 // is in the middle, so use a local RESP client for large requests.
 const {createConnection}=require('node:net');
 const parts=[Buffer.from('*'+args.length+'\r\n')];
 for(const a of args){const b=Buffer.from(String(a));parts.push(Buffer.from('$'+b.length+'\r\n'),b,Buffer.from('\r\n'))}
 return new Promise((resolve,reject)=>{
  const socket=createConnection(servers[name].socket);let buf=Buffer.alloc(0),done=false;
  const finish=(e,v)=>{if(done)return;done=true;socket.destroy();e?reject(e):resolve(v)};
  function parse(at){
   const end=buf.indexOf('\r\n',at);if(end<0)return null;
   const tag=String.fromCharCode(buf[at]),line=buf.toString('utf8',at+1,end);let p=end+2;
   if(tag==='+')return [line,p];
   if(tag==='-')throw Error(line);
   if(tag===':')return [Number(line),p];
   if(tag==='$'){const n=Number(line);if(n===-1)return [null,p];if(buf.length<p+n+2)return null;return [buf.toString('utf8',p,p+n),p+n+2]}
   if(tag==='*'){const n=Number(line);if(n===-1)return [null,p];const a=[];for(let i=0;i<n;i++){const r=parse(p);if(!r)return null;a.push(r[0]);p=r[1]}return [a,p]}
   throw Error('unsupported RESP');
  }
  socket.setTimeout(15000,()=>finish(Error('timeout')));socket.on('error',finish);socket.on('connect',()=>socket.write(Buffer.concat(parts)));
  socket.on('data',b=>{buf=Buffer.concat([buf,b]);if(buf.length>20000000)return finish(Error('fixture response bound'));try{const r=parse(0);if(r)finish(null,r[0])}catch(e){finish(e)}});
  socket.on('end',()=>finish(Error('response lost')));
 });
}
const control=a=>redis('control',a),provider=a=>redis('provider',a);
before(async()=>{await start('control');await start('provider')});
after(async()=>{await Promise.all([stop('control'),stop('provider')]);rmSync(dir,{recursive:true,force:true})});
async function fixture({limit=60000000000,limits={},entries=[],behavior}={}){
 const namespace='research-wallet-capacity-sized-'+(++seq),epoch=randomBytes(16).toString('hex'),k=meterKeys(namespace);
 const [sec,micro]=await control(['TIME']),now=Number(sec)*1000+Math.floor(Number(micro)/1000);
 const seed=entries.map(([offset,n])=>[Math.floor(now/BUCKET)*BUCKET-offset*BUCKET,n]);
 assert.equal(await control(['SET',k.stateKey,seedState(epoch,limit,{last:now,entries:seed}),'NX']),'OK');
 await control(['HSET',k.valuesKey,'__epoch',epoch]);await control(['ZADD',k.indexKey,-1,'__epoch']);
 for(let i=0;i<seed.length;i+=500){
  const chunk=seed.slice(i,i+500);
  await control(['HSET',k.valuesKey,...chunk.flatMap(([at,n])=>[String(at),bucketValue(epoch,at,n)])]);
  await control(['ZADD',k.indexKey,...chunk.flatMap(([at])=>[at,String(at)])]);
 }
 const raw=createCapacity(provider,{namespace,limits});assert.equal(await provider(['SET',raw.stateKey,providerSeed(epoch,raw.policy),'NX']),'OK');
 const calls=[],measurements=[];
 const sendOnce=async(body,max)=>{
  const a=JSON.parse(body);calls.push({op:a[5],bound:a[5]==='read'?a[14]:null,requestBytes:Buffer.byteLength(body),max});
  const run=async()=>JSON.stringify({result:await provider(a)});
  const reply=behavior?await behavior(a,run):await run();
  assert.ok(Buffer.byteLength(reply)<=max,'provider fixture exceeded reserved response');
  return reply;
 };
 const meter=()=>createIncrementalMeter(control,namespace,limit,epoch);
 const client=(extra={})=>createCapacity(createBoundedProvider({meter:meter(),sendOnce,epoch,maxPayload:raw.policy.maxPayload,permitMs:raw.policy.lease,onMeasurement:x=>measurements.push(x),...extra}),{namespace,limits});
 const budget=()=>createSizeAwareBudget({controlRedis:control,sendOnce,namespace,epoch,limit,capacityLimits:limits,onMeasurement:x=>measurements.push(x)});
 const state=async()=>JSON.parse(await control(['GET',k.stateKey]));
 return {namespace,epoch,k,raw,calls,measurements,meter,client,budget,state};
}
async function put(c,key,payload,ttl=60000){const owner=await c.reserve(key,Buffer.byteLength(payload));await c.publish(key,owner,payload,ttl);return owner}
test('bounded small read, miss, one escalation and actual wire accounting',async()=>{
 const f=await fixture(),c=f.client();assert.equal(await c.read('none'),null);
 await put(c,'small','x'.repeat(1300));await put(c,'large','x'.repeat(443537));
 let n=f.calls.length;assert.equal((await c.read('small')).length,1300);assert.equal(f.calls.length-n,1);
 n=f.calls.length;assert.equal((await c.read('large')).length,443537);assert.deepEqual(f.calls.slice(n).map(x=>x.bound),[16384,524288]);
 assert.ok(f.measurements.every(x=>x.requestBytes+x.responseBytes<=x.reserved));
 assert.equal((await f.state()).total,f.measurements.reduce((a,x)=>a+x.reserved,0));
});
test('concurrent payload growth between size probe and escalation returns no oversized data',async()=>{
 let replace,once=true;
 const f=await fixture({behavior:async(a,run)=>{const out=await run();if(a[5]==='read'&&JSON.parse(out).result[0]==='SIZE'&&once){once=false;await replace()}return out}});
 const c=f.client(),other=f.client();await put(c,'race','x'.repeat(20000));
 replace=()=>put(other,'race','y'.repeat(100000));
 await assert.rejects(c.read('race'),e=>e.code==='REDIS_UNAVAILABLE');
 assert.deepEqual(f.calls.filter(x=>x.op==='read').map(x=>x.bound),[16384,65536]);
 assert.equal((await other.read('race')).length,100000);
});
test('concurrent size shrink remains valid and corrupt provider payload fails closed',async()=>{
 let replace,once=true;
 const f=await fixture({behavior:async(a,run)=>{const out=await run();if(a[5]==='read'&&JSON.parse(out).result[0]==='SIZE'&&once){once=false;await replace()}return out}});
 const c=f.client();await put(c,'race','x'.repeat(30000));replace=()=>put(f.client(),'race','small');
 assert.equal(await c.read('race'),'small');
 await provider(['SET',f.raw.cacheKey('race'),'wrong','PX',60000]);await assert.rejects(c.read('race'),e=>e.code==='CACHE_INTEGRITY');
});
test('exhausted allowance rejects escalation before any large provider transmission',async()=>{
 const f=await fixture({limit:400000});const c=f.client();await put(c,'big','x'.repeat(70000));
 const before=f.calls.length;await assert.rejects(c.read('big'));assert.equal(f.calls.length-before,1);assert.equal(f.calls.at(-1).bound,16384);
});
test('actual cross-store clean and abrupt restart preserves permit consumption and transfer charges',async()=>{
 const f=await fixture(),c=f.client();const owner=await put(c,'saved','ok');const before=await f.state();
 const pending=await c.reserve('pending',10);
 const expected=await f.state();await stop('control','SIGKILL');await start('control');await stop('provider');await start('provider');
 assert.deepEqual(await f.state(),expected);assert.ok(expected.total>before.total);
 const n=f.calls.length;await assert.rejects(f.client().publish('saved',owner,'ok',60000));assert.equal(f.calls.length,n);
 assert.equal(await f.client().read('saved'),'ok');await f.client().publish('pending',pending,'yes',60000);assert.equal(await c.read('pending'),'yes');
});
test('missing control state denies before send; wrong provider epoch denies even with valid meter',async()=>{
 const f=await fixture(),c=f.client();await put(c,'a','x');
 const raw=JSON.parse(await provider(['GET',f.raw.stateKey]));raw.epoch=randomBytes(16).toString('hex');
 await provider(['SET',f.raw.stateKey,JSON.stringify(raw)]);await assert.rejects(c.read('a'),e=>e.code==='EPOCH_MISMATCH');
 await control(['DEL',f.k.stateKey]);const n=f.calls.length;await assert.rejects(c.read('a'));assert.equal(f.calls.length,n);
});
test('incremental meter rejects corrupt total, missing index, and altered expiring bucket',async()=>{
 const f=await fixture({entries:[[43201,10000],[0,100]]});
 const raw=await control(['GET',f.k.stateKey]),s=JSON.parse(raw);s.total=0;await control(['SET',f.k.stateKey,JSON.stringify(s)]);
 await assert.rejects(f.meter().debit(1),/METER_INVALID/);await control(['SET',f.k.stateKey,raw]);
 const ids=(await control(['ZRANGE',f.k.indexKey,0,-1])).filter(x=>x!=='__epoch');assert.equal(ids.length,2);
 const old=await control(['HGET',f.k.valuesKey,ids[0]]);await control(['HSET',f.k.valuesKey,ids[0],'1:bad']);
 await assert.rejects(f.meter().debit(1),/METER_CORRUPT/);await control(['HSET',f.k.valuesKey,ids[0],old]);
 await control(['ZREM',f.k.indexKey,ids[0]]);await assert.rejects(f.meter().debit(1),/METER_CORRUPT/);
});
test('incremental pruning never credits a corrupt record or an unpruned expired bucket',async()=>{
 const f=await fixture({entries:Array.from({length:300},(_,i)=>[43201+i,10])});
 await f.meter().debit(100);const a=await f.state();assert.equal(a.total,540);assert.equal(a.count,45);
 await f.meter().debit(100);const b=await f.state();assert.equal(b.total,200);assert.equal(b.count,1);
});
test('concurrent incremental debits cannot exceed the limit',async()=>{
 const f=await fixture({limit:100000});const out=await Promise.allSettled(Array.from({length:20},()=>f.meter().debit(10000)));
 assert.equal(out.filter(x=>x.status==='fulfilled').length,10);assert.equal((await f.state()).total,100000);
});
test('dirty marker persists after actual injected Redis runtime fault and restart',async()=>{
 const f=await fixture(),m=createIncrementalMeter(async a=>{
  const b=[...a],needle='persist(true)';
  assert.ok(b[1].includes(needle));b[1]=b[1].replace(needle,needle+"\n redis.call('HSET',KEYS[1],'fault','x')");
  return control(b);
 },f.namespace,60000000000,f.epoch);
 await assert.rejects(m.debit(100),/METER_UNAVAILABLE/);assert.equal((await f.state()).dirty,true);
 await stop('control');await start('control');await assert.rejects(f.meter().debit(1),/METER_INVALID/);
});
test('size-aware candidate preserves original admission and fail-closed integration',async()=>{
 const f=await fixture(),b=f.budget();for(let i=0;i<24;i++)await b.admit('visitor');
 await assert.rejects(b.admit('visitor'),e=>e.code==='VISITOR_REQUEST_LIMIT');
 let n=0;assert.deepEqual(await b.read('a',1,60000,async()=>{n++;return {ok:true}},undefined,'visitor'),{ok:true});
 assert.deepEqual(await f.budget().read('a',1,60000,async()=>{n++;return null},undefined,'visitor'),{ok:true});assert.equal(n,1);
 await control(['DEL',f.k.valuesKey]);await assert.rejects(b.read('a',1,60000,async()=>{n++;return null},undefined,'visitor'),e=>e.code==='BUDGET_UNAVAILABLE');assert.equal(n,1);
});
test('full-window meter and evidence-size workload benchmark',async()=>{
 const f=await fixture({entries:Array.from({length:43200},(_,i)=>[i,1000000])}),c=f.client();
 const times=[];for(let i=0;i<20;i++){const t=performance.now();await f.meter().debit(100);times.push(performance.now()-t)}
 const concurrent=await Promise.all(Array.from({length:16},async()=>{const t=performance.now();await f.meter().debit(100);return performance.now()-t}));
 const p95=a=>[...a].sort((x,y)=>x-y)[Math.ceil(a.length*.95)-1];
 const memory=await Promise.all([f.k.stateKey,f.k.indexKey,f.k.valuesKey].map(k=>control(['MEMORY','USAGE',k,'SAMPLES',0])));
 const s=await f.state();assert.ok(s.count>=43198&&s.count<=43200);assert.ok(s.total>=43198003600&&s.total<=43200003600);
 const rows=[];for(const size of [258,1297,442657,443537]){
  await put(c,'bench-'+size,'x'.repeat(size));const start=f.measurements.length,t=performance.now();
  for(let i=0;i<5;i++)assert.equal((await c.read('bench-'+size)).length,size);
  const a=f.measurements.slice(start),reserved=a.reduce((x,y)=>x+y.reserved,0),wire=a.reduce((x,y)=>x+y.requestBytes+y.responseBytes,0);
  // Same command size and fixed allowance; compare to a single full-size response reservation per read.
  const worst=5*(a[0].requestBytes+6*2100000+8192+8192);
  rows.push({size,reads:5,providerCalls:a.length,reservedBytes:reserved,wireBytes:wire,baselineBytes:worst,reduction:1-reserved/worst,elapsedMs:performance.now()-t});
  assert.ok(reserved<worst);
 }
 const evidence={seededBuckets:43200,metadataBytes:memory[0],indexBytes:memory[1],valuesBytes:memory[2],totalBytes:memory.reduce((a,b)=>a+b,0),sequentialP95Ms:p95(times),concurrentP95Ms:p95(concurrent),workload:rows,fixture:'synthetic byte sizes from verified live evidence; local RESP, AOF always; no provider traffic'};
 console.log('SIZE_AWARE_EVIDENCE='+JSON.stringify(evidence));
 assert.ok(evidence.sequentialP95Ms<=500);assert.ok(evidence.concurrentP95Ms<=2500);
});
