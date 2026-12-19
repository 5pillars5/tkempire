'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const core=require('../ops/eai-setup-alerts-v1/core.js');
const scanner=require('../api/eai-scanner.js');

const NOW=Date.UTC(2026,11,9,18,6);
function series(step,{n=300,forming=true,seed=0}={}){
  let p=100;const out=[];const last=Math.floor(NOW/step)*step;
  for(let i=n-1;i>=0;i--){const o=p;p=p*(1+0.004*Math.sin((i+seed)/7)+0.0015*Math.cos((i+seed)*1.3));
    out.push({t:last-i*step,o,h:Math.max(o,p)*1.001,l:Math.min(o,p)*.999,c:p,v:1});}
  if(!forming)out.pop();
  return out;
}
const sets=()=>({BTC:{'1h':series(36e5),'4h':series(144e5),'1d':series(864e5)},ETH:{'1h':series(36e5,{seed:9})}});

test('scanner covers only EAI pairs on 1H/4H/1D and reports missing series',()=>{
  const r=core.scan(sets(),NOW);
  assert.equal(r.coverage.length,45);
  assert.equal(r.coverage.filter(c=>c.status==='ok').length,4);
  assert.ok(r.coverage.some(c=>c.pair==='SOL'&&c.status==='unavailable'));
  assert.ok(r.board.every(b=>['1h','4h','1d'].includes(b.tf)));
  assert.ok(r.events.length>0);
  for(const e of r.events){assert.match(e.id,/^(BTC|ETH)\|(1h|4h|1d)\|\d+\|(setup|tp[123]|stop)$/);assert.ok(e.at<=NOW);}
});

test('the forming candle never changes the board or alerts',()=>{
  const a=core.scan({BTC:{'1h':series(36e5)}},NOW);
  const s=series(36e5);const last=s.at(-1);last.h*=1.2;last.l*=.8;last.c*=1.1; // wild forming candle
  const b=core.scan({BTC:{'1h':s}},NOW);
  assert.deepEqual(b.events,a.events);assert.deepEqual(b.board,a.board);
  // same closed history without the forming candle gives the same result
  assert.deepEqual(core.scan({BTC:{'1h':series(36e5,{forming:false})}},NOW).events,a.events);
});

test('delivery: baseline is silent, then only new fresh events send, never twice',()=>{
  const r=core.scan(sets(),NOW);
  const base=core.acknowledge(core.initialLedger(new Date(NOW).toISOString()),r.events.map(e=>e.id),NOW);
  assert.deepEqual(core.planDelivery(r.events,base,NOW),[]);
  const fresh={id:'BTC|4h|123|setup',type:'setup',at:NOW-60000,pair:'BTC',tf:'4h',side:'BUY',kind:'breakout',level:1,touches:2,entry:1,stop:.9,targets:[1.1,1.2,1.3]};
  const old={...fresh,id:'BTC|4h|99|setup',at:NOW-5*3600000};
  const plan=core.planDelivery([...r.events,fresh,old],base,NOW);
  assert.deepEqual(plan.map(e=>e.id),['BTC|4h|123|setup']);
  assert.deepEqual(core.staleIds([fresh,old],base,NOW),['BTC|4h|99|setup']);
  const after=core.acknowledge(base,plan.map(e=>e.id),NOW);
  assert.deepEqual(core.planDelivery([fresh],after,NOW),[]);
  // pruning keeps the ledger bounded
  const pruned=core.acknowledge({schema_version:1,initialized_at:'x',acknowledged:{old:new Date(NOW-50*86400000).toISOString()}},[],NOW);
  assert.equal(Object.hasOwn(pruned.acknowledged,'old'),false);
  assert.throws(()=>core.planDelivery([],{},NOW),/INVALID_DELIVERY_LEDGER/);
});

