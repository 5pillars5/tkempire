'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const G=require('../ops/eai-setup-alerts-v1/gold-setups.js');
const core=require('../ops/eai-setup-alerts-v1/core.js');

// Synthetic gold: a range that bounces off support and resistance so setups form and resolve.
function series(tf,n,now){
  const step=core.TFS[tf],out=[];let t=now-(n+2)*step;t-=t%step;
  for(let i=0;i<n;i++,t+=step){
    const p=3650+40*Math.sin(i/9)+((i*7)%5)-2;
    out.push({t,o:p-1,h:p+4,l:p-4,c:p+1,v:1});
  }
  return out;
}

test('gold setups use the shared setup logic and only the GOLD market',async()=>{
  const now=Date.UTC(2026,11,18,4),asked=[];
  const fetcher=async(coin,tf,count)=>{asked.push(coin+'|'+tf);return series(tf,Math.min(count,600),now);};
  const {report,trades}=await G.build({now,fetcher});
  assert.deepEqual([...new Set(asked)].sort(),['GOLD|1d','GOLD|1h','GOLD|4h']);
  assert.ok(trades.length>0,'trades found');
  for(const t of trades){
    assert.equal(t.asset,'GOLD');assert.equal(t.pnl_unit,'R');
    assert.ok(['plus','standard'].includes(t.grade));
    assert.ok(Number.isFinite(t.realized_pnl));
  }
  assert.equal(report.source,'EAI_GOLD_SETUPS');
  assert.match(report.disclosure,/NOT_LIVE_NOT_ADVICE/);
  assert.equal(report.overall.trades,trades.length);
});

test('no candles fails closed',async()=>{
  await assert.rejects(G.build({now:Date.now(),fetcher:async()=>null}),/NO_GOLD_TRADES/);
});
