const {test}=require('node:test');const assert=require('node:assert/strict');
const handler=require('../api/genesis/reconciled-history.js');const ui=require('../assets/js/reconciled-history.js');
const gate='GENESIS_RECONCILED_HISTORY_PUBLICATION_ENABLED';
const fresh=()=>({schema_version:1,source:'GENESIS_RECONCILED_HISTORY_V1',execution_authority:'none',historical_execution_mode:'UNVERIFIED',pnl_unit:'LEDGER_UNIT_UNVERIFIED',publication_scope:'PUBLIC_APPROVED',generated_at:new Date().toISOString(),total_closed_count:3,reconciled_count:2,excluded_count:1,wins:1,losses:1,breakeven:0});
const fixtureToken='fixture-only-012345678901234567890123456';
async function run(data,opts={}){
 const saved={...process.env},old=global.fetch;let calls=0,request;
 try{delete process.env[gate];if(!opts.off)process.env[gate]='true';process.env.GENESIS_STATUS_URL='https://api.tkempire.io/internal/genesis/health';process.env.GENESIS_STATUS_TOKEN=opts.token??fixtureToken;process.env.GENESIS_STATUS_USERNAME='tkempire-site';
 global.fetch=async(url,init)=>{calls++;request={url,init};if(opts.failure)throw Error('fixture');return {ok:!opts.httpError,headers:{get:()=>opts.length??null},text:async()=>opts.raw??JSON.stringify(data)};};
 const result={headers:{}};const res={setHeader(k,v){result.headers[k]=v},status(c){result.code=c;return this},json(d){result.data=d;return d}};
 await handler({method:opts.method??'GET'},res);return {...result,calls,request};
 }finally{global.fetch=old;for(const k of Object.keys(process.env))if(!Object.hasOwn(saved,k))delete process.env[k];Object.assign(process.env,saved);}
}
test('gate defaults off',async()=>{const r=await run(fresh(),{off:true});assert.equal(r.code,503);assert.equal(r.calls,0)});
test('no writes',async()=>{const r=await run(fresh(),{method:'POST'});assert.equal(r.code,405);assert.equal(r.calls,0)});
test('no unconfigured auth',async()=>{const r=await run(fresh(),{token:'short'});assert.equal(r.code,503);assert.equal(r.calls,0)});
test('valid authenticated aggregate',async()=>{const r=await run(fresh());assert.equal(r.code,200);assert.equal(r.request.url,'https://api.tkempire.io/internal/genesis/history?view=reconciled');assert.equal(r.request.init.redirect,'error');assert.equal(r.request.init.headers.Authorization,'Basic '+Buffer.from('tkempire-site:'+fixtureToken).toString('base64'));assert.equal(r.data.historical_execution_mode,'UNVERIFIED');assert.equal(r.data.publication_scope,undefined);assert.equal(ui.verify(r.data,Date.now()).rate,'50.00%')});
for(const [name,mutate] of Object.entries({mode:d=>d.historical_execution_mode='PAPER',authority:d=>d.execution_authority='trade',extra:d=>d.private='fixture',count:d=>d.total_closed_count=4,wins:d=>d.wins=2,negative:d=>d.excluded_count=-1,string:d=>d.wins='1',old:d=>d.generated_at=new Date(Date.now()-180000).toISOString(),future:d=>d.generated_at=new Date(Date.now()+60000).toISOString(),currency:d=>d.pnl_unit='USD',scope:d=>d.publication_scope='PRIVATE',missing:d=>delete d.wins}))test('reject '+name,async()=>{const d=fresh();mutate(d);const r=await run(d);assert.equal(r.code,503)});
test('oversize',async()=>assert.equal((await run(fresh(),{length:'5000'})).code,502));
test('bad JSON',async()=>assert.equal((await run(fresh(),{raw:'no'})).code,502));
test('network failure',async()=>assert.equal((await run(fresh(),{failure:true})).code,502));
test('upstream non-200',async()=>assert.equal((await run(fresh(),{httpError:true})).code,502));
function browser(){const d=fresh();delete d.publication_scope;d.status='ok';return d}
test('zero cohort rate unavailable',()=>{const d=browser();Object.assign(d,{total_closed_count:0,reconciled_count:0,excluded_count:0,wins:0,losses:0,breakeven:0});assert.equal(ui.verify(d,Date.now()).rate,'—')});
test('browser rejects mode',()=>{const d=browser();d.historical_execution_mode='PAPER';assert.equal(ui.verify(d,Date.now()),null)});
test('browser rejects stale',()=>{const d=browser();d.generated_at=new Date(Date.now()-180000).toISOString();assert.equal(ui.verify(d,Date.now()),null)});
test('browser rejects inconsistent coverage',()=>{const d=browser();d.excluded_count=2;assert.equal(ui.verify(d,Date.now()),null)});
test('browser rejects extra private field',()=>{const d=browser();d.id='private';assert.equal(ui.verify(d,Date.now()),null)});