test('telegram alerts use the TK Empire signal style, escaped and labelled',()=>{
  const setup=core.describe({type:'setup',grade:'standard',pair:'BTC',tf:'4h',side:'BUY',kind:'support bounce',level:49871.5,touches:3,entry:50120,stop:49610,targets:[50630,51140,51650]});
  assert.match(setup,/⚡ <b>TK EMPIRE SETUP<\/b> ⚡\n🟢 <b>BUY<\/b> — BTC · 4H  \|  ➖ standard grade/);
  assert.match(setup,/💰 Entry:   <b>\$50,120.00<\/b>/);
  assert.match(setup,/🎯 TP1 \(⅓\): \$50,630.00  \(\+1.0%\)/);assert.match(setup,/🎯 TP3 \(⅓\): \$51,650.00/);
  assert.match(setup,/🛡 Stop:    \$49,610.00  \(-1.0%\)/);
  assert.match(setup,/🔍 Edge:    Support bounce at \$49,871.50 · 3 touches/);
  assert.match(setup,/Chart study, not a Genesis signal · Paper research only · Not advice\n👑 TK Empire — Built for Legacy$/);
  const tp=core.describe({type:'tp',n:1,pair:'ETH',tf:'1h',side:'SELL',entry:1420,price:1400});
  assert.match(tp,/✅ <b>TP1 HIT<\/b> — ETH · 1H\nSell from \$1,420.00 → \$1,400.00  \(-1.4%\)/);
  const st=core.describe({type:'stop',pair:'SOL',tf:'1d',side:'BUY',entry:60,price:58,after_tp:1});
  assert.match(st,/🛑 <b>STOP HIT<\/b> — SOL · 1D\nBuy from \$60.0000 stopped at \$58.0000  \(-3.3%\)  · after TP1/);
  for(const m of [setup,tp,st])assert.ok(m.length<4096);
  assert.equal(core.describe({type:'tp',n:2,pair:'<x>',tf:'1h',side:'BUY',entry:1,price:2}).includes('<x>'),false);
});

test('scheduled run: no send when disabled, silent baseline, then one acknowledged digest',async()=>{
  const {run}=require('../ops/eai-setup-alerts-v1/scan.js');
  const files=new Map(),sent=[];const oldFetch=global.fetch;
  global.fetch=async(url,opts={})=>{
    url=String(url);
    if(url.startsWith('https://api.telegram.org/')){sent.push(JSON.parse(opts.body));return {ok:true,json:async()=>({ok:true,result:{message_id:sent.length}})};}
    const m=url.match(/contents\/(.+?)(\?|$)/);const path=decodeURIComponent(m[1]);
    if((opts.method||'GET')==='GET'){const f=files.get(path);if(!f)return {ok:false,status:404};
      return {ok:true,status:200,json:async()=>({encoding:'base64',content:f.toString('base64'),sha:'s'+f.length})};}
    files.set(path,Buffer.from(JSON.parse(opts.body).content,'base64'));return {ok:true,status:200,json:async()=>({})};
  };
  try{
    let data=sets();const fetcher=async(p,tf)=>data[p]?.[tf]||null;
    const env={GITHUB_TOKEN:'t',GITHUB_REF:'refs/heads/main'};
    const r1=await run({env,now:NOW,fetcher});
    assert.equal(r1.telegram,'disabled');assert.equal(sent.length,0);
    const board=JSON.parse(files.get('data/eai-setups-v1/LATEST.json'));
    assert.equal(board.source,'EAI_SETUP_SCANNER');assert.equal(board.series_ok,4);
    const on={...env,EAI_SETUP_ALERTS_ENABLED:'true',EAI_SETUP_TELEGRAM_BOT_TOKEN:'123456:'+'a'.repeat(30),EAI_SETUP_TELEGRAM_CHAT_ID:'-1001234567'};
    const r2=await run({env:on,now:NOW,fetcher});
    assert.equal(r2.telegram,'baseline');assert.equal(sent.length,0);
    // a fresh BUY breakout appears on SOL 4H: next run sends exactly one digest
    data.SOL={'4h':series(144e5,{seed:10})};   // SOL 4H has a TP3 hit on the latest closed candle
    const fresh=core.scan({SOL:data.SOL},NOW).events.filter(e=>NOW-e.at<=3*3600000);
    assert.ok(fresh.length>0);
    const r3=await run({env:on,now:NOW,fetcher});
    assert.equal(r3.telegram,'sent');assert.equal(sent.length,1);assert.equal(sent[0].parse_mode,'HTML');assert.equal(sent[0].chat_id,'-1001234567');
    assert.match(sent[0].text,/SOL · 4H/);assert.match(sent[0].text,/TK Empire — Built for Legacy/);
    const ledger=JSON.parse(files.get('data/eai-setups-v1/DELIVERY.json'));
    for(const e of fresh)assert.ok(ledger.acknowledged[e.id]);
    assert.equal(JSON.stringify(ledger).includes('-1001234567'),false);   // no chat id stored
    const r4=await run({env:on,now:NOW,fetcher});
    assert.equal(r4.telegram,'no_new_eligible');assert.equal(sent.length,1);   // never twice
    await assert.rejects(run({env:{...env,GITHUB_EVENT_NAME:'pull_request'},now:NOW,fetcher}),/PR_WRITE_DISABLED/);
    await assert.rejects(run({env:{...on,EAI_SETUP_TELEGRAM_CHAT_ID:''},now:NOW,fetcher}),/DESTINATION_MISSING/);
  }finally{global.fetch=oldFetch;}
});

