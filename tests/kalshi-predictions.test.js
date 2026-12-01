'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const handler=require('../api/kalshi-predictions');
test.beforeEach(()=>handler._test.clearCatalog());
const good={ticker:'KXBTCD-99DEC01-T100',event_ticker:'KXBTCD-99DEC01',market_type:'binary',status:'active',
  title:'Bitcoin price?',yes_sub_title:'$100 or above',open_time:'2020-01-01T00:00:00Z',close_time:'2099-12-01T00:00:00Z',
  yes_bid_dollars:'0.4200',yes_ask_dollars:'0.4500',last_price_dollars:'0.4400',volume_fp:'10.00',volume_24h_fp:'3.50'};
function res(){return {headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(d){this.body=d;return this;}};}
test('normalizes decimal dollar quotes without inventing prices or dollar volume',()=>{
  const m=handler._test.normalize(good,'KXBTCD',Date.now());
  assert.equal(m.yes_bid,.42);assert.equal(m.yes_ask,.45);assert.equal(m.volume_24h_contracts,3.5);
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
  try{for(const [req,code] of [[{method:'POST'},405],[{method:'GET',query:{asset:'__proto__'}},400],[{method:'GET',query:{asset:['btc']}},400],
    [{method:'GET',query:{category:'__proto__'}},400],[{method:'GET',query:{category:['sports']}},400],[{method:'GET',query:{category:'weather',asset:'btc'}},400]]){
    const r=res();await handler(req,r);assert.equal(r.code,code);
  }}finally{global.fetch=previous;}
});
test('discovery validates exact Kalshi categories, deduplicates series and ranks lifetime volume',()=>{
 const data={series:[{ticker:'WRONG',category:'Politics',volume_fp:'999'},
  {ticker:'SECOND',category:'Sports',volume_fp:'10'},
  {ticker:'FIRST',category:'Other',categories:['Sports','Other'],volume_fp:'20'},
  {ticker:'FIRST',category:'Sports',volume_fp:'30'},
  {ticker:'https://evil.example',category:'Sports',volume_fp:'100'}]};
 assert.deepEqual(handler._test.categorySeries(data,'Sports').map(s=>s.ticker),['FIRST','SECOND']);
 assert.throws(()=>handler._test.categorySeries({series:{}},'Sports'));
});
const jsonResponse=d=>({ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(d)});
function contract(series,volume='3.50'){return {...good,event_ticker:series+'-99DEC01',ticker:series+'-99DEC01-YES',volume_24h_fp:volume};}
test('all four new categories use verified discovery metadata and bounded fixed-origin market reads',async()=>{
 const previous=global.fetch;
 try{for(const [category,label] of [['politics','Politics'],['economics','Economics'],['sports','Sports'],['weather','Climate and Weather']]){
  const calls=[];let active=0,maxActive=0;global.fetch=async(url,opts)=>{
   calls.push(new URL(url));assert.equal(calls.at(-1).origin,'https://external-api.kalshi.com');assert.deepEqual(Object.keys(opts.headers),['Accept']);
   if(calls.at(-1).pathname.endsWith('/series')){
    assert.equal(calls.at(-1).searchParams.get('category'),label);
    return jsonResponse({series:Array.from({length:10},(_,i)=>({ticker:'SERIES'+i,category:label,title:'Series '+i,volume_fp:String(100-i)}))});
   }
   const series=calls.at(-1).searchParams.get('series_ticker');assert.equal(calls.at(-1).searchParams.get('limit'),'80');
   active++;maxActive=Math.max(active,maxActive);await new Promise(r=>setImmediate(r));active--;
   return jsonResponse({markets:[contract(series)],cursor:''});
  };
  const r=res();await handler({method:'GET',query:{category}},r);
  assert.equal(r.code,200);assert.equal(r.body.schema_version,2);assert.equal(r.body.markets.length,8);
  assert.equal(r.body.series_available,10);assert.equal(r.body.series_sampled,8);assert.equal(r.body.more_available,true);assert.equal(r.body.partial,false);
  assert.equal(r.body.asset,null);assert.equal(calls.length,9);assert.ok(maxActive<=2);
  for(const m of r.body.markets)assert.equal(m.category,category);
 }}finally{global.fetch=previous;}
});
test('rate limits have a single bounded retry and honor longer Retry-After without retrying',async()=>{
 const previous=global.fetch;
 try{for(const [retryAfter,recover,expectedCalls,expectedCode] of [['0',true,2,200],['0',false,2,503],['3',true,1,503]]){
  let calls=0;global.fetch=async()=>{
   calls++;return calls===1||!recover?{ok:false,status:429,headers:{get:()=>retryAfter}}:jsonResponse({markets:[good],cursor:''});
  };
  const r=res();await handler({method:'GET',query:{asset:'btc'}},r);assert.equal(r.code,expectedCode);assert.equal(calls,expectedCalls);
 }}finally{global.fetch=previous;}
});
test('partial upstream failures are disclosed without hiding the successful category feeds',async()=>{
 const previous=global.fetch;let catalogs=0;
 global.fetch=async url=>{
  const u=new URL(url);
  if(u.pathname.endsWith('/series')){catalogs++;return jsonResponse({series:[{ticker:'GOOD',category:'Politics'},{ticker:'FAIL',category:'Politics'}]});}
  if(u.searchParams.get('series_ticker')==='FAIL')throw Error('offline');
  return jsonResponse({markets:[contract('GOOD')],cursor:''});
 };
 try{for(let i=0;i<2;i++){
  const r=res();await handler({method:'GET',query:{category:'politics'}},r);
  assert.equal(r.code,200);assert.equal(r.body.partial,true);assert.equal(r.body.unavailable_series,1);
  assert.equal(r.body.markets.length,1);assert.equal(r.headers['Cache-Control'],'no-store');
 }assert.equal(catalogs,1);}finally{global.fetch=previous;}
});
test('empty category discovery stays empty and complete category outages fail closed',async()=>{
 const previous=global.fetch;
 try{
  global.fetch=async()=>jsonResponse({series:[]});const empty=res();await handler({method:'GET',query:{category:'sports'}},empty);
  assert.equal(empty.code,200);assert.deepEqual(empty.body.markets,[]);
  handler._test.clearCatalog();
  global.fetch=async url=>new URL(url).pathname.endsWith('/series')?jsonResponse({series:[{ticker:'FAIL',category:'Sports'}]}):{ok:false};
  const failed=res();await handler({method:'GET',query:{category:'sports'}},failed);assert.equal(failed.code,503);assert.deepEqual(failed.body.markets,[]);
 }finally{global.fetch=previous;}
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
    assert.equal(r.body.sampled,true);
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
