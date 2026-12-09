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

test('telegram digest is escaped, labelled and carries the plan',()=>{
  const msg=core.telegramDigest([
    {type:'setup',pair:'BTC',tf:'4h',side:'BUY',kind:'support bounce',level:49871.5,touches:3,entry:50120,stop:49610,targets:[50630,51140,51650]},
    {type:'tp',n:1,pair:'ETH',tf:'1h',side:'SELL',entry:1420,price:1400},
    {type:'stop',pair:'SOL',tf:'1d',side:'BUY',entry:60,price:58,after_tp:1}]);
  assert.match(msg,/BUY SETUP<\/b> <b>BTC · 4H<\/b>/);
  assert.match(msg,/Support bounce at 49,871.50 \(3 touches\)/);
  assert.match(msg,/TP1 50,630.00 · TP2 51,140.00 · TP3 51,650.00/);
  assert.match(msg,/TP1 HIT<\/b> <b>ETH · 1H/);assert.match(msg,/STOP HIT.*\n.*\(after TP1\)/);
  assert.match(msg,/Not a Genesis signal, not advice/);
  assert.ok(msg.length<4096);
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
    assert.match(sent[0].text,/SOL · 4H/);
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
