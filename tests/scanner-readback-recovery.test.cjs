'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createRepositoryStore,blob,hash}=require('../ops/eai-setup-alerts-v1/repository-store.js');
const {fixture}=require('./helpers/scanner-github-fixture.cjs');
const p='data/eai-setups-v1/LATEST.json',archive='data/eai-setups-v1/history/2026-12-11.json',radar='data/radar-v1/history/2026-12-11.json',snap='data/radar-v1/snapshots/2026-12-11.json';
const bytes=o=>Buffer.from(JSON.stringify(o,null,2)+'\n');
function setup(path=p,initial={v:1}){const f=fixture(new Map(initial===null?[]:[[path,bytes(initial)]])),waits=[];return {...f,waits,s:createRepositoryStore({fetchImpl:f.api,wait:async n=>waits.push(n)})}}
test('returned commit is verified before branch, one write and exact SHA-256',async()=>{
 const f=setup(),r=await f.s.storeJson(p,{v:2},'t','update');
 assert.equal(f.puts.length,1);assert.equal(r.sha256,hash(bytes({v:2})));assert.equal(r.blob,blob(bytes({v:2})));
 assert.deepEqual(f.calls.map(x=>[x.method,x.ref]),[['GET','main'],['PUT',null],['GET',r.commit],['GET','main']]);
});
test('delayed commit and branch visibility retry reads only, preserve prior content',async()=>{
 const f=setup(),old=bytes({v:1});let c=0,b=0;
 f.onCommitRead(({value})=>++c<3?null:value);
 f.onBranchRead(({value,puts,read,p})=>puts.length&&++b<3?read(p,old):value);
 const r=await f.s.storeJson(p,{v:2},'t','update');
 assert.equal(f.puts.length,1);assert.equal(f.waits.length,4);assert.ok(r.commit);
});
test('new path can be temporarily absent on branch, not silently accepted',async()=>{
 const f=setup(p,null);let b=0;
 f.onBranchRead(({value,puts})=>puts.length&&++b<3?null:value);
 assert.ok((await f.s.storeJson(p,{v:2},'t','create')).commit);
 assert.equal(f.puts.length,1);assert.equal(f.waits.length,2);
});
test('branch third content is a genuine conflict; no rewrite or retry',async()=>{
 const f=setup();f.afterPut(({ack,files,response})=>{files.set(p,bytes({v:3}));return response(200,ack)});
 await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_READBACK_CONFLICT/);
 assert.equal(f.puts.length,1);assert.deepEqual(JSON.parse(f.files.get(p)),{v:3});assert.equal(f.waits.length,0);
});
test('immutable commit content mismatch is rejected even if branch has intended bytes',async()=>{
 const f=setup();f.onCommitRead(({read,p})=>read(p,bytes({v:3})));
 await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_COMMIT_CONTENT_MISMATCH/);
 assert.equal(f.puts.length,1);assert.equal(f.calls.filter(x=>x.method==='GET'&&x.ref==='main').length,1);
});
test('returned commit, blob and path binding required',async()=>{
 for(const bad of ['commit','blob','path']){
  const f=setup();f.afterPut(({ack,response})=>{if(bad==='commit')ack.commit.sha='bad';if(bad==='blob')ack.content.sha='a'.repeat(40);if(bad==='path')ack.content.path=archive;return response(200,ack)});
  await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_ACK_BINDING_INVALID/);assert.equal(f.puts.length,1);
 }
});
test('bounded readback timeout never repeats acknowledged write',async()=>{
 const f=setup();f.onBranchRead(({puts,value,read,p})=>puts.length?read(p,bytes({v:1})):value);
 await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_READBACK_NOT_VISIBLE/);
 assert.equal(f.puts.length,1);assert.deepEqual(f.waits,[200,500,1000,2000,4000]);
});
test('PUT 409 and 422 require recomputation, never stale rebase',async()=>{
 for(const status of [409,422]){
  const f=setup();f.onPut(({files,response})=>{files.set(p,bytes({v:3}));return response(status,{})});
  await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_CONFLICT_RECOMPUTE_REQUIRED/);
  assert.equal(f.puts.length,1);assert.deepEqual(JSON.parse(f.files.get(p)),{v:3});
 }
});
test('lost PUT response after commit fails closed without duplicate write',async()=>{
 const f=setup();f.afterPut(()=>{throw Error('lost response')});
 await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/WRITE_RESULT_UNKNOWN_NO_RETRY/);
 assert.equal(f.puts.length,1);assert.deepEqual(JSON.parse(f.files.get(p)),{v:2});
});
test('session rejects stale archive base before mutation, permits fresh recomputation',async()=>{
 const initial={schema_version:1,source:'EAI_SETUP_HISTORY',day:'2026-12-11',events:[{id:'a',observed_at:'original'}]};
 const f=setup(archive,initial),s=f.s.session('t'),x=await s.read(archive);
 x.events.push({id:'b',observed_at:'new'});
 f.files.set(archive,bytes({...initial,events:[...initial.events,{id:'c',observed_at:'other'}]}));
 await assert.rejects(s.store(archive,x,'stale'),/WRITE_BASE_CHANGED_RECOMPUTE_REQUIRED/);assert.equal(f.puts.length,0);
 const fresh=await s.read(archive);fresh.events.push(x.events[1]);await s.store(archive,fresh,'merged');
 assert.deepEqual(JSON.parse(f.files.get(archive)).events.map(v=>v.id),['a','c','b']);
 assert.equal(JSON.parse(f.files.get(archive)).events[0].observed_at,'original');
});
test('archive rejects row deletion or historical rewrite even on fresh preimage',async()=>{
 const initial={schema_version:1,source:'EAI_SETUP_HISTORY',day:'2026-12-11',events:[{id:'a',observed_at:'original'}]};
 const f=setup(archive,initial);
 for(const events of [[],[{id:'a',observed_at:'changed'}]])await assert.rejects(f.s.storeJson(archive,{...initial,events},'t','bad'),/ARCHIVE_PRESERVATION_DENIED/);
 assert.equal(f.puts.length,0);assert.deepEqual(JSON.parse(f.files.get(archive)),initial);
});
test('Radar permits first outcome and appended sent IDs, never changes settled outcomes or observations',async()=>{
 const a={schema_version:1,source:'TK_EMPIRE_RADAR',day:'2026-12-11',alerts:[{tx:'a',seen_at:'old',after24h:null}],sent:['old']};
 const f=setup(radar,a),s=f.s.session('t'),x=await s.read(radar);
 x.alerts[0].after24h={status:'unavailable'};x.sent.push('a');await s.store(radar,x,'settle');
 const y=await s.read(radar);y.alerts[0].seen_at='changed';await assert.rejects(s.store(radar,y,'bad'),/ARCHIVE_PRESERVATION_DENIED/);
 const z=await s.read(radar);z.alerts[0].after24h={status:'verified'};await assert.rejects(s.store(radar,z,'bad'),/ARCHIVE_PRESERVATION_DENIED/);
 const q=await s.read(radar);q.sent=[];await assert.rejects(s.store(radar,q,'bad'),/ARCHIVE_PRESERVATION_DENIED/);
 assert.equal(f.puts.length,1);
});
test('Radar snapshots append only and session no-op never writes',async()=>{
 const a={schema_version:1,source:'TK_EMPIRE_RADAR',day:'2026-12-11',snapshots:[{at:'old',markets:[]}]};
 const f=setup(snap,a),s=f.s.session('t'),x=await s.read(snap);
 assert.equal((await s.store(snap,x,'no change')).unchanged,true);assert.equal(f.puts.length,0);
 x.snapshots.push({at:'new',markets:[]});await s.store(snap,x,'append');
 x.snapshots.shift();await assert.rejects(s.store(snap,x,'delete'),/ARCHIVE_PRESERVATION_DENIED/);assert.equal(f.puts.length,1);
});
test('unobserved session write denied and binary scorecard uses same commit binding',async()=>{
 const f=setup(),s=f.s.session('t');await assert.rejects(s.store(archive,{},'unobserved'),/WRITE_BASE_NOT_OBSERVED/);
 const raw=Buffer.from([0,255,17,128]),path='data/eai-setups-v1/scorecard/backtest-trades.json.gz';
 const r=await f.s.storeBytes(path,raw,'t','gzip');assert.ok(r.commit);assert.deepEqual(f.files.get(path),raw);assert.equal(f.puts.length,1);
});
test('incorrect content-addressed readback is rejected',async()=>{
 const f=setup();f.onCommitRead(({value})=>({...value,sha:'a'.repeat(40)}));
 await assert.rejects(f.s.storeJson(p,{v:2},'t','update'),/REPO_BLOB_INTEGRITY_FAIL/);assert.equal(f.puts.length,1);
});
