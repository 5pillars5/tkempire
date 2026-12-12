'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {compute}=require('../assets/js/volume-profile.js');
const close=(a,b,e=1e-9)=>assert.ok(Math.abs(a-b)<=e,`${a} != ${b}`);

test('volume is spread across each candle range and conserved',()=>{
  // one up candle 100-110 with 1000 volume over 10 rows of 1
  const p=compute([{o:100,h:110,l:100,c:110,v:1000}],100,110,10);
  assert.equal(p.rows.length,10);
  p.rows.forEach(r=>{close(r.up,100);close(r.dn,0)});
  close(p.total,1000);
});

test('up and down candles are split; POC is the heaviest row',()=>{
  const p=compute([{o:105,h:106,l:104,c:106,v:300},{o:106,h:106,l:104,c:104,v:100},{o:101,h:102,l:100,c:100,v:50}],100,110,10);
  close(p.rows[4].up,150);close(p.rows[5].up,150);close(p.rows[4].dn,50);close(p.rows[5].dn,50);
  assert.ok(p.poc===4||p.poc===5);
  close(p.rows[0].dn,25);close(p.rows[1].dn,25);
  close(p.total,450);
});

test('value area grows from the POC to hold at least 70% of volume',()=>{
  const vols=[1,2,5,20,50,20,5,2,1,0];
  const candles=vols.map((v,i)=>({o:i,h:i+1,l:i,c:i+1,v}));
  const p=compute(candles,0,10,10);
  assert.equal(p.poc,4);
  let inside=0;for(let i=p.vaLow;i<=p.vaHigh;i++)inside+=p.rows[i].total;
  assert.ok(inside>=0.7*p.total);
  assert.deepEqual([p.vaLow,p.vaHigh],[3,5],'smallest band around the POC');
});

test('only the part of a candle inside the price range is counted',()=>{
  const p=compute([{o:90,h:120,l:90,c:120,v:300}],100,110,5);
  close(p.total,100);p.rows.forEach(r=>close(r.total,20));
});

test('flat candles, bad data and empty input are handled',()=>{
  const p=compute([{o:105,h:105,l:105,c:105,v:70},{o:1,h:NaN,l:0,c:1,v:5},{o:1,h:2,l:1,c:2,v:-3},null,{o:3,h:2,l:4,c:3,v:1}],100,110,10);
  close(p.total,70);close(p.rows[5].up,70);assert.equal(p.poc,5);
  assert.equal(compute([],100,110,10).poc,-1);
  assert.equal(compute([{o:1,h:2,l:1,c:2,v:1}],110,100,10),null,'inverted range rejected');
  assert.equal(compute(null,0,1,4),null);
});

test('Live Deck wires the VP toggle, off by default and remembered',()=>{
  const h=fs.readFileSync(path.join(__dirname,'..','eai-live.html'),'utf8');
  assert.match(h,/<script src="\/assets\/js\/volume-profile\.js\?v=\d+"><\/script>/);
  assert.match(h,/<button type="button" id="zVP" aria-pressed="false" title="Show volume profile">VP<\/button>/);
  assert.match(h,/showVP=false/);
  assert.match(h,/localStorage\.getItem\('eaiVolumeProfile'\)==='1'/);
  assert.match(h,/if\(showVP&&window\.EAIVolumeProfile\)/);
});
