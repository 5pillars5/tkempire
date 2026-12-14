'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto'),{gzipSync,gunzipSync}=require('node:zlib');
const {createRepositoryStore,verifiedJson,blob}=require('../ops/eai-setup-alerts-v1/repository-store.js');
const {createLedgerStorage,FILE}=require('../ops/coinbase-live-v1/ledger-storage.js');
const vault=require('../ops/coinbase-live-v1/vault.js'),trader=require('../ops/coinbase-live-v1/trader.js');
const {fixture}=require('./helpers/scanner-github-fixture.cjs');
const bytes=o=>Buffer.from(JSON.stringify(o,null,2)+'\n');
const p='data/eai-setups-v1/LATEST.json',secret='synthetic-test-secret-not-a-credential';
const initial=()=>({trades:{},day:{date:'2026-12-13',count:0}});
function harness(files=new Map()){const f=fixture(files),waits=[],s=createRepositoryStore({fetchImpl:f.api,wait:async n=>waits.push(n)});return {...f,s,waits}}
test('verified receipt uses actual readback, does not make an additional stale branch read',async()=>{
 const old=bytes({v:1}),f=harness(new Map([[p,old]])),repo=f.s.session('t');await repo.read(p);
 let reads=0;f.onBranchRead(({puts,value,read,p})=>puts.length&&++reads>1?read(p,old):value);
 const receipt=await repo.store(p,{v:2},'update');
 assert.deepEqual(verifiedJson(receipt),{v:2});assert.equal(reads,1);assert.equal(f.puts.length,1);
 assert.equal(f.calls.filter(x=>x.method==='GET'&&x.ref==='main').length,3);
});
test('known prior version on next save is retried before conditional write; third content is rejected',async()=>{
 const old=bytes({v:1}),f=harness(new Map([[p,old]])),repo=f.s.session('t');await repo.read(p);
 await repo.store(p,{v:2},'first');let reads=0;
 f.onBranchRead(({value,read,p,puts})=>puts.length===1&&++reads===1?read(p,old):value);
 assert.deepEqual(verifiedJson(await repo.store(p,{v:3},'second')),{v:3});assert.equal(f.puts.length,2);
 f.onBranchRead(({value})=>value);f.files.set(p,bytes({v:99}));
 await assert.rejects(repo.store(p,{v:4},'stale'),/WRITE_BASE_CHANGED_RECOMPUTE_REQUIRED/);assert.equal(f.puts.length,2);
});
test('unchanged receipt comes from verified current bytes, not caller object',async()=>{
 const f=harness(new Map([[p,bytes({v:1})]])),repo=f.s.session('t');const x=await repo.read(p);
 const receipt=await repo.store(p,x,'no-op');x.v=99;assert.equal(receipt.unchanged,true);
 assert.deepEqual(verifiedJson(receipt),{v:1});assert.equal(f.puts.length,0);
});
test('encrypted ledger uses verified receipt; sequential saves tolerate only known prior ciphertext',async()=>{
 const old=bytes(vault.seal(initial(),secret)),f=harness(new Map([[FILE,old]]));
 const l=createLedgerStorage({repo:f.s.session('t'),secret}),state=await l.load();state.day.count=1;
 let reads=0;f.onBranchRead(({puts,value,read,p})=>puts.length===1&&++reads===2?read(p,old):value);
 await l.save(state);state.day.count=2;await l.save(state);
 assert.equal(f.puts.length,2);assert.equal(vault.open(JSON.parse(f.files.get(FILE)),secret).day.count,2);
 assert.equal(JSON.stringify(JSON.parse(f.files.get(FILE))).includes('2026-12-13'),false);
});
test('ledger rejects stale base and latches failure, no second write',async()=>{
 const f=harness(new Map([[FILE,bytes(vault.seal(initial(),secret))]])),l=createLedgerStorage({repo:f.s.session('t'),secret});
 const state=await l.load(),other=initial();other.day.count=9;f.files.set(FILE,bytes(vault.seal(other,secret)));
 await assert.rejects(l.save(state),/WRITE_BASE_CHANGED_RECOMPUTE_REQUIRED/);
 await assert.rejects(l.save(state),/LEDGER_STORAGE_LATCHED/);assert.equal(f.puts.length,0);
 assert.equal(vault.open(JSON.parse(f.files.get(FILE)),secret).day.count,9);
});
test('ledger lost commit response latches without retry and preserves actually written ciphertext',async()=>{
 const f=harness(new Map([[FILE,bytes(vault.seal(initial(),secret))]])),l=createLedgerStorage({repo:f.s.session('t'),secret});
 const state=await l.load();state.day.count=1;f.afterPut(()=>{throw Error('lost response')});
 await assert.rejects(l.save(state),/WRITE_RESULT_UNKNOWN_NO_RETRY/);
 await assert.rejects(l.save(state),/LEDGER_STORAGE_LATCHED/);assert.equal(f.puts.length,1);
 assert.equal(vault.open(JSON.parse(f.files.get(FILE)),secret).day.count,1);
});
test('ledger wrong encryption key fails closed without writes or exchange invocation',async()=>{
 const f=harness(new Map([[FILE,bytes(vault.seal(initial(),secret))]])),l=createLedgerStorage({repo:f.s.session('t'),secret:'wrong'});
 await assert.rejects(l.load(),/LEDGER_KEY_MISMATCH/);await assert.rejects(l.save(initial()),/LEDGER_STORAGE_LATCHED/);assert.equal(f.puts.length,0);
});
test('synthetic trader cannot send entry order after failed intent persistence',async()=>{
 const f=harness(new Map([[FILE,bytes(vault.seal(initial(),secret))]])),l=createLedgerStorage({repo:f.s.session('t'),secret});
 const now=Date.parse('2026-12-13T22:00:00Z'),calls=[];
 f.onPut(({response})=>response(409,{}));
 const board=[{pair:'SOL',tf:'1h',last_close:62,setup:{side:'BUY',grade:'plus',kind:'support bounce',level:61,touches:3,entry:62,stop:60,targets:[64,66,68],confirmed_at:new Date(now-5*60000).toISOString(),status:'open',tp_hits:0}}];
 const api=async(method,path)=>{calls.push({method,path});assert.equal(method,'GET');return {status:'online',price:'62.10',base_increment:'0.0001',quote_increment:'0.01',quote_min_size:'1'}};
 await assert.rejects(trader.run({env:{LIVE_TRADING_ENABLED:'true'},board,now,io:{api,load:l.load,save:l.save,wait:async()=>{},log:()=>{}}}),/WRITE_CONFLICT_RECOMPUTE_REQUIRED/);
 assert.equal(calls.filter(c=>c.method==='POST').length,0);assert.equal(f.puts.length,1);
});
const RP='data/eai-setups-v1/scorecard/LATEST.json',GZ='data/eai-setups-v1/scorecard/backtest-trades.json.gz';
const version=(at,n)=>({source:'EAI_SETUP_SCORECARD',generated_at:at,backtest:{overall:{trades:n}}});
const gz=rows=>gzipSync(Buffer.from(JSON.stringify(rows)),{mtime:0});
const h=x=>createHash('sha1').update(x).digest('hex');
function pairHarness(){
 let head=h('old'),seq=0,mutations=0,headRead=null,after=null,commitRead=null;
 const oldReport=version('2026-12-12T00:00:00Z',1),oldGz=gz([{id:'old'}]);
 const commits=new Map([[head,new Map([[RP,bytes(oldReport)],[GZ,oldGz]])]]),old=head,waits=[],requests=[];
 const response=(status,x)=>({ok:status>=200&&status<300,status,json:async()=>x});
 const api=async(url,o)=>{
  const u=new URL(url);requests.push({method:o.method,path:u.pathname,ref:u.searchParams.get('ref')});
  if(u.pathname.endsWith('/branches/main'))return response(200,{commit:{sha:headRead?headRead(head,mutations,old):head}});
  if(u.pathname==='/graphql'){
   mutations++;const d=JSON.parse(o.body),input=d.variables.input;
   assert.equal(input.branch.repositoryNameWithOwner,'5pillars5/tkempire');assert.equal(input.branch.branchName,'main');
   if(input.expectedHeadOid!==head)return response(200,{errors:[{message:'stale head'}]});
   assert.deepEqual(input.fileChanges.additions.map(x=>x.path),[RP,GZ]);
   const next=new Map(commits.get(head));for(const x of input.fileChanges.additions)next.set(x.path,Buffer.from(x.contents,'base64'));
   head=h('next '+(++seq));commits.set(head,next);const ack={data:{createCommitOnBranch:{commit:{oid:head}}}};
   return after?after({head,old,commits,ack,response,setHead:v=>head=v}):response(200,ack);
  }
  const path=u.pathname.split('/contents/')[1],ref=u.searchParams.get('ref');
  assert.ok(path===RP||path===GZ);assert.notEqual(ref,'main');let b=commits.get(ref)?.get(path);
  if(commitRead)b=commitRead({path,ref,b,head,old});
  return b?response(200,{path,sha:blob(b),encoding:'base64',content:b.toString('base64')}):response(404,{});
 };
 return {s:createRepositoryStore({fetchImpl:api,wait:async n=>waits.push(n)}),commits,requests,waits,old,get head(){return head},get mutations(){return mutations},onHead:f=>headRead=f,after:f=>after=f,onContent:f=>commitRead=f,advance:()=>{const n=h('other '+(++seq));commits.set(n,new Map(commits.get(head)));head=n}};
}
const report=version('2026-12-13T00:00:00Z',2),trades=gz([{id:'a'},{id:'b'}]);
test('scorecard report and gzip are atomically published, exact commit and one branch snapshot verified',async()=>{
 const f=pairHarness(),r=await f.s.publishScorecard('t',report,trades);
 assert.equal(f.mutations,1);assert.equal(r.commit,f.head);assert.deepEqual(JSON.parse(r.verified[0]),report);assert.deepEqual(JSON.parse(gunzipSync(r.verified[1])),[{id:'a'},{id:'b'}]);
 assert.deepEqual(f.requests.filter(x=>x.path.includes('/contents/')).map(x=>x.ref),[f.old,f.old,r.commit,r.commit,r.head,r.head]);
 const repeat=await f.s.publishScorecard('t',report,trades);assert.equal(repeat.unchanged,true);assert.equal(f.mutations,1);
});
test('scorecard old branch head after atomic ack only retries reads, not mutation',async()=>{
 const f=pairHarness();let reads=0;f.onHead((head,m,old)=>m&&++reads<3?old:head);
 assert.ok((await f.s.publishScorecard('t',report,trades)).commit);assert.equal(f.mutations,1);assert.equal(f.waits.length,2);
});
test('scorecard stale head CAS or mixed later snapshot is rejected without retry',async()=>{
 const f=pairHarness();let n=0;f.onContent(({path,b})=>{if(++n===2)f.advance();return b});
 await assert.rejects(f.s.publishScorecard('t',report,trades),/SCORECARD_PAIR_REJECTED_RECOMPUTE/);assert.equal(f.mutations,1);
 const g=pairHarness();g.after(({head,old,commits,ack,response,setHead})=>{
  const x=h('mixed'),data=new Map(commits.get(head));data.set(GZ,commits.get(old).get(GZ));commits.set(x,data);setHead(x);return response(200,ack)
 });
 await assert.rejects(g.s.publishScorecard('t',report,trades),/SCORECARD_PAIR_CONFLICT/);assert.equal(g.mutations,1);
});
test('scorecard ambiguous mutation never retries, actual repository pair remains atomic',async()=>{
 const f=pairHarness();f.after(()=>{throw Error('response lost')});
 await assert.rejects(f.s.publishScorecard('t',report,trades),/SCORECARD_PAIR_RESULT_UNKNOWN_NO_RETRY/);
 assert.equal(f.mutations,1);assert.deepEqual(JSON.parse(f.commits.get(f.head).get(RP)),report);assert.ok(f.commits.get(f.head).get(GZ).equals(trades));
});
test('scorecard rejects malformed gzip, count mismatch, stale generation and same-generation conflict before mutation',async()=>{
 const f=pairHarness();
 await assert.rejects(f.s.publishScorecard('t',report,Buffer.from('not gzip')),/SCORECARD_TRADES_INVALID/);
 await assert.rejects(f.s.publishScorecard('t',report,gz([])),/SCORECARD_PAIR_SCHEMA/);
 await assert.rejects(f.s.publishScorecard('t',version('2026-12-11T00:00:00Z',2),trades),/SCORECARD_STALE_GENERATION/);
 await assert.rejects(f.s.publishScorecard('t',version('2026-12-12T00:00:00Z',2),trades),/SCORECARD_GENERATION_CONFLICT/);
 assert.equal(f.mutations,0);
});
