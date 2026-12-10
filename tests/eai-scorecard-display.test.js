'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const P=require('../ops/eai-setup-alerts-v1/scorecard-display.js'),api=require('../api/eai-scorecard.js');
const row=(p,result,asset='BTC',timeframe='1h',grade='plus')=>({realized_pnl:p,result,asset,timeframe,grade});
test('net outcomes, scratches, targets and empty sample use distinct denominators',()=>{
  const m=P.metrics([row(-.4,'STOPPED_AFTER_TP1'),row(.6,'STOPPED_AFTER_TP2'),row(2,'TP3'),row(0,'TIME_EXIT')],5);
  assert.deepEqual([m.closed,m.wins,m.losses,m.scratches,m.win_rate_pct],[4,2,1,1,66.7]);
  assert.deepEqual([m.tp1_pct,m.tp2_pct,m.tp3_pct],[75,50,25]);assert.equal(m.total_r,2.2);assert.equal(m.awaiting_scored_close,1);
  const e=P.metrics([],2);assert.equal(e.win_rate_pct,null);assert.equal(e.total_r,null);assert.equal(e.awaiting_scored_close,2);
});
test('archive grouping excludes late setups, counts missing setup and retains unresolved',()=>{
  const e=(id,type,extra={})=>({id,type,...extra});
  const s=(k,lag,grade='plus')=>e('BTC|1h|'+k+'|setup','setup',{pair:'BTC',tf:'1h',grade,lag_ms:lag});
  const a=P.archiveSummary([{updated_at:'2026-12-10T00:00:00Z',events:[s(1,0),s(2,0),s(3,99999999),e('ETH|1h|4|stop','stop')]}]);
  assert.equal(a.unmatched_terminal,1);assert.equal(a.reconstructed,1);assert.equal(a.setups.length,2);
  const d=P.display([row(-.4,'STOPPED_AFTER_TP1')],a);
  assert.equal(d.scopes.all.observed,2);assert.equal(d.scopes['chart:BTC|1h'].awaiting_scored_close,1);
  assert.equal(d.scopes['grade:plus'].win_rate_pct,0);
  assert.throws(()=>P.display([row(1,'TP3','ETH')],a),/ARCHIVE_COUNT_MISMATCH/);
});
test('preview data cannot leak into production or another preview commit',()=>{
  const d={schema_version:1,source:'EAI_SETUP_SCORECARD',generated_at:'2026-12-10T00:00:00Z',publication:'preview_only',preview_head:'abc',backtest:{display:P.display([row(1,'TP3')])},live:{display:P.display([],{setups:[],archive_through:null})}};
  const p=api.selection({VERCEL_ENV:'preview',VERCEL_GIT_COMMIT_REF:'eai-scorecard-preview-20261210',VERCEL_GIT_COMMIT_SHA:'abc'});
  assert.equal(p.preview,true);assert.ok(p.url.includes('preview-data'));assert.equal(api.valid(d,p),true);assert.equal(api.valid(d,{...p,sha:'xyz'}),false);
  assert.equal(api.valid(d,api.selection({VERCEL_ENV:'production'})),false);
  delete d.publication;assert.equal(api.valid(d,api.selection({VERCEL_ENV:'production'})),true);
});

test('API rejects inconsistent rates, target ordering, counts and scope totals',()=>{
  const d={schema_version:1,source:'EAI_SETUP_SCORECARD',generated_at:'2026-12-10T00:00:00Z',backtest:{display:P.display([row(1,'TP3'),row(-1,'STOPPED')])},live:{display:P.display([],{setups:[],archive_through:null})}};
  const sel=api.selection({VERCEL_ENV:'production'});
  assert.equal(api.valid(d,sel),true);
  const bad=mut=>{const v=JSON.parse(JSON.stringify(d));mut(v);assert.equal(api.valid(v,sel),false)};
  bad(v=>v.backtest.display.scopes.all.win_rate_pct=99);
  bad(v=>v.backtest.display.scopes.all.tp3_pct=100);
  bad(v=>v.live.display.scopes.all.awaiting_scored_close=1);
  bad(v=>delete v.backtest.display.scopes['asset:BTC']);
  bad(v=>v.backtest.display.scopes.all.total_r=30);
});
