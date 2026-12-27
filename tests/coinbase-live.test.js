'use strict';
const test=require('node:test');const assert=require('node:assert');const crypto=require('node:crypto');
const trader=require('../ops/coinbase-live-v1/trader.js');
const {client,jwt,loadKey}=require('../ops/coinbase-live-v1/client.js');
const vault=require('../ops/coinbase-live-v1/vault.js');
const NOW=Date.parse('2026-12-09T22:00:00Z');
const setup=(o={})=>({pair:'SOL',tf:'1h',last_close:62,setup:{side:'BUY',grade:'plus',kind:'support bounce',level:61,touches:3,entry:62,stop:60,targets:[64,66,68],
  confirmed_at:new Date(NOW-5*60000).toISOString(),status:'open',tp_hits:0,...o}});
function fakeCoinbase(over={}){
  const calls=[];let n=0;const orders={};
  const api=async(method,path,body)=>{calls.push({method,path,body});
    if(path.startsWith('/products/'))return over.product||{status:'online',price:'62.10',base_increment:'0.0001',quote_increment:'0.01',quote_min_size:'1'};
    if(method==='POST'&&path==='/orders'){if(over.reject)return {success:false,error_response:{error:'INSUFFICIENT_FUND'}};const id='o'+(++n);
      orders[id]=body.order_configuration.market_market_ioc?{status:'FILLED',filled_size:body.side==='BUY'?'0.8051':body.order_configuration.market_market_ioc.base_size,average_filled_price:'62.10',total_fees:'0.30'}:{status:'OPEN',filled_size:'0'};
      return {success:true,success_response:{order_id:id}};}
    if(path.startsWith('/orders/historical/'))return {order:orders[path.split('/').pop()]};
    if(path==='/orders/batch_cancel'){for(const id of body.order_ids)orders[id].status='CANCELLED';return {results:[]};}
    throw Error('unexpected '+method+' '+path);};
  return {api,calls,orders};
}
const mkIO=(cb,store={})=>({api:cb.api,load:async()=>store.l?JSON.parse(JSON.stringify(store.l)):null,save:async l=>{store.l=JSON.parse(JSON.stringify(l));store.saves=(store.saves||0)+1;},log:()=>{},wait:async()=>{}});

test('off by default: no orders, but open trades are still managed',async()=>{
  const cb=fakeCoinbase();const st={};
  await trader.run({env:{},board:[setup()],now:NOW,io:mkIO(cb,st)});
  assert.equal(cb.calls.filter(c=>c.method==='POST').length,0);
});

test('B+ buy: $50 market buy, then three bracket sells (thirds at TP1-3, shared stop); never repeats',async()=>{
  const cb=fakeCoinbase();const st={};const env={LIVE_TRADING_ENABLED:'true'};
  await trader.run({env,board:[setup(),setup({side:'SELL'}),setup({grade:'standard'}),{...setup(),tf:'5m'}],now:NOW,io:mkIO(cb,st)});
  const posts=cb.calls.filter(c=>c.method==='POST');
  assert.equal(posts.length,4);
  assert.deepEqual(posts[0].body.order_configuration,{market_market_ioc:{quote_size:'50.00'}});assert.equal(posts[0].body.product_id,'SOL-USD');assert.equal(posts[0].body.side,'BUY');
  assert.deepEqual(posts.slice(1).map(p=>p.body.order_configuration.trigger_bracket_gtc),[
    {base_size:'0.2683',limit_price:'64.00',stop_trigger_price:'60.00'},{base_size:'0.2683',limit_price:'66.00',stop_trigger_price:'60.00'},{base_size:'0.2685',limit_price:'68.00',stop_trigger_price:'60.00'}]);
  assert.ok(posts.every(p=>/^tk-[0-9a-f]{28}$/.test(p.body.client_order_id)));
  const t=Object.values(st.l.trades)[0];assert.equal(t.status,'open');assert.equal(t.cost_usd,50.3);
  assert.ok(st.saves>=2);   // intent saved before the buy
  await trader.run({env,board:[setup()],now:NOW+60000,io:mkIO(cb,st)});
  assert.equal(cb.calls.filter(c=>c.method==='POST').length,4);
});

test('skips stale, chased, unlisted; respects limits and caps size',async()=>{
  let cb=fakeCoinbase();let st={};const env={LIVE_TRADING_ENABLED:'true',LIVE_TRADE_USD:'5000'};
  assert.equal(trader.tradeUsd(env),100);assert.equal(trader.tradeUsd({}),50);
  await trader.run({env,board:[setup({confirmed_at:new Date(NOW-3600e3).toISOString()})],now:NOW,io:mkIO(cb,st)});
  assert.equal(cb.calls.length,0);
  cb=fakeCoinbase({product:{status:'online',price:'63.50',base_increment:'0.0001',quote_increment:'0.01',quote_min_size:'1'}});st={};
  await trader.run({env,board:[setup()],now:NOW,io:mkIO(cb,st)});
  assert.equal(Object.values(st.l.trades)[0].reason,'already_ran');assert.equal(cb.calls.filter(c=>c.method==='POST').length,0);
  cb=fakeCoinbase({product:{status:'delisted'}});st={};
  await trader.run({env,board:[setup()],now:NOW,io:mkIO(cb,st)});assert.equal(Object.values(st.l.trades)[0].reason,'no_coinbase_market');
  cb=fakeCoinbase();st={};
  const many=['BTC','ETH','XRP','DOGE','ADA','AVAX','LINK'].map(p=>({...setup(),pair:p}));
  await trader.run({env,board:many,now:NOW,io:mkIO(cb,st)});
  assert.equal(cb.calls.filter(c=>c.method==='POST'&&c.body.side==='BUY').length,5);
});

