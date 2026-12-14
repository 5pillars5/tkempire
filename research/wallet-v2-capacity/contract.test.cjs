'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
// Research-only reference contract; not connected to production Redis or HTTP.
const CAP=300000000,TRANSFER=60000000000,MONTH=30*86400000;
function model(cap=CAP,transfer=TRANSFER){
 const cache=new Map(),usage=[];
 let now=0;
 const prune=()=>{for(const [k,v] of cache)if(v.expires<=now)cache.delete(k);while(usage.length&&usage[0].at<=now-MONTH)usage.shift()};
 const used=()=>[...cache.values()].reduce((s,v)=>s+v.bytes,0);
 const spent=()=>usage.reduce((s,v)=>s+v.bytes,0);
 function reserve(bytes){prune();if(!Number.isSafeInteger(bytes)||bytes<=0||spent()+bytes>transfer)return false;usage.push({at:now,bytes});return true}
 function put(key,payload,ttl){prune();if(!Number.isSafeInteger(payload)||payload<1||payload>2100000||!Number.isSafeInteger(ttl)||ttl<1000||ttl>3600000)return false;
 const bytes=Math.ceil(payload*1.3)+1024;
 if(used()-(cache.get(key)?.bytes||0)+bytes>cap)return false;
 cache.set(key,{bytes,expires:now+ttl});return true}
 return {put,reserve,advance(ms){now+=ms;prune()},used,spent};
}
test('measured sample allocations covered by conservative charge',()=>{for(const [payload,actual] of [[25000,28808],[500000,524424],[2099900,2621576]])assert.ok(Math.ceil(payload*1.3)+1024>=actual)});
test('capacity rejects excess without deleting existing keys',()=>{const m=model(6000000);assert.ok(m.put('a',2100000,600000));assert.ok(m.put('b',2100000,600000));const before=m.used();assert.equal(m.put('c',2100000,600000),false);assert.equal(m.used(),before)});
test('expired allocations reclaim capacity',()=>{const m=model(3000000);assert.ok(m.put('a',2100000,1000));assert.equal(m.put('b',2100000,1000),false);m.advance(1000);assert.ok(m.put('b',2100000,1000))});
test('replacement charges delta not duplicate allocation',()=>{const m=model(3000000);assert.ok(m.put('a',2100000,1000));assert.ok(m.put('a',25000,1000));assert.ok(m.used()<40000)});
test('rolling bandwidth includes cache hits and failed requests as reservations',()=>{const m=model(CAP,100);assert.ok(m.reserve(40));assert.ok(m.reserve(60));assert.equal(m.reserve(1),false);m.advance(MONTH-1);assert.equal(m.reserve(1),false);m.advance(1);assert.ok(m.reserve(100))});
test('invalid or oversized accounting fails closed',()=>{const m=model();for(const n of [NaN,-1,0,Infinity,1.5])assert.equal(m.reserve(n),false);assert.equal(m.put('a',2100001,1000),false);assert.equal(m.put('a',25,0),false)});
