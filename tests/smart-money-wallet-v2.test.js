'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const C=require('../assets/js/smart-money-wallet-v2-core.js'),L=require('../lib/smart-money-wallet-v2.js'),api=require('../api/smart-money.js');
const T=Date.UTC(2026,11,13),A='0x'+'a'.repeat(40);
function fill(i,o={}){
 return C.fill({coin:'BTC',time:T-10000+i,tid:i,oid:i,side:'B',dir:'Open Long',px:'100',sz:'2',startPosition:'0',closedPnl:'0',fee:'0.2',feeToken:'USDC',...o});
}
const long=()=>[fill(1),fill(2,{side:'A',dir:'Close Long',px:'110',sz:'2',startPosition:'2',closedPnl:'20',fee:'0.22'})];
const meta=(r,extra={})=>({anchor_valid:true,anchor_raw_count:r.length,anchor_rows:r,leaderboard:{volume:200,pnl:20},...extra});
const analyze=(r,m=meta(r),extra={})=>C.analyze({rows:r,complete:true,...extra},m,T);
test('long and fees reconcile once',()=>{const a=analyze(long());assert.equal(a.eligible,true);assert.ok(Math.abs(a.totals.net-19.58)<1e-10);assert.equal(a.details[1].entry,100);assert.equal(a.details[1].exit,110);});
test('short, rebate and weighted adds',()=>{const r=[fill(1,{side:'A',dir:'Open Short',px:'120',sz:'1'}),fill(2,{side:'A',dir:'Open Short',px:'100',sz:'1',startPosition:'-1'}),fill(3,{side:'B',dir:'Close Short',px:'90',sz:'2',startPosition:'-2',closedPnl:'40',fee:'-0.1'})];const a=analyze(r);assert.equal(a.eligible,true);assert.equal(a.details[2].entry,110);assert.ok(Math.abs(a.totals.net-39.7)<1e-8);});
test('flip closes old side and opens new side',()=>{const r=[fill(1),fill(2,{side:'A',dir:'Long > Short',px:'110',sz:'3',startPosition:'2',closedPnl:'20'}),fill(3,{side:'B',dir:'Close Short',px:'100',sz:'1',startPosition:'-1',closedPnl:'10'})];const a=analyze(r);assert.equal(a.eligible,true);assert.equal(a.details[1].direction,'LONG');assert.equal(a.details[1].open_direction,'SHORT');assert.equal(a.groups.length,2);});
test('unknown entry, incorrect gross PnL, foreign fee currency fail closed',()=>{const r=long();assert.equal(analyze([r[1]]).eligible,false);assert.equal(analyze([r[0],{...r[1],pnl:19.78}]).eligible,false);assert.equal(analyze([r[0],{...r[1],feeToken:'HYPE'}]).eligible,false);});
test('zero volume and positive leaderboard excluded despite reconciled fills',()=>{const r=long(),a=analyze(r,meta(r,{leaderboard:{volume:0,pnl:4231371}}));assert.equal(a.eligible,false);assert.equal(a.totals.net,null);assert.equal(a.reason,'ZERO_VOLUME_POSITIVE_LEADERBOARD');});
test('anchor mismatch and incomplete scan never rank',()=>{const r=long();assert.equal(analyze(r,meta([{...r[1],px:111}])).eligible,false);assert.equal(analyze(r,meta(r),{complete:false}).eligible,false);});
test('null numeric fields, malformed coin and unsafe IDs rejected',()=>{assert.equal(C.number(null),null);assert.equal(fill(1,{coin:undefined}),null);assert.equal(fill(1,{fee:null}),null);assert.equal(fill(1,{tid:Number.MAX_SAFE_INTEGER+1}),null);});
test('duplicate fills deduplicate; conflicts disqualify',()=>{const r=long();assert.equal(analyze([...r,r[1]],meta(r)).totals.closed_fills,1);assert.equal(analyze([...r,{...r[1],fee:2}],meta(r)).eligible,false);});
test('recursive saturated history retains each distinct fill without cursor gaps',async()=>{const rows=Array.from({length:520},(_,i)=>fill(i,{time:i+1}));const p=await C.collect(async(s,e)=>{const list=rows.filter(x=>x.time>=s&&x.time<=e).slice(0,500);return {status:'ok',start:s,end:e,rows:list,raw_count:list.length,invalid:0}},1024);assert.equal(p.complete,true);assert.equal(p.rows.length,520);});
test('same-timestamp cap and request failure remain partial',async()=>{const rows=Array.from({length:500},(_,i)=>fill(i,{time:1}));const p=await C.collect(async(s,e)=>{const list=rows.filter(x=>x.time>=s&&x.time<=e);return {status:'ok',start:s,end:e,rows:list,raw_count:list.length,invalid:0}},2);assert.equal(p.complete,false);assert.equal(p.reason,'SAME_TIMESTAMP_CAP');assert.equal((await C.collect(async()=>{throw Error('down')},T)).complete,false);});
test('ranking only common window eligible evidence',()=>{const a=analyze(long());assert.deepEqual(C.rank([{address:A,analysis:a},{address:'b',analysis:{...a,eligible:false}},{address:'c',analysis:{...a,asof:T-1}}],T).map(p=>p.address),[A]);});
test('position evidence distinguishes unavailable and flat',()=>{assert.equal(L.positionList(null,''),null);assert.deepEqual(L.positionList({assetPositions:[]},''),{rows:[],invalid:0});assert.equal(L.positionList({assetPositions:[{position:{coin:'SOL',szi:'-3',entryPx:'10',positionValue:'30',unrealizedPnl:'1'}}]},'').rows[0].side,'SHORT');});
test('route allowlist, range checks, method gate and zero-volume investigation',async()=>{const now=Math.floor(Date.now()/L.ASOF_STEP)*L.ASOF_STEP;const W={updated_at:new Date().toISOString(),wallets:[{address:A,rank:1,month:{vlm:0,pnl:123}}]};const types=[];const budget={admit:async()=>{},read:async(key,weight,ttl,load)=>load()};api._walletIO={budget,watchlist:async()=>W,info:async b=>{types.push(b.type);if(b.type==='clearinghouseState')return {assetPositions:[]};if(b.type==='spotClearinghouseState')return {balances:[]};return []}};
 const call=async(q,method='GET')=>{const r={setHeader(){},status(n){this.code=n;return this},json(v){this.body=v;return this}};await api({method,url:'/api/smart-money?'+q},r);return r;};
 try{let r=await call('wallet='+A+'&view=meta&asof='+now);assert.equal(r.code,200);assert.equal(r.body.execution_authority,'none');assert.ok(r.body.investigation);assert.ok(types.includes('portfolio'));assert.ok(types.includes('userFunding'));assert.equal((await call('wallet=0x'+'b'.repeat(40)+'&view=meta&asof='+now)).code,404);assert.equal((await call('wallet='+A+'&view=fills&asof='+now+'&start=4&end=3')).code,400);assert.equal((await call('wallet='+A+'&view=meta&asof='+now,'POST')).code,405);}finally{api._walletIO=undefined;}
});
test('page wiring and preview deployment lock',()=>{const h=fs.readFileSync('eai-live.html','utf8');assert.match(h,/EmpireWalletV2\?\.render\(d\)/);assert.match(h,/EmpireWalletV2\?\.unavailable\(\)/);assert.doesNotMatch(h,/\$\('smWallets'\)\.innerHTML=/);for(const f of ['smart-money-wallet-v2-core.js','smart-money-wallet-v2.js']){assert.ok(h.includes(f));new vm.Script(fs.readFileSync('assets/js/'+f,'utf8'));}assert.equal(JSON.parse(fs.readFileSync('vercel.json')).git.deploymentEnabled['smart-money-wallet-intelligence-v2-20261213'],false);});

