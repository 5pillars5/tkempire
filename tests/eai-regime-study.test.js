'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const R=require('../ops/eai-setup-alerts-v1/regime-study.js');
const core=require('../ops/eai-setup-alerts-v1/core.js');

function series(tf,n,now,drift){
  const step=core.TFS[tf],out=[];let t=now-(n+2)*step;t-=t%step;
  for(let i=0;i<n;i++,t+=step){const p=100+drift*i+6*Math.sin(i/7)+((i*7)%5)*0.3;out.push({t,o:p-0.2,h:p+1,l:p-1,c:p+0.2,v:1});}
  return out;
}
test('btc gate uses only fully closed daily candles',()=>{
  const now=Date.UTC(2026,11,18),d=series('1d',120,now,-0.3),ema=require('../assets/js/eai-setups.js').ema(d,50);
  const last=d.at(-1);
  assert.equal(R.btcDownAt(d,ema,last.t+core.TFS['1d']-1),R.btcDownAt(d,ema,d.at(-2).t+core.TFS['1d']));
  assert.equal(R.btcDownAt(d.slice(0,40),ema,now),null);
});
test('study runs end to end, sells only, with IS/OOS and a gate-only benchmark',()=>{
  const now=Date.UTC(2026,11,18,4),sets={};
  for(const p of ['BTC','ETH'])sets[p]={'1h':series('1h',900,now,-0.01),'4h':series('4h',900,now,-0.02),'1d':series('1d',500,now,-0.05)};
  const res=R.study(sets,now);
  for(const pop of ['all','plus']){
    assert.ok(R.GATES.includes(res[pop].chosen));
    for(const g of R.GATES){const v=res[pop].gates[g];assert.ok('is' in v&&'oos' in v&&'bench_oos' in v);}
  }
  assert.ok(res.all.gates.none.is.n+res.all.gates.none.oos.n>0,'found sell setups');
});