test('rejected buy is recorded and not retried; time limit cancels exits and sells the rest',async()=>{
  let cb=fakeCoinbase({reject:true});let st={};const env={LIVE_TRADING_ENABLED:'true'};
  await trader.run({env,board:[setup()],now:NOW,io:mkIO(cb,st)});
  assert.equal(Object.values(st.l.trades)[0].status,'rejected');
  await trader.run({env,board:[setup()],now:NOW+6e4,io:mkIO(cb,st)});assert.equal(cb.calls.filter(c=>c.method==='POST').length,1);
  cb=fakeCoinbase();st={};
  await trader.run({env,board:[setup()],now:NOW,io:mkIO(cb,st)});
  await trader.run({env:{},board:[],now:NOW+61*3600e3,io:mkIO(cb,st)});   // works even with trading switched off
  const t=Object.values(st.l.trades)[0];
  assert.equal(t.status,'closed');assert.equal(t.reason,'time_limit');
  assert.ok(cb.calls.some(c=>c.path==='/orders/batch_cancel'&&c.body.order_ids.length===3));
  assert.deepEqual(cb.calls.at(-2).body.order_configuration,{market_market_ioc:{base_size:'0.8051'}});
  assert.equal(t.time_exit.fees,0.3);assert.equal(t.pnl_usd,-0.6);   // $0.30 to buy and $0.30 to sell, flat price
});

test('JWT matches Coinbase CDP format for both key types and verifies',()=>{
  for(const type of ['ec','ed25519']){
    const {privateKey,publicKey}=type==='ec'?crypto.generateKeyPairSync('ec',{namedCurve:'P-256'}):crypto.generateKeyPairSync('ed25519');
    const k=loadKey(privateKey.export({type:'pkcs8',format:'pem'}).replace(/\n/g,'\\n'));
    const t=jwt('organizations/x/apiKeys/y',k,'GET api.coinbase.com/api/v3/brokerage/accounts',NOW);
    const [h,p,s]=t.split('.');const H=JSON.parse(Buffer.from(h,'base64url')),P=JSON.parse(Buffer.from(p,'base64url'));
    assert.equal(H.alg,type==='ec'?'ES256':'EdDSA');assert.equal(H.kid,'organizations/x/apiKeys/y');assert.match(H.nonce,/^[0-9a-f]{32}$/);
    assert.deepEqual({sub:P.sub,iss:P.iss,uri:P.uri,life:P.exp-P.nbf},{sub:'organizations/x/apiKeys/y',iss:'cdp',uri:'GET api.coinbase.com/api/v3/brokerage/accounts',life:120});
    const ok=type==='ec'?crypto.verify('sha256',Buffer.from(h+'.'+p),{key:publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(s,'base64url')):crypto.verify(null,Buffer.from(h+'.'+p),publicKey,Buffer.from(s,'base64url'));
    assert.ok(ok);
  }
  const raw=crypto.randomBytes(64).toString('base64');assert.equal(loadKey(raw).alg,'EdDSA');
  assert.throws(()=>loadKey('nope'),/COINBASE_KEY_FORMAT/);
});

test('client signs each request for its own path and never leaks the key in errors',async()=>{
  const {privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'});const pem=privateKey.export({type:'pkcs8',format:'pem'});
  let seen;const api=client({COINBASE_API_KEY_NAME:'k',COINBASE_API_PRIVATE_KEY:pem},async(u,o)=>{seen={u,o};return {ok:false,status:401,text:async()=>'{"error":"UNAUTHENTICATED"}'};});
  await assert.rejects(api('GET','/products/SOL-USD?x=1'),e=>e.message==='COINBASE_GET_401_UNAUTHENTICATED'&&!e.message.includes('BEGIN'));
  assert.equal(seen.u,'https://api.coinbase.com/api/v3/brokerage/products/SOL-USD?x=1');
  const P=JSON.parse(Buffer.from(seen.o.headers.Authorization.split(' ')[1].split('.')[1],'base64url'));assert.equal(P.uri,'GET api.coinbase.com/api/v3/brokerage/products/SOL-USD');
});

test('ledger is encrypted at rest and unreadable without the key',()=>{
  const box=vault.seal({trades:{a:{pair:'SOL',cost_usd:50}}},'secret');
  assert.ok(!JSON.stringify(box).includes('SOL'));assert.equal(vault.open(box,'secret').trades.a.cost_usd,50);
  assert.throws(()=>vault.open(box,'other'),/LEDGER_KEY_MISMATCH/);
});