test('scanner API validates the board and fails closed',async()=>{
  const oldFetch=global.fetch;const res=()=>({headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.code=n;return this},json(b){this.body=b;return this}});
  try{
    const board={schema_version:1,source:'EAI_SETUP_SCANNER',scanned_at:new Date().toISOString(),board:[
      {pair:'BTC',tf:'4h',last_close:50000,setup:{side:'BUY',kind:'breakout',level:49000,touches:3,entry:50000,stop:49500,targets:[50500,51000,51500],confirmed_at:new Date().toISOString(),status:'open',tp_hits:0}},
      {pair:'PEPE',tf:'4h',last_close:1,setup:null},{pair:'ETH',tf:'5m',last_close:1,setup:null},
      {pair:'ETH',tf:'1h',last_close:1400,setup:{side:'HOLD',entry:1,stop:1,level:1,targets:[1,2,3]}}]};
    global.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify(board)});
    let r=res();await scanner({method:'GET',url:'/api/eai-scanner'},r);
    assert.equal(r.code,200);assert.deepEqual(r.body.board.map(b=>b.pair+b.tf),['BTC4h','ETH1h']);
    assert.equal(r.body.board[1].setup,null);assert.equal(r.body.stale,false);
    global.fetch=async()=>({ok:false,status:404});r=res();await scanner({method:'GET'},r);assert.equal(r.code,503);
    global.fetch=async()=>({ok:true,status:200,text:async()=>'{"schema_version":2}'});r=res();await scanner({method:'GET'},r);assert.equal(r.code,502);
    r=res();await scanner({method:'POST'},r);assert.equal(r.code,405);
  }finally{global.fetch=oldFetch;}
});

test('trade rule: thirds at 1R/2R/3R, stop closes the rest (stop first), time exit, fee in R',()=>{
  const T=require('../ops/eai-setup-alerts-v1/trades.js');const S=require('../assets/js/eai-setups.js');
  const f=(t,o,h,l,c)=>({t,o,h,l,c});const base=[];for(let i=0;i<30;i++)base.push(f(i,100,101,99,100));
  const s=S.withTargets({i:20,t:20,side:'BUY',kind:'breakout',level:100.4,touches:2,price:100},base); // stop 99, targets 101/102/103, risk 1
  const fee=0.0009*100/1;
  const tp3=T.simulate(s,base.slice(0,21).concat([f(21,100,103.2,99.5,103)]));
  assert.equal(tp3.result,'TP3');assert.equal(tp3.pnl_r,Number(((1+2+3)/3-fee).toFixed(4)));
  const both=T.simulate(s,base.slice(0,21).concat([f(21,100,101.5,98.5,100)]));  // touches TP1 and stop: stop first
  assert.equal(both.result,'STOPPED');assert.equal(both.pnl_r,Number((-1-fee).toFixed(4)));
  const after=T.simulate(s,base.slice(0,21).concat([f(21,100,101.2,99.5,101),f(22,101,101.5,98.9,99)]));
  assert.equal(after.result,'STOPPED_AFTER_TP1');assert.equal(after.pnl_r,Number(((1-1-1)/3-fee).toFixed(4)));
  const flat=base.slice(0,21);for(let i=21;i<90;i++)flat.push(f(i,100,100.5,99.5,100.5));
  const tx=T.simulate(s,flat,{maxHold:60});assert.equal(tx.result,'TIME_EXIT');assert.equal(tx.closed_i,80);
  assert.equal(tx.pnl_r,Number((0.5-fee).toFixed(4)));
  const open=T.simulate(s,base.slice(0,21).concat([f(21,100,100.5,99.5,100)]));assert.equal(open.closed,false);assert.equal(open.pnl_r,null);
  assert.equal(T.toTrade('BTC','4h',s,open,base,'X'),null);
});