test('same timestamp order follows position continuity rather than trade id',()=>{const r=[fill(3,{time:T-100,sz:'1'}),fill(1,{time:T-100,sz:'1',startPosition:'1'}),fill(2,{time:T-90,side:'A',dir:'Close Long',px:'110',sz:'2',startPosition:'2',closedPnl:'20'})];const a=analyze(r);assert.equal(a.eligible,true);assert.deepEqual(a.details.map(x=>x.tid),[3,1,2]);});
test('ambiguous same timestamp chains never qualify',()=>{const r=[fill(1,{time:T-100,sz:'1'}),fill(2,{time:T-100,sz:'1'}),fill(3,{time:T-90,side:'A',dir:'Close Long',px:'110',sz:'2',startPosition:'2',closedPnl:'20'})];assert.equal(analyze(r).eligible,false);});
test('unsaturated anchor must account for every historical fill',()=>{const r=long();assert.equal(analyze(r,meta([r[1]])).eligible,false);});
test('spot fills are disclosed but excluded from native USDC ranking',()=>{const r=[...long(),fill(3,{coin:'@107',dir:'Buy',feeToken:'HYPE',fee:'0.01'})];const a=analyze(r);assert.equal(a.eligible,true);assert.equal(a.totals.excluded_fills,1);assert.equal(a.totals.native_fills,2);});
test('fee-inclusive closed PnL is not deducted twice even within tolerance',()=>{const r=long();r[1]={...r[1],px:100000,fee:0.01,pnl:199800-0.01};assert.equal(analyze(r).eligible,false);});

