'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const handler=require('../api/coinbase-predictions');
const good={ticker:'KXBTCD-99DEC01-T100',event_ticker:'KXBTCD-99DEC01',market_type:'binary',status:'active',
  title:'Bitcoin price?',yes_sub_title:'$100 or above',open_time:'2020-01-01T00:00:00Z',close_time:'2099-12-01T00:00:00Z',
  yes_bid_dollars:'0.4200',yes_ask_dollars:'0.4500',last_price_dollars:'0.4400',volume_fp:'10.00',volume_24h_fp:'3.50'};
function res(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(d){this.body=d;return this;}};}
test('normalizes decimal dollar quotes without inventing prices or dollar volume',()=>{
  const m=handler._test.normalize(good,'KXBTCD',Date.now());
  assert.equal(m.yes_bid,.42);assert.equal(m.yes_ask,.45);assert.equal(m.volume_24h_contracts,3.5);
  assert.equal(m.coinbase_availability,'unverified');
  for(const v of [null,'',true,'  ',{},'-1','1.01','NaN'])assert.equal(handler._test.number(v,1),null);
  const empty=handler._test.normalize({...good,yes_bid_dollars:'',yes_ask_dollars:null,volume_fp:'0.00'},'KXBTCD',Date.now());
  assert.equal(empty.yes_bid,null);assert.equal(empty.yes_ask,null);assert.equal(empty.last_price,null);
  const crossed=handler._test.normalize({...good,yes_bid_dollars:'0.99'},'KXBTCD',Date.now());
  assert.equal(crossed.yes_bid,null);assert.equal(crossed.yes_ask,null);
  const boundaries=handler._test.normalize({...good,yes_bid_dollars:'0.0000',yes_ask_dollars:'1.0000'},'KXBTCD',Date.now());
  assert.equal(boundaries.yes_bid,null);assert.equal(boundaries.yes_ask,null);
});
test('rejects wrong-series, expired, future-open and invalid market identities',()=>{
  for(const change of [{event_ticker:'KXETHD-99DEC01'},{ticker:'https://evil.example'},
    {close_time:'2020-01-01T00:00:00Z'},{open_time:'2099-01-01T00:00:00Z'},
    {status:'settled'},{market_type:'other'},{title:''}]){
    assert.equal(handler._test.normalize({...good,...change},'KXBTCD',Date.now()),null);
  }
});
test('method and asset validation never calls upstream',async()=>{
  const previous=global.fetch;global.fetch=()=>{throw Error('must not fetch');};
  try{for(const [req,code] of [[{method:'POST'},405],[{method:'GET',query:{asset:'__proto__'}},400],[{method:'GET',query:{asset:['btc']}},400]]){
    const r=res();await handler(req,r);assert.equal(r.code,code);
  }}finally{global.fetch=previous;}
});
test('read-only fixed origin, truthful source, pagination limit, ranking and deduplication',async()=>{
  const previous=global.fetch;
  global.fetch=async(url,options)=>{
    assert.equal(url,'https://external-api.kalshi.com/trade-api/v2/markets?status=open&series_ticker=KXBTCD&limit=200');
    assert.equal(options.method,'GET');assert.equal(options.redirect,'error');assert.deepEqual(Object.keys(options.headers),['Accept']);
    return {ok:true,headers:{get:()=>null},text:async()=>JSON.stringify({cursor:'next',markets:[good,good,{...good,ticker:'KXBTCD-99DEC01-T200',volume_24h_fp:'20'}]})};
  };
  try{const r=res();await handler({method:'GET',query:{asset:'btc'}},r);
    assert.equal(r.code,200);assert.equal(r.body.markets.length,2);assert.equal(r.body.more_available,true);
    assert.equal(r.body.markets[0].ticker,'KXBTCD-99DEC01-T200');
    assert.equal(r.body.source,'Kalshi public market data');assert.equal(r.body.execution_enabled,false);
    assert.equal(r.body.coinbase_availability,'unverified');assert.equal(r.body.sampled,true);
  }finally{global.fetch=previous;}
});
test('bad schemas, size limits and upstream outages fail without stale or fabricated quotes',async()=>{
  const previous=global.fetch;
  try{for(const fake of [()=>{throw Error('offline')},async()=>({ok:false}),
    async()=>({ok:true,headers:{get:()=>null},text:async()=>'{"markets":{}}'}),
    async()=>({ok:true,headers:{get:()=>3000000},text:async()=>{throw Error('must not read');}})]){
    global.fetch=fake;const r=res();await handler({method:'GET',query:{}},r);
    assert.equal(r.code,503);assert.deepEqual(r.body.markets,[]);assert.equal(r.headers['Cache-Control'],'no-store');
  }}finally{global.fetch=previous;}
});
test('a genuine empty exchange sample stays empty',async()=>{
 const previous=global.fetch;global.fetch=async()=>({ok:true,headers:{get:()=>null},text:async()=>'{"markets":[],"cursor":""}'});
 try{const r=res();await handler({method:'GET'},r);assert.equal(r.code,200);assert.deepEqual(r.body.markets,[]);}
 finally{global.fetch=previous;}
});