test('permanent history: merged by id, starts 2026-12-09, records when each event was first seen',()=>{
  const ev=[{id:'BTC|1h|1|setup',type:'setup',at:Date.UTC(2026,11,9,5)},{id:'BTC|1h|0|setup',type:'setup',at:Date.UTC(2026,11,8,5)},{id:'ETH|4h|2|tp1',type:'tp',at:Date.UTC(2026,11,10,1)}];
  const now=Date.UTC(2026,11,10,2);
  const g=core.archiveGroups(ev,now);
  assert.deepEqual([...g.keys()].sort(),['2026-12-09','2026-12-10']);   // before the start date is not archived
  const first=core.mergeDay(null,'2026-12-09',g.get('2026-12-09'),now);
  assert.equal(first.added.length,1);assert.equal(first.archive.events[0].lag_ms,now-ev[0].at);
  const again=core.mergeDay(first.archive,'2026-12-09',g.get('2026-12-09'),now+600000);
  assert.equal(again.added.length,0);assert.equal(again.archive.events[0].observed_at,new Date(now).toISOString()); // never overwritten
});

test('live scorecard counts only setups seen in real time that have closed',()=>{
  const SC=require('../ops/eai-setup-alerts-v1/scorecard.js');
  const day={events:[
    {id:'BTC|1h|1|setup',type:'setup',pair:'BTC',tf:'1h',side:'BUY',kind:'breakout',touches:2,at:1e12,lag_ms:20*60000},
    {id:'BTC|1h|1|tp1',type:'tp',n:1,at:1e12+36e5},{id:'BTC|1h|1|stop',type:'stop',at:1e12+72e5,pnl_r:-0.42,result:'STOPPED_AFTER_TP1'},
    {id:'ETH|1h|2|setup',type:'setup',pair:'ETH',tf:'1h',side:'SELL',kind:'breakdown',touches:3,at:1e12,lag_ms:9*36e5},   // reconstructed after an outage
    {id:'ETH|1h|2|stop',type:'stop',at:1e12+36e5,pnl_r:-1.1,result:'STOPPED'},
    {id:'SOL|4h|3|setup',type:'setup',pair:'SOL',tf:'4h',side:'BUY',kind:'support bounce',touches:2,at:1e12,lag_ms:60000}]}; // still open
  const live=SC.liveTrades([day]);
  assert.equal(live.length,1);assert.equal(live[0].asset,'BTC');assert.equal(live[0].realized_pnl,-0.42);assert.equal(live[0].source,'LIVE_OBSERVED');
});

test('scorecard job: walk-forward backtest scored by ops/scorecard-v1, published separately from live',async()=>{
  const SC=require('../ops/eai-setup-alerts-v1/scorecard.js');
  const fetcher=async(p,tf,count,now)=>p==='BTC'||p==='ETH'?series(core.TFS[tf],{n:400,seed:p.length}):null;
  const {report,trades}=await SC.build({now:NOW,fetcher});
  assert.equal(report.source,'EAI_SETUP_SCORECARD');
  assert.ok(trades.length>20);assert.ok(trades.every(t=>t.pnl_unit==='R'&&t.source==='BACKTEST_WALK_FORWARD'&&Date.parse(t.closed_at)<=NOW));
  const o=report.backtest.overall;
  assert.equal(o.trades,trades.length);assert.ok(Array.isArray(o.verdict)&&o.verdict.some(v=>/unit is R/.test(v)));
  assert.ok(['1h','4h','1d'].every(k=>report.backtest.by_timeframe[k]));
  assert.ok(o.reached_tp1_pct>=o.reached_tp2_pct&&o.reached_tp2_pct>=o.reached_tp3_pct);
  assert.equal(report.live.trades,0);
  assert.match(report.method.trade_rule,/stop counts first/);
});

