'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createCapacity,CapacityError}=require('./atomic-capacity.cjs');
const {MAX_WIRE_BODY,encodeCommand,measure,guardedTransport}=require('./provider-envelope.cjs');
const namespace='research-wallet-capacity-wire';
test('actual EVAL serialization: normal maximum payload fits provider body guard; worst-case escaped payload blocked before send',async()=>{
 let calls=0,measurements=[];
 const c=createCapacity(guardedTransport(async body=>{calls++;const a=JSON.parse(body);return a[5]==='reserve'?['OK',a[15]]:['OK','PUBLISHED']},x=>measurements.push(x)),{namespace});
 // Capture the actual generated command without treating the mock as Redis.
 let captured;const m=createCapacity(async a=>{captured=a;return ['OK','PUBLISHED']},{namespace});
 await m.publish('a','x'.repeat(36),'a'.repeat(2100000),1000);
 const normal=encodeCommand(captured);assert.ok(normal.bytes<MAX_WIRE_BODY);
 const bad=[...captured];bad[bad.length-2]='\u0000'.repeat(2100000);
 assert.throws(()=>encodeCommand(bad),/REST_BODY_LIMIT/);
 const t=guardedTransport(async()=>{calls++;return ['OK','PUBLISHED']});
 await assert.rejects(t(bad),/REST_BODY_LIMIT/);assert.equal(calls,0);
 console.log('WIRE_BODY_EVIDENCE='+JSON.stringify({normal:normal.bytes,escaped:Buffer.byteLength(JSON.stringify(bad)),guard:MAX_WIRE_BODY}));
});
test('measured successful operation bodies fit conservative reservation envelopes',async()=>{
 const samples=[];
 const c=createCapacity(async a=>{const op=a[5];let result;
  if(op==='reserve')result=['OK',a.at(-1)];
  else if(op==='publish')result=['OK','PUBLISHED'];
  else result=['HIT','"\\\u0000'.repeat(1000)];
  samples.push({op,...measure(a,result)});return result;
 },{namespace});
 const payload='"\\\u0000'.repeat(1000),n=Buffer.byteLength(payload);
 const owner=await c.reserve('a',n);await c.publish('a',owner,payload,1000);assert.equal(await c.read('a'),payload);
 const write=samples[0].bodyBytes+samples[1].bodyBytes;
 assert.ok(write<=6*n+16384);assert.ok(samples[2].bodyBytes<=6*n+8192);
 console.log('WIRE_RESERVATION_EVIDENCE='+JSON.stringify({payloadBytes:n,writeBodyBytes:write,writeReserved:6*n+16384,readBodyBytes:samples[2].bodyBytes,readReserved:6*n+8192}));
});
test('documented accounting gaps are not misclassified as a provider billing cap',async()=>{
 let total=0;const c=createCapacity(async a=>{const result=['DENY','BANDWIDTH'];total+=measure(a,result).bodyBytes;return result},{namespace});
 for(let i=0;i<5;i++)await assert.rejects(c.read('a'),e=>e instanceof CapacityError&&e.code==='BANDWIDTH');
 assert.ok(total>0); // denied control traffic has real bytes despite no successful debit
 let sent=0;const replay=createCapacity(async a=>{const result=['DENY','LEASE_INVALID'];sent+=measure(a,result).bodyBytes;return result},{namespace});
 await assert.rejects(replay.publish('a','x'.repeat(36),'a'.repeat(1000),1000),e=>e.code==='LEASE_INVALID');
 assert.ok(sent>1000); // rejected payload is sent before Lua checks lease
 console.log('PROVIDER_ACCOUNTING_GAPS='+JSON.stringify({deniedReadBodyBytes:total,rejectedPublishBodyBytes:sent,providerBillingQualified:false}));
});
