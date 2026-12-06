'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {makeDashboard} = require('../lib/public-dashboard.cjs');
const source = () => ({schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_MID',market:'hyperliquid_mainnet_perpetuals',quote_type:'indicative_mid_usd',retrieved_at:new Date(0).toISOString(),prices:{SOL:99}});
const response = (body, code=200) => ({ok:code===200,status:code,headers:{get:()=>new Date(0).toUTCString()},json:async()=>body});
const modulePromise = Promise.resolve(require('../assets/js/empire-data-hub-v1.js'));
async function call(handler, query, method='GET') {
  const result={headers:{}};
  await handler({method,query},{setHeader(k,v){result.headers[k]=v;},status(code){result.code=code;return this;},json(body){result.body=body;return this;}});
  return result;
}
test('dashboard only composes allowlisted existing public handlers',async()=>{
  const seen=[];
  const handlers=Object.fromEntries(['health','aggregate','signals','history'].map(k=>[k,async(req,res)=>{seen.push([k,req.method,req.query]);return res.status(200).json({schema_version:1,source:k,served_at:'original'});} ]));
  const r=await call(makeDashboard(handlers),{view:'home'});
  assert.equal(r.code,200);assert.equal(r.headers['Cache-Control'],'no-store, max-age=0');
  assert.equal(seen.length,4);assert.deepEqual(seen.find(x=>x[0]==='history')[2],{page:'1'});
  assert.equal(r.body.parts.health.body.served_at,'original');
});
test('method, unknown view, prototype and arbitrary queries denied',async()=>{
  const f=makeDashboard({});
  for(const query of [{view:'__proto__'},{view:'constructor'},{view:['live']},{view:'live',page:'2'},{}])assert.equal((await call(f,query)).code,400);
  assert.equal((await call(f,{view:'live'},'POST')).code,405);
});
test('component failure remains independent and errors cannot leak raw fields',async()=>{
  const f=makeDashboard({health:async(_,res)=>res.status(503).json({schema_version:1,status:'publication_disabled',raw:'private'}),aggregate:async(_,res)=>res.status(200).json({schema_version:1,status:'paper_validation',updated_at:'original'})});
  const r=await call(f,{view:'live'});assert.equal(r.body.parts.health.code,503);
  assert.deepEqual(r.body.parts.health.body,{schema_version:1,status:'publication_disabled'});
  assert.equal(r.body.parts.aggregate.body.updated_at,'original');
});
test('thrown or malformed part fails closed',async()=>{
  const r=await call(makeDashboard({health:()=>{throw Error('secret')},aggregate:async(_,res)=>res.status(200).json({private:'bad'})}),{view:'live'});
  assert.equal(r.body.parts.health.code,502);assert.equal(r.body.parts.aggregate.code,502);
  assert.doesNotMatch(JSON.stringify(r),/secret|private/);
});
test('price consumers coalesce concurrent and staggered requests without resetting original receipt',async()=>{
  const {createHub}=await modulePromise;let calls=0,now=0;
  const h=createHub(async(path,options)=>{calls++;assert.equal(path,'/api/genesis/prices');assert.equal(options.cache,'no-store');return response(source());},()=>now);
  const [a,b,c]=await Promise.all([h.prices(),h.prices(),h.prices()]);assert.equal(calls,1);
  const d=await a.json();d.prices.SOL=0;assert.equal((await b.json()).prices.SOL,99);assert.equal(c.receivedAt,0);
  now=14999;assert.equal((await h.prices()).receivedAt,0);assert.equal(calls,1);
  now=15000;await h.prices();assert.equal(calls,2);
});
test('bad price response not cached; network failures do not poison retry',async()=>{
  const {createHub}=await modulePromise;let calls=0;
  const h=createHub(async()=>{calls++;if(calls===1)throw Error('offline');if(calls===2)return response({status:'bad'},502);return response(source());},()=>0);
  await assert.rejects(h.prices());assert.equal((await h.prices()).ok,false);assert.equal((await h.prices()).ok,true);assert.equal(calls,3);
});
test('dashboard preserves independently disabled publication result',async()=>{
  const {createHub}=await modulePromise;
  const h=createHub(async(path)=>{assert.equal(path,'/api/genesis/dashboard?view=signals');return response({schema_version:1,status:'ok',view:'signals',parts:{signals:{code:503,body:{status:'publication_disabled'}}}});});
  assert.equal((await h.dashboard('signals')).signals.code,503);await assert.rejects(h.dashboard('private'));
});
test('visibility pauses, resume immediate, timers do not overlap',async()=>{
  const {visiblePoll}=await modulePromise;let listener,calls=0,resolve,ticks=new Map(),next=0;
  const doc={hidden:false,addEventListener(_,fn){listener=fn;},removeEventListener(){listener=null;}};
  const timers={setInterval(fn){ticks.set(++next,fn);return next;},clearInterval(id){ticks.delete(id);}};
  const stop=visiblePoll(()=>{calls++;return new Promise(r=>{resolve=r;});},5000,doc,timers);
  assert.equal(calls,1);[...ticks.values()][0]();assert.equal(calls,1);
  doc.hidden=true;listener();assert.equal(ticks.size,0);doc.hidden=false;listener();assert.equal(calls,1);
  resolve();await new Promise(r=>setImmediate(r));assert.equal(calls,2);stop();resolve();assert.equal(ticks.size,0);assert.equal(listener,null);
});