test('scheduled run archives new events into permanent daily history',async()=>{
  const {run}=require('../ops/eai-setup-alerts-v1/scan.js');
  const files=new Map();const oldFetch=global.fetch;
  global.fetch=async(url,opts={})=>{url=String(url);const m=url.match(/contents\/(.+?)(\?|$)/);const p=decodeURIComponent(m[1]);
    if((opts.method||'GET')==='GET'){const f=files.get(p);if(!f)return {ok:false,status:404};return {ok:true,status:200,json:async()=>({encoding:'base64',content:f.toString('base64'),sha:'s'})};}
    files.set(p,Buffer.from(JSON.parse(opts.body).content,'base64'));return {ok:true,status:200,json:async()=>({})};};
  try{
    const data={SOL:{'4h':series(144e5,{seed:10})}};const fetcher=async(p,tf)=>data[p]?.[tf]||null;
    const env={GITHUB_TOKEN:'t',GITHUB_REF:'refs/heads/main'};
    await run({env,now:NOW,fetcher});
    const hist=[...files.keys()].filter(k=>k.startsWith('data/eai-setups-v1/history/'));
    assert.ok(hist.length>=1);
    const day=JSON.parse(files.get(hist[0]));assert.equal(day.source,'EAI_SETUP_HISTORY');assert.ok(day.events.every(e=>e.at>=core.ARCHIVE_START&&e.observed_at));
    const before=files.get(hist[0]).toString();
    await run({env,now:NOW+600000,fetcher});
    assert.equal(files.get(hist[0]).toString(),before);   // same events: nothing rewritten
  }finally{global.fetch=oldFetch;}
});

test('trend-filter research: indicators are causal and the filter is chosen without seeing out-of-sample data',()=>{
  const R=require('../ops/eai-setup-alerts-v1/research.js');
  const c=series(36e5,{n:400});
  // EMA and ADX at index i depend only on candles up to i
  const e=R.ema(c,50),e2=R.ema(c.slice(0,250),50);assert.equal(e[249],e2[249]);
  const a=R.adx(c),a2=R.adx(c.slice(0,250));assert.equal(a[249],a2[249]);assert.ok(a[249]>=0&&a[249]<=100);
  // higher-timeframe trend only uses HTF candles already closed at that moment
  const h=series(144e5,{n:120}),hE=R.ema(h,50),step=144e5,t=h[100].t+step-1;   // just before candle 100 closes
  const before=R.htfTrend(h,hE,step,t);
  const wild=h.map(k=>({...k}));wild[100]={...wild[100],c:wild[100].c*10};
  assert.equal(R.htfTrend(wild,R.ema(wild,50),step,t),before);
  // changing only the out-of-sample part never changes which filter is chosen
  const score=rows=>{const n=rows.length;const s=rows.reduce((x,r)=>x+r.realized_pnl,0);return {overall:{expectancy_per_trade:n?Number((s/n).toFixed(4)):null,expectancy_95ci_day_bootstrap:null}};};
  const sets={BTC:{'1h':series(36e5,{n:900,seed:4}),'4h':series(144e5,{n:600,seed:4})}};
  const r1=R.run(sets,NOW,score);
  const cutT=(()=>{const cl=sets.BTC['1h'].filter(k=>k.t+36e5<=NOW);return cl[Math.floor(cl.length*R.SPLIT)].t;})();
  const tweak=JSON.parse(JSON.stringify(sets));
  for(const k of tweak.BTC['1h'])if(k.t>cutT+36e5*80){k.h*=1.03;k.c*=1.02;}
  const r2=R.run(tweak,NOW,score);
  for(const v of Object.keys(r1.variants))assert.deepEqual(r2.variants[v].in_sample,r1.variants[v].in_sample);
  assert.equal(r2.chosen,r1.chosen);
  assert.ok(r1.variants.sells_only.control);assert.notEqual(r1.chosen,'sells_only');
  assert.ok(['BUY in uptrend','BUY in downtrend','SELL in uptrend','SELL in downtrend'].every(k=>r1.baseline_by_side_and_regime[k]));
});

