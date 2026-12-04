'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const handler=require('../api/fusion/status');
test('Fusion endpoint fails closed and strips private fields',async()=>{
  const saved={fetch:global.fetch,now:Date.now,env:{...process.env}};
  const now=Date.parse('2026-12-04T03:10:00Z');
  const fixture={schema_version:1,component:'FUSION',status:'AVAILABLE',phase:'WAITING',research_only:true,trading_authorized:false,strategy_promotion:false,report_date:'2026-12-04',observed_at:'2026-12-04T03:05:00Z',published_at:'2026-12-04T03:08:00Z',private_field:'MUST_NOT_EXPORT'};
  function run(method='GET'){
    const result={headers:{}};
    const res={setHeader(k,v){result.headers[k]=v;},status(c){result.code=c;return this;},json(v){result.body=v;return result;}};
    return handler({method},res);
  }
  try{
    Date.now=()=>now;
    process.env.GENESIS_STATUS_URL='https://api.tkempire.io/internal/genesis/health';
    process.env.GENESIS_STATUS_TOKEN='x'.repeat(40);
    process.env.GENESIS_STATUS_USERNAME='tkempire-site';
    let calls=0;
    let body=fixture;
    global.fetch=async (url,options)=>{
      calls++;
      assert.equal(url,'https://api.tkempire.io/internal/fusion/status');
      assert.equal(options.redirect,'error');
      assert.match(options.headers.Authorization,/^Basic /);
      return new Response(JSON.stringify(body),{status:200});
    };
    assert.equal((await run('POST')).code,405);
    assert.equal(calls,0);
    let r=await run();
    assert.equal(r.code,200);
    assert.equal(r.body.status,'AVAILABLE');
    assert.equal('private_field' in r.body,false);
    for(const v of [{trading_authorized:true},{strategy_promotion:true},{research_only:false},{report_date:'2026-12-05'},{phase:'COMPLETE'},{published_at:'invalid'}]){
      body={...fixture,...v};
      assert.equal((await run()).code,502);
    }
    body={...fixture,observed_at:'2026-12-04T01:00:00Z'};
    r=await run();assert.equal(r.code,503);assert.equal(r.body.status,'STALE');
    body={...fixture,private_field:'x'.repeat(9000)};assert.equal((await run()).code,502);
    global.fetch=async()=>new Response('',{status:401});
    assert.equal((await run()).code,502);
    delete process.env.GENESIS_STATUS_TOKEN;
    assert.equal((await run()).code,503);
  } finally{
    global.fetch=saved.fetch;Date.now=saved.now;
    for(const k of ['GENESIS_STATUS_URL','GENESIS_STATUS_TOKEN','GENESIS_STATUS_USERNAME']){
      if(k in saved.env)process.env[k]=saved.env[k];else delete process.env[k];
    }
  }
});
