'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'..','sw.js'),'utf8');
const ORIGIN='https://www.tkempire.io';

function makeWorker({network,existingCaches=[]}){
  const stores=new Map(existingCaches.map(k=>[k,new Map()]));
  const store=name=>{if(!stores.has(name))stores.set(name,new Map());const m=stores.get(name);
    return {addAll:async()=>{},put:async(req,res)=>{m.set(typeof req==='string'?req:req.url,res)},match:async req=>m.get(typeof req==='string'?req:req.url)};};
  const caches={open:async n=>store(n),keys:async()=>[...stores.keys()],delete:async n=>stores.delete(n),
    match:async req=>{const u=typeof req==='string'?new URL(req,ORIGIN).href:req.url;for(const m of stores.values())if(m.has(u))return m.get(u);}};
  const handlers={},navigated=[],claimed=[];
  const windows=[{url:ORIGIN+'/results.html',navigate:async u=>{navigated.push(u)}}];
  const self={location:{origin:ORIGIN},addEventListener:(t,f)=>{handlers[t]=f},skipWaiting(){},
    clients:{claim:async()=>{claimed.push(true)},matchAll:async()=>windows},registration:{showNotification(){}}};
  const ctx={self,caches,fetch:network,URL,Response:class{constructor(b,o){this.body=b;Object.assign(this,o)}static error(){return {error:true}}},clients:self.clients,console};
  vm.runInNewContext(src,ctx);
  return {handlers,stores,navigated,claimed,
    async request(p,dest='script',mode='no-cors'){let out;handlers.fetch({request:{method:'GET',url:ORIGIN+p,destination:dest,mode},respondWith:x=>{out=x}});return out&&await out;},
    async activate(){let w;handlers.activate({waitUntil:x=>{w=x}});await w;}};
}
const res=(body)=>({status:200,type:'basic',body,clone(){return res(body)}});

test('service worker parses and uses a new cache version',()=>{
  assert.doesNotThrow(()=>new vm.Script(src));
  assert.match(src,/const CACHE = 'tkempire-v9'/);
});

test('a redeployed script reaches the visitor on the next request, not a stale cached copy',async()=>{
  let version='old';
  const sw=makeWorker({network:async()=>res(version)});
  assert.equal((await sw.request('/assets/js/site-tabs.js?v=11')).body,'old');
  version='new';
  assert.equal((await sw.request('/assets/js/site-tabs.js?v=11')).body,'new');
  assert.equal((await sw.request('/assets/css/site-tabs.css?v=8','style')).body,'new');
});

test('scripts fall back to the cached copy only when offline',async()=>{
  let online=true;
  const sw=makeWorker({network:async()=>{if(!online)throw new Error('offline');return res('v1');}});
  await sw.request('/assets/js/site-tabs.js?v=11');
  await new Promise(r=>setImmediate(r));
  online=false;
  assert.equal((await sw.request('/assets/js/site-tabs.js?v=11')).body,'v1');
});

test('upgrading deletes only old TK Empire caches and never reloads open tabs',async()=>{
  const sw=makeWorker({network:async()=>res('x'),existingCaches:['tkempire-v7','tkempire-v8','tkempire-v9','unrelated-cache']});
  await sw.activate();
  assert.equal(sw.stores.has('tkempire-v7'),false);
  assert.equal(sw.stores.has('tkempire-v8'),false);
  assert.equal(sw.stores.has('tkempire-v9'),true);
  assert.equal(sw.stores.has('unrelated-cache'),true);
  assert.deepEqual(sw.navigated,[]);
  assert.equal(sw.claimed.length,1);
  await sw.activate();
  assert.deepEqual(sw.navigated,[]);
});

test('a first-ever install does not reload anyone',async()=>{
  const sw=makeWorker({network:async()=>res('x')});
  await sw.activate();
  assert.deepEqual(sw.navigated,[]);
});

test('live data is never cached and third-party requests are left alone',async()=>{
  let calls=0;
  const sw=makeWorker({network:async()=>{calls++;return res('live'+calls);}});
  assert.equal((await sw.request('/api/eai-market','')).body,'live1');
  assert.equal((await sw.request('/api/eai-market','')).body,'live2');
  let responded=false;
  sw.handlers.fetch({request:{method:'GET',url:'https://fonts.googleapis.com/css2',destination:'style'},respondWith:()=>{responded=true}});
  assert.equal(responded,false);
});