test('B+/S+ grade is exactly the researched higher-timeframe filter, and flows to scanner, Telegram and scorecard',async()=>{
  const S=require('../assets/js/eai-setups.js');const R=require('../ops/eai-setup-alerts-v1/research.js');const SC=require('../ops/eai-setup-alerts-v1/scorecard.js');
  const sets={BTC:{'1h':series(36e5,{n:900,seed:4}),'4h':series(144e5,{n:600,seed:7}),'1d':series(864e5,{n:400,seed:2})}};
  for(const tf of ['1h','4h','1d']){
    const rows=R.seriesRows('BTC',tf,sets.BTC[tf],sets,NOW);
    const closed=sets.BTC[tf].filter(k=>k.t+core.TFS[tf]<=NOW),g=core.grader(tf,closed,core.HTF[tf]?sets.BTC[core.HTF[tf]]:null);
    assert.ok(rows.length>5,tf);
    for(const r of rows)assert.equal(g(r.z)==='plus',R.VARIANTS.higher_tf(r.z,r.x),tf+' '+r.z.i);
  }
  // missing higher-timeframe data never upgrades a setup
  const c=sets.BTC['1h'].filter(k=>k.t+36e5<=NOW);assert.equal(core.grader('1h',c,null)({side:'BUY',i:500}),'standard');
  // scanner events and board carry the grade
  const r=core.scan(sets,NOW);
  assert.ok(r.events.filter(e=>e.type==='setup').every(e=>e.grade==='plus'||e.grade==='standard'));
  assert.ok(r.events.some(e=>e.grade==='plus'));
  // Telegram shows BUY+ / SELL+ with the trend line
  const m=core.telegramDigest([{type:'setup',grade:'plus',pair:'BTC',tf:'1h',side:'BUY',kind:'breakout',level:1,touches:2,entry:1,stop:.9,targets:[1.1,1.2,1.3]},
    {type:'setup',grade:'standard',pair:'ETH',tf:'1d',side:'SELL',kind:'breakdown',level:1,touches:2,entry:1,stop:1.1,targets:[.9,.8,.7]}]);
  assert.match(m,/🟢 <b>BUY\+<\/b> — BTC · 1H  \|  📈 with the 4H trend/);
  assert.match(m,/🔴 <b>SELL<\/b> — ETH · 1D  \|  ➖ standard grade/);
  // scorecard reports grades separately, backtest and live
  const fetcher=async(p,tf)=>sets[p]?.[tf]||null;
  const {report,trades}=await SC.build({now:NOW,fetcher});
  assert.ok(trades.every(t=>t.grade==='plus'||t.grade==='standard'));
  assert.ok(report.backtest.by_grade.plus&&report.backtest.by_grade.standard);
  const live=SC.liveTrades([{events:[{id:'BTC|1h|1|setup',type:'setup',grade:'plus',pair:'BTC',tf:'1h',side:'BUY',kind:'breakout',touches:2,at:1e12,lag_ms:1},{id:'BTC|1h|1|stop',type:'stop',at:1e12+36e5,pnl_r:-1,result:'STOPPED'}]}]);
  assert.equal(live[0].grade,'plus');
});

test('heartbeat loop scans each round, stops after 3 straight failures, then starts the next run',async()=>{
  const {loop,dispatchNext}=require('../ops/eai-setup-alerts-v1/loop.js');
  let calls=0,dispatched=0;const waits=[];
  await loop({env:{},rounds:4,gap:5,runner:async()=>{calls++;},dispatcher:async()=>{dispatched++;return 'ok';},wait:async ms=>waits.push(ms)});
  assert.equal(calls,4);assert.deepEqual(waits,[5,5,5]);assert.equal(dispatched,1);
  calls=0;const prev=process.exitCode;
  await loop({env:{},rounds:10,gap:1,runner:async()=>{calls++;throw new Error('down');},dispatcher:async()=>{dispatched++;return 'ok';},wait:async()=>{}});
  assert.equal(calls,3);assert.equal(dispatched,2);assert.equal(process.exitCode,1);process.exitCode=prev;
  // dispatch only from main, with the workflow_dispatch API
  assert.equal(await dispatchNext({GITHUB_REF:'refs/heads/feature',GITHUB_TOKEN:'t'}),'skipped');
  let seen=null;assert.equal(await dispatchNext({GITHUB_REF:'refs/heads/main',GITHUB_TOKEN:'t'},async(u,o)=>{seen={u,body:JSON.parse(o.body)};return {status:204};}),'dispatched');
  assert.match(seen.u,/actions\/workflows\/eai-setup-alerts\.yml\/dispatches$/);assert.deepEqual(seen.body,{ref:'main'});
});

