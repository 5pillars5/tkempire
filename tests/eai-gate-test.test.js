'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const S=require('../assets/js/eai-setups.js');
const SC=require('../ops/eai-setup-alerts-v1/scorecard.js');
const core=require('../ops/eai-setup-alerts-v1/core.js');

const line=(n,f)=>Array.from({length:n},(_,i)=>{const p=f(i);return {t:i*3600000,o:p,h:p+1,l:p-1,c:p};});

test('gate: sells only, downtrend only, needs 200 candles of history',()=>{
  const down=line(300,i=>500-i),up=line(300,i=>100+i);
  assert.equal(S.gated({side:'SELL',i:250},down),true);
  assert.equal(S.gated({side:'SELL',i:250},up),false);
  assert.equal(S.gated({side:'BUY',i:250},down),false);
  assert.equal(S.gated({side:'SELL',i:150},down),null);
});
test('gate uses only candles up to the setup',()=>{
  // Downtrend to 250, then a huge rally after: the gate at 250 must not change.
  const c=line(300,i=>i<=250?500-i:250+20*(i-250));
  const before=S.gated({side:'SELL',i:250},c.slice(0,251));
  assert.equal(S.gated({side:'SELL',i:250},c),before);
});
test('scanner setup events carry the gate',()=>{
  const now=Date.UTC(2026,11,18,12),step=core.TFS['1h'];
  const c=Array.from({length:300},(_,i)=>{const p=200-0.2*i+4*Math.sin(i/6);return {t:now-(301-i)*step,o:p,h:p+1.5,l:p-1.5,c:p+0.3};});
  const r=core.analyse('BTC','1h',c,now,null);
  for(const e of r.events.filter(e=>e.type==='setup'))assert.ok([true,false,null].includes(e.gated),'gated field present');
});
test('prospective gate test counts only gated sells first seen after the start',()=>{
  const at=SC.GATE_TEST_FROM,mk=(o)=>({asset:'BTC',side:'SELL',timeframe:'4h',grade:'plus',gated:true,observed_ms:at+3600000,
    opened_at:new Date(at+3600000).toISOString(),closed_at:new Date(at+7200000).toISOString(),realized_pnl:1,pnl_unit:'R',result:'TP3',...o});
  const rows=[mk({}),mk({gated:false}),mk({side:'BUY'}),mk({observed_ms:at-1}),mk({timeframe:'1h'})];
  const g=SC.gateTest(rows);
  assert.equal(g.headline_4h.trades,1);
  assert.equal(g.all_timeframes.trades,2);
  assert.equal(g.started_at,'2026-12-18T16:00:00.000Z');
});
