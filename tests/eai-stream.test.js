'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const E=require('../assets/js/eai-stream.js');

test('parseMids keeps valid positive prices only',()=>{
  assert.deepEqual(E.parseMids({channel:'allMids',data:{mids:{BTC:'50123.5','xyz:GOLD':'4073.5',BAD:'abc',NEG:'-1',ZERO:'0'}}}),{BTC:50123.5,'xyz:GOLD':4073.5});
  assert.equal(E.parseMids({channel:'trades',data:{}}),null);assert.equal(E.parseMids({channel:'allMids',data:{mids:null}}),null);
});
test('parseCandle accepts only the subscribed coin/interval and sane OHLC',()=>{
  const d={t:1765300000000,T:1765300059999,s:'xyz:EUR',i:'1m',o:'1.1420',c:'1.1425',h:'1.1430',l:'1.1415',v:'1000',n:5};
  assert.deepEqual(E.parseCandle({channel:'candle',data:d},'xyz:EUR','1m'),{t:1765300000000,o:1.142,h:1.143,l:1.1415,c:1.1425,v:1000*1.1425});
  assert.equal(E.parseCandle({channel:'candle',data:d},'xyz:JPY','1m'),null);
  assert.equal(E.parseCandle({channel:'candle',data:d},'xyz:EUR','5m'),null);
  assert.equal(E.parseCandle({channel:'candle',data:{...d,h:'1.1400'}},'xyz:EUR','1m'),null);
});
test('mergeCandle updates the forming candle, appends new ones, ignores old ones',()=>{
  const c=[{t:0,o:1,h:2,l:.5,c:1.5,v:1},{t:60,o:1.5,h:1.6,l:1.4,c:1.5,v:1}];
  assert.equal(E.mergeCandle(c,{t:60,o:1.5,h:1.8,l:1.45,c:1.7,v:3}),'update');assert.deepEqual(c[1],{t:60,o:1.5,h:1.8,l:1.4,c:1.7,v:3});
  assert.equal(E.mergeCandle(c,{t:120,o:1.7,h:1.7,l:1.7,c:1.7,v:0},2),'new');assert.equal(c.length,2);assert.equal(c[1].t,120);
  assert.equal(E.mergeCandle(c,{t:0,o:1,h:1,l:1,c:1,v:0}),'old');assert.equal(E.mergeCandle([],{t:1}),'none');
});
test('Stream subscribes, switches candle feeds, dispatches and reconnects',async()=>{
  const sockets=[];
  class FakeWS{constructor(url){this.url=url;this.readyState=0;this.sent=[];sockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen&&this.onopen();},0);}
    send(s){this.sent.push(JSON.parse(s));}close(){this.readyState=3;this.onclose&&this.onclose();}}
  const mids=[],cands=[],states=[];
  const s=E.Stream({WebSocket:FakeWS,dexes:['xyz'],onMids:m=>mids.push(m),onCandle:k=>cands.push(k),onState:x=>states.push(x)});
  s.setCandle('BTC','5m');s.start();
  await new Promise(r=>setTimeout(r,10));
  const ws=sockets[0];assert.equal(ws.url,'wss://api.hyperliquid.xyz/ws');
  assert.deepEqual(ws.sent,[{method:'subscribe',subscription:{type:'allMids'}},{method:'subscribe',subscription:{type:'allMids',dex:'xyz'}},{method:'subscribe',subscription:{type:'candle',coin:'BTC',interval:'5m'}}]);
  s.setCandle('xyz:GOLD','1h');
  assert.deepEqual(ws.sent.slice(-2),[{method:'unsubscribe',subscription:{type:'candle',coin:'BTC',interval:'5m'}},{method:'subscribe',subscription:{type:'candle',coin:'xyz:GOLD',interval:'1h'}}]);
  ws.onmessage({data:JSON.stringify({channel:'allMids',data:{mids:{BTC:'50000'}}})});
  ws.onmessage({data:JSON.stringify({channel:'candle',data:{t:1,s:'BTC',i:'5m',o:'1',h:'1',l:'1',c:'1',v:'1'}})});   // old feed: ignored
  ws.onmessage({data:JSON.stringify({channel:'candle',data:{t:2,s:'xyz:GOLD',i:'1h',o:'4070',h:'4080',l:'4060',c:'4075',v:'2'}})});
  ws.onmessage({data:'not json'});
  assert.deepEqual(mids,[{BTC:50000}]);assert.equal(cands.length,1);assert.equal(cands[0].c,4075);
  ws.close();assert.ok(states.includes('closed'));
  await new Promise(r=>setTimeout(r,1150));
  assert.equal(sockets.length,2);                                         // reconnected after backoff
  await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(sockets[1].sent.at(-1),{method:'subscribe',subscription:{type:'candle',coin:'xyz:GOLD',interval:'1h'}});  // resubscribed
  s.stop();
});
test('page uses the stream with polling as fallback',()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','eai-live.html'),'utf8');
  assert.match(html,/src="\/assets\/js\/eai-stream\.js\?v=1"/);
  assert.match(html,/if\(x\.wsAt&&Date\.now\(\)-x\.wsAt<10000\)markDirty\(x\);else applyPrice\(x,a\.mark,false\)/);
  assert.match(html,/setTimeout\(marketLoop,streamFresh\(\)\?30000:4000\)/);
  assert.match(html,/HL=\{GOLD:'xyz:GOLD',EUR:'xyz:EUR',JPY:'xyz:JPY'\}/);
});