test('scanner API computes the board live (no scheduler needed) and caches it',async()=>{
  scanner._reset();
  const sets={BTC:{'1h':series(36e5),'4h':series(144e5),'1d':series(864e5)}};
  let calls=0;
  scanner._fetcher=async(pair,tf)=>{calls++;return pair==='BTC'||pair==='ETH'||pair==='SOL'||pair==='XRP'||pair==='DOGE'||pair==='ADA'||pair==='AVAX'||pair==='LINK'||pair==='DOT'||pair==='BNB'?series(core.TFS[tf],{seed:pair.length}):null;};
  const mk=()=>({headers:{},setHeader(k,v){this.headers[k]=v},status(n){this.code=n;return this},json(b){this.body=b;return this}});
  let r=mk();await scanner({method:'GET',url:'/api/eai-scanner'},r);
  assert.equal(r.code,200);assert.equal(r.body.live,true);assert.equal(r.body.series_ok,30);assert.equal(calls,45);
  assert.match(r.headers['Cache-Control'],/s-maxage=60/);
  assert.ok(r.body.board.every(b=>['1h','4h','1d'].includes(b.tf)));
  r=mk();await scanner({method:'GET',url:'/api/eai-scanner'},r);assert.equal(calls,45);   // served from cache
  // too little live data: falls back to the saved board
  scanner._reset();scanner._fetcher=async()=>null;
  const oldFetch=global.fetch;global.fetch=async()=>({ok:false,status:404});
  r=mk();await scanner({method:'GET',url:'/api/eai-scanner'},r);assert.equal(r.code,503);
  global.fetch=oldFetch;scanner._fetcher=undefined;scanner._reset();
  void sets;
});

test('write read-back waits out a stale GitHub read, and still fails closed when the write never shows',async()=>{
  const {_store,_gh}=require('../ops/eai-setup-alerts-v1/scan.js');
  const saved={..._store.TIMING};_store.TIMING.readbackPauseMs=1;
  const files=new Map();let staleReads=0,old=null;const oldFetch=global.fetch;
  global.fetch=async(url,opts={})=>{url=String(url);const p=decodeURIComponent(url.match(/contents\/(.+?)(\?|$)/)[1]);
    if((opts.method||'GET')==='GET'){
      let f=files.get(p);if(staleReads>0){staleReads--;f=old;}   // a replica still serving the version before the write
      if(!f)return {ok:false,status:404};return {ok:true,status:200,json:async()=>({encoding:'base64',content:f.toString('base64'),sha:'s'+f.length})};}
    old=files.get(p)||null;files.set(p,Buffer.from(JSON.parse(opts.body).content,'base64'));staleReads=pendingStale;return {ok:true,status:200,json:async()=>({})};};
  let pendingStale=0;
  try{
    const path='data/eai-setups-v1/scorecard/LATEST.json',env={GITHUB_TOKEN:'t',GITHUB_REF:'refs/heads/main'};
    await _store.storeJson(path,{generated_at:'a'},'t','first');
    pendingStale=2;   // the read-back sees the old file twice, then the new one
    const r=await _store.storeJson(path,{generated_at:'b'},'t','second');
    assert.equal(r.unchanged,false);assert.equal(JSON.parse(files.get(path)).generated_at,'b');
    pendingStale=2;   // the scorecard publish also reads back the report and the trades file
    await _gh.publish(env,{generated_at:'c'},Buffer.from('trades'));
    assert.equal(JSON.parse(files.get(path)).generated_at,'c');
    pendingStale=99;  // the write never shows up: still a hard failure
    await assert.rejects(_store.storeJson(path,{generated_at:'d'},'t','third'),/WRITE_READBACK_SHA_MISMATCH/);
  }finally{global.fetch=oldFetch;Object.assign(_store.TIMING,saved);}
});