test('complete 3000-fill history with saturated recent anchor is eligible',()=>{
 const r=Array.from({length:3000},(_,i)=>fill(i+1,i%2===0?{time:T-10000+i,sz:'1'}:{time:T-10000+i,side:'A',dir:'Close Long',px:'110',sz:'1',startPosition:'1',closedPnl:'10'}));
 const a=analyze(r,meta(r.slice(-2000)));assert.equal(a.coverage,true);assert.equal(a.eligible,true);assert.equal(a.totals.closed_fills,1500);
 assert.ok(Math.abs(a.totals.net-14400)<1e-6);
 assert.equal(analyze(r,meta(r.slice(-2000)),{complete:false}).eligible,false);
});
test('retention-saturated in-window history cannot establish coverage',()=>{
 const r=Array.from({length:10000},(_,i)=>fill(i+1,i%2===0?{time:T-20000+i,sz:'1'}:{time:T-20000+i,side:'A',dir:'Close Long',px:'110',sz:'1',startPosition:'1',closedPnl:'10'}));
 assert.equal(analyze(r,meta(r.slice(-2000))).coverage,false);
});
test('micro opening fee is included, not confused with net closing PnL',()=>{
 const r=long();r[0]={...r[0],fee:0.000001};const a=analyze(r);
 assert.equal(a.eligible,true);assert.ok(Math.abs(a.totals.net-19.779999)<1e-9);
});
test('watchlist freshness and canonical intervals fail closed',()=>{
 const w=at=>({updated_at:new Date(at).toISOString(),wallets:[{address:A}]});
 assert.equal(L.freshWatchlist(w(T-L.WATCHLIST_MAX_AGE),T),true);
 assert.equal(L.freshWatchlist(w(T-L.WATCHLIST_MAX_AGE-1),T),false);
 assert.equal(L.freshWatchlist(w(T+60001),T),false);
 assert.equal(L.freshWatchlist({wallets:[{address:A}]},T),false);
 assert.equal(L.canonicalRange(0,1024,1024),true);assert.equal(L.canonicalRange(513,1024,1024),true);
 assert.equal(L.canonicalRange(5,12,1024),false);
});
test('public route refuses unavailable budget, stale watchlist and arbitrary intervals before exchange access',async()=>{
 const {BudgetError}=require('../lib/smart-money-wallet-budget.js');
 const asof=Math.floor(Date.now()/L.ASOF_STEP)*L.ASOF_STEP;
 let calls=0,reads=0;const good={admit:async()=>{},read:async(k,w,t,load)=>{reads++;return load()}};
 const watch=at=>({updated_at:new Date(at).toISOString(),wallets:[{address:A,rank:1,month:{vlm:5,pnl:1}}]});
 const req=async(q,io)=>{const r={headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.code=n;return this},json(v){this.body=v;return this}};await L.route({},r,new URLSearchParams(q),{info:async()=>{calls++;return []},...io});return r;};
 const q='wallet='+A+'&view=meta&asof='+asof;
 let r=await req(q,{budget:{admit:async()=>{throw new BudgetError('BUDGET_UNAVAILABLE')}}});assert.equal(r.code,503);
 r=await req(q,{budget:{admit:async()=>{throw new BudgetError('REQUEST_LIMIT')}}});assert.equal(r.code,429);assert.ok(r.headers['Retry-After']);
 r=await req(q,{budget:good,watchlist:async()=>watch(Date.now()-L.WATCHLIST_MAX_AGE-1000)});assert.equal(r.code,503);
 const n=reads;r=await req('wallet='+A+'&view=fills&asof='+asof+'&start=5&end=12',{budget:good});assert.equal(r.code,400);assert.equal(reads,n);
 r=await req(q+'&view=meta',{budget:good});assert.equal(r.code,400);
 assert.equal(calls,0);
});

// A rounded cutoff does not give post-cutoff fills a separate retention quota.
test('retention cap includes newer anchor fills excluded by rounded asof',()=>{
 const r=Array.from({length:9999},(_,i)=>fill(i+1,i%2===0?{time:T-20000+i,sz:'1'}:{time:T-20000+i,side:'A',dir:'Close Long',px:'110',sz:'1',startPosition:'1',closedPnl:'10'}));
 const m=meta(r.slice(-1999),{anchor_raw_count:2000});
 const a=analyze(r,m);assert.equal(a.anchor_ok,true);assert.equal(a.retention_limited,true);assert.equal(a.coverage,false);assert.equal(a.eligible,false);assert.equal(a.totals.net,null);
 assert.deepEqual(C.rank([{address:A,analysis:a}],T),[]);
 const pre=r.slice();pre[0]={...pre[0],time:T-31*C.DAY};assert.equal(analyze(pre,m).coverage,true);
});
