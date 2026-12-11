'use strict';
// Deterministic browser regression tests for /home/index.html market and Genesis integrity.
// Mocks: WebSocket (scripted), every /api/** response (scripted, optionally delayed), the page
// clock (page.clock), and prefers-reduced-motion. No network access is needed or allowed.
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const T0=Date.parse('2026-12-11T18:00:00Z');

function chromePath(){
  if(process.env.CHROME_BIN)return process.env.CHROME_BIN;
  for(const bin of ['google-chrome','chromium','chromium-browser']){try{return execFileSync('which',[bin],{encoding:'utf8'}).trim()}catch{}}
  throw new Error('Chrome required (set CHROME_BIN)');
}

let server,origin,browser;
test.before(async()=>{
  server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://localhost'),p=path.resolve(root,'.'+decodeURIComponent(u.pathname));
    if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile()){res.writeHead(404);res.end();return;}
    res.setHeader('Content-Type',mime[path.extname(p)]||'application/octet-stream');fs.createReadStream(p).pipe(res);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
});
test.after(async()=>{if(browser)await browser.close();if(server)server.close();});

// ---------- scripted backend ----------
const MARKS={BTC:[47000,46000],ETH:[1450,1440],SOL:[57,58]};
function market(now,over={}){
  const assets={};for(const [k,[mark,prev]] of Object.entries(MARKS))assets[k]={mark,prev_day:prev,day_volume_usd:1,funding_hourly:0,open_interest_usd:1};
  return {status:'ok',source:'HYPERLIQUID_PERP_CONTEXT',market:'hyperliquid_mainnet_perpetuals',retrieved_at:new Date(now).toISOString(),assets,unavailable:[],...over};
}
function genesisBody(now,over={}){
  return {schema_version:1,source:'GENESIS_PAPER_AGGREGATE',updated_at:new Date(now).toISOString(),engine:{mode:'paper',running:true},performance:{trades:10,wins:6,losses:4,win_rate:60},...over};
}

async function openHome({reducedMotion='no-preference',market:mk}={}){
  const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion,serviceWorkers:'block'});
  const page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const api={calls:{},market:mk||(now=>({status:200,body:market(now)})),genesis:now=>({status:200,body:genesisBody(now)}),hold:null};
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const p=url.pathname;api.calls[p]=(api.calls[p]||0)+1;
    const now=await page.evaluate(()=>Date.now()).catch(()=>T0);
    let r;
    if(p==='/api/eai-market'){
      if(api.hold){const h=api.hold;api.hold=null;r=api.market(now);await h.promise;r=h.response||r;}
      else r=api.market(now);
    }else if(p==='/api/genesis/status')r=api.genesis(now);
    else if(p==='/api/genesis/signals')r={status:200,body:{schema_version:1,status:'ok',generated_at:new Date(now).toISOString(),signals:[]}};
    else r={status:503,body:{status:'unavailable'}};
    return route.fulfill({status:r.status,contentType:'application/json',body:JSON.stringify(r.body)});
  });
  await context.addInitScript(()=>{
    window.__ws=[];
    class FakeWS{
      constructor(url){this.url=url;this.readyState=0;this.sent=[];this.closed=false;window.__ws.push(this);}
      send(d){this.sent.push(d)}
      close(){this.closed=true;this.readyState=3}
    }
    FakeWS.CONNECTING=0;FakeWS.OPEN=1;FakeWS.CLOSING=2;FakeWS.CLOSED=3;
    window.WebSocket=FakeWS;
    window.__wsOpen=i=>{const s=window.__ws[i];s.readyState=1;s.onopen&&s.onopen({})};
    window.__wsMids=(i,mids)=>{const s=window.__ws[i];s.onmessage&&s.onmessage({data:JSON.stringify({channel:'allMids',data:{mids}})})};
    window.__wsRaw=(i,raw)=>{const s=window.__ws[i];s.onmessage&&s.onmessage({data:raw})};
    window.__wsClose=i=>{const s=window.__ws[i];s.readyState=3;s.onclose&&s.onclose({})};
    window.__wsError=i=>{const s=window.__ws[i];s.onerror&&s.onerror({})};
  });
  await page.clock.install({time:T0});
  await page.goto(origin+'/home/index.html');
  const h={page,context,api,errors,
    async tick(ms){await page.clock.runFor(ms);await sleep(15);},
    async until(fn,arg,label='condition'){
      for(let i=0;i<150;i++){if(await page.evaluate(fn,arg))return;await page.clock.runFor(5);await sleep(20);}
      throw new Error('timed out waiting for '+label+': '+JSON.stringify(await h.snap()));
    },
    snap:()=>page.evaluate(()=>({
      state:document.getElementById('src').dataset.state,src:document.getElementById('src').textContent,
      cards:Object.fromEntries(['BTC','ETH','SOL'].map(k=>[k,{src:document.getElementById('tk-'+k).dataset.src,px:document.getElementById('px-'+k).textContent}])),
      ws:window.__ws.map(s=>({closed:s.closed,sent:s.sent.length})),
      wr:document.getElementById('wr').textContent,arc:document.getElementById('arc').style.strokeDashoffset,
      nT:document.getElementById('nT').textContent,gstamp:document.getElementById('gstamp').textContent
    })),
    calls:p=>api.calls[p]||0,
    close:()=>context.close()};
  await h.until(()=>window.__ws.length===1,null,'first socket');
  return h;
}
const MIDS={BTC:'47100',ETH:'1451',SOL:'57.5'};

test('initial validated poll shows polled marks before any stream data',async()=>{
  const h=await openHome();
  try{
    await h.until(()=>document.getElementById('src').dataset.state==='polled',null,'polled state');
    const s=await h.snap();
    assert.equal(s.cards.BTC.src,'poll');assert.equal(s.cards.BTC.px,'47,000');
    assert.match(s.src,/^Polled: .*mark prices/);
    assert.ok(!/Live/.test(s.src));
    assert.deepEqual(h.errors,[]);
  }finally{await h.close()}
});

test('stream ticks take over per asset; a missing asset stays polled and the label says mixed',async()=>{
  const h=await openHome();
  try{
    await h.until(()=>document.getElementById('src').dataset.state==='polled');
    await h.page.evaluate(()=>{__wsOpen(0);__wsMids(0,{BTC:'47100',ETH:'1451'})});
    await h.until(()=>document.getElementById('src').dataset.state==='mixed',null,'mixed');
    let s=await h.snap();
    assert.equal(s.cards.BTC.src,'ws');assert.equal(s.cards.BTC.px,'47,100');assert.equal(s.cards.SOL.src,'poll');
    assert.equal(JSON.parse((await h.page.evaluate(()=>__ws[0].sent))[0]).subscription.type,'allMids');
    await h.page.evaluate(m=>__wsMids(0,m),MIDS);
    await h.until(()=>document.getElementById('src').dataset.state==='live',null,'live');
    s=await h.snap();assert.match(s.src,/^Live: .*mid prices, streaming/);
    // a valid poll while the stream is fresh never overrides the streamed price
    h.api.market=now=>({status:200,body:market(now,{assets:{BTC:{mark:40000,prev_day:46000}}})});
    for(let i=0;i<13;i++){await h.page.evaluate(m=>__wsMids(0,m),MIDS);await h.tick(5000);}
    await h.until(()=>true);s=await h.snap();
    assert.equal(s.cards.BTC.px,'47,100');assert.equal(s.cards.BTC.src,'ws');
  }finally{await h.close()}
});

test('a silent open socket is treated as down: immediate poll, polled fallback, one reconnect',async()=>{
  const h=await openHome();
  try{
    await h.page.evaluate(m=>{__wsOpen(0);__wsMids(0,m)},MIDS);
    await h.until(()=>document.getElementById('src').dataset.state==='live');
    const before=h.calls('/api/eai-market');
    await h.tick(11000); // > WS_SILENT with no messages
    await h.until(()=>__ws[0].closed,null,'silent socket closed');
    await h.until((b)=>true);assert.ok(h.calls('/api/eai-market')>before,'polled immediately on silence');
    await h.tick(5000); // stream ticks are now > WS_FRESH old; polled marks take over
    await h.until(()=>document.getElementById('src').dataset.state==='polled',null,'polled after silence');
    const s=await h.snap();assert.equal(s.cards.BTC.px,'47,000');
    assert.equal(s.ws.length,2,'exactly one reconnect');
    // the obsolete socket cannot change anything
    await h.page.evaluate(()=>__wsMids(0,{BTC:'1'}));await h.tick(50);
    assert.equal((await h.snap()).cards.BTC.px,'47,000');
  }finally{await h.close()}
});

test('close and error on the same socket schedule a single reconnect and poll at once',async()=>{
  const h=await openHome();
  try{
    await h.page.evaluate(m=>{__wsOpen(0);__wsMids(0,m)},MIDS);
    await h.until(()=>document.getElementById('src').dataset.state==='live');
    const before=h.calls('/api/eai-market');
    await h.page.evaluate(()=>{__wsError(0);__wsClose(0);__wsError(0)});
    await h.until(()=>true);await h.tick(20);
    assert.equal(h.calls('/api/eai-market'),before+1,'one immediate poll');
    await h.tick(1000); // first backoff
    await h.until(()=>__ws.length===2,null,'reconnected');
    await h.tick(5000);
    assert.equal((await h.snap()).ws.length,2,'no duplicate reconnect timers');
    // the new socket works normally
    await h.page.evaluate(m=>{__wsOpen(1);__wsMids(1,{...m,BTC:'47200'})},MIDS);
    await h.until(()=>document.getElementById('px-BTC').textContent==='47,200',null,'new socket price');
  }finally{await h.close()}
});

test('a delayed older poll response cannot overwrite a newer one',async()=>{
  const h=await openHome();
  try{
    await h.until(()=>document.getElementById('src').dataset.state==='polled');
    let release;const hold={promise:new Promise(r=>release=r)};
    // poll A: captured at T, held; its body is computed now (older retrieved_at)
    const tA=await h.page.evaluate(()=>Date.now());
    hold.response={status:200,body:market(tA,{assets:{BTC:{mark:41000,prev_day:46000}}})};
    h.api.hold=hold;
    const n=await h.page.evaluate(()=>__ws.length);
    await h.page.evaluate(i=>__wsError(i),n-1); // poll A starts and hangs
    await h.until(i=>__ws.length>i,n,'reconnect');
    h.api.market=now=>({status:200,body:market(now+1000,{assets:{BTC:{mark:48000,prev_day:46000}}})});
    await h.page.evaluate(i=>__wsClose(i),n); // poll B answers at once with a newer snapshot
    await h.until(()=>document.getElementById('px-BTC').textContent==='48,000',null,'poll B applied');
    release();await h.tick(30);await sleep(100);await h.tick(30);
    assert.equal((await h.snap()).cards.BTC.px,'48,000','late poll A ignored');
  }finally{await h.close()}
});

test('malformed stream and poll data are rejected',async()=>{
  const h=await openHome({market:now=>({status:200,body:market(now,{source:'SOMETHING_ELSE'})})});
  try{
    await h.tick(3000);
    let s=await h.snap();assert.equal(s.cards.BTC.px,'—','wrong source never applied');
    assert.equal(s.state,'offline');
    h.api.market=now=>({status:200,body:market(now-10*60000)});
    await h.page.evaluate(()=>__wsClose(__ws.length-1));await h.tick(50);await h.until(()=>true);
    assert.equal((await h.snap()).cards.BTC.px,'—','stale retrieved_at never applied');
    h.api.market=now=>({status:200,body:market(now,{assets:{BTC:{mark:-5,prev_day:46000},ETH:{mark:'NaN',prev_day:1},SOL:{mark:57,prev_day:58}},unavailable:['SOL']})});
    const n1=await h.page.evaluate(()=>__ws.length);await h.tick(2000);await h.until(i=>__ws.length>i,n1);
    await h.page.evaluate(()=>__wsClose(__ws.length-1));await h.tick(50);await h.until(()=>true);
    s=await h.snap();assert.equal(s.cards.BTC.px,'—');assert.equal(s.cards.ETH.px,'—');assert.equal(s.cards.SOL.px,'—','unavailable asset skipped');
    const n2=await h.page.evaluate(()=>__ws.length);await h.tick(4000);await h.until(i=>__ws.length>i,n2);
    await h.page.evaluate(()=>{const i=__ws.length-1;__wsOpen(i);__wsRaw(i,'not json');__wsRaw(i,JSON.stringify({channel:'trades',data:{}}));__wsMids(i,{BTC:'abc',ETH:'-3',SOL:'Infinity'})});
    await h.tick(50);
    s=await h.snap();assert.deepEqual([s.cards.BTC.px,s.cards.ETH.px,s.cards.SOL.px],['—','—','—']);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close()}
});

test('complete outage: offline when nothing ever loaded, stale (never live) after data ages out',async()=>{
  const h=await openHome();
  try{
    await h.until(()=>document.getElementById('src').dataset.state==='polled');
    await h.page.evaluate(m=>{__wsOpen(0);__wsMids(0,m)},MIDS);
    await h.until(()=>document.getElementById('src').dataset.state==='live');
    h.api.market=()=>({status:503,body:{status:'market_data_unavailable'}});
    await h.page.evaluate(()=>__wsError(0));
    await h.tick(16000);
    let s=await h.snap();
    assert.equal(s.state,'stale');assert.equal(s.cards.BTC.src,'stale');assert.match(s.src,/stale/i);assert.ok(!/Live|Polled/.test(s.src));
    assert.equal(s.cards.BTC.px,'47,100','last value kept but marked stale');
  }finally{await h.close()}
  const g=await openHome({market:()=>({status:503,body:{}})});
  try{
    await g.page.evaluate(()=>__wsError(0));
    await g.tick(3000);
    const s=await g.snap();assert.equal(s.state,'offline');assert.match(s.src,/offline/i);
  }finally{await g.close()}
});

test('Genesis: stale snapshot fully invalidates; the identical rate then restores text and ring',async()=>{
  const h=await openHome();
  try{
    await h.until(()=>document.getElementById('wr').textContent==='60.0%',null,'win rate shown');
    let s=await h.snap();assert.equal(Number(s.arc).toFixed(1),(553*0.4).toFixed(1));assert.equal(s.nT,'10');
    h.api.genesis=now=>({status:200,body:genesisBody(now-10*60000)}); // stale updated_at
    await h.tick(30000);
    await h.until(()=>document.getElementById('wr').textContent==='—',null,'invalidated');
    s=await h.snap();
    assert.equal(s.arc,'553');assert.equal(s.nT,'—');assert.match(s.gstamp,/unavailable/i);
    assert.equal(await h.page.evaluate(()=>['nT','nW','nL','wr'].some(id=>'v' in document.getElementById(id).dataset)),false,'counter datasets cleared');
    h.api.genesis=now=>({status:200,body:genesisBody(now)}); // same 60% again
    await h.tick(30000);
    await h.until(()=>document.getElementById('wr').textContent==='60.0%',null,'identical rate restored');
    s=await h.snap();assert.equal(Number(s.arc).toFixed(1),(553*0.4).toFixed(1));assert.match(s.gstamp,/Ledger snapshot/);
    // invalidation in the middle of an animation cancels it: no stale frame writes afterwards
    h.api.genesis=now=>({status:200,body:genesisBody(now,{performance:{trades:20,wins:15,losses:5,win_rate:75}})});
    await h.tick(30000);await h.tick(100);
    h.api.genesis=now=>({status:200,body:genesisBody(now,{engine:{mode:'live',running:true}})}); // not paper: rejected
    await h.tick(30000);await h.tick(2000);
    s=await h.snap();assert.equal(s.wr,'—');assert.equal(s.nT,'—');assert.equal(s.arc,'553');
  }finally{await h.close()}
});

test('reduced motion: title visible, % suffix kept, no grid allocation; preference can change live',async()=>{
  const h=await openHome({reducedMotion:'reduce'});
  try{
    const op=await h.page.evaluate(()=>[...document.querySelectorAll('h1 .ch')].map(c=>getComputedStyle(c).opacity));
    assert.ok(op.length===8&&op.every(o=>o==='1'),'every title letter visible: '+op.join(','));
    await h.until(()=>document.getElementById('wr').textContent==='60.0%',null,'percent in reduced motion');
    await h.until(()=>typeof window.empireGridStats==='function',null,'grid loaded');
    await h.page.evaluate(()=>{empireGridPoke(100,100,'gold',5);empireGridSpawn(50,50,'cy',4)});
    assert.deepEqual(await h.page.evaluate(()=>empireGridStats()),{cycles:0,ripples:0,running:false});
    // switch motion on, then off again mid-animation
    await h.page.emulateMedia({reducedMotion:'no-preference'});
    await h.until(()=>empireGridStats().cycles>0&&empireGridStats().running,null,'cycles start when motion is allowed');
    h.api.genesis=now=>({status:200,body:genesisBody(now,{performance:{trades:20,wins:15,losses:5,win_rate:75}})});
    await h.tick(30000);
    await h.until(()=>{const t=document.getElementById('wr').textContent;return t!=='60.0%'&&t!=='75.0%'},null,'win-rate animation in progress');
    await h.page.emulateMedia({reducedMotion:'reduce'});
    await h.until(()=>!empireGridStats().running,null,'grid stopped');
    const s=await h.snap();assert.equal(s.wr,'75.0%','animation finished immediately with suffix');assert.equal(s.nT,'20');
    assert.deepEqual(await h.page.evaluate(()=>empireGridStats()),{cycles:0,ripples:0,running:false});
    const op2=await h.page.evaluate(()=>[...document.querySelectorAll('h1 .ch')].every(c=>getComputedStyle(c).opacity==='1'));
    assert.ok(op2);
    // viewport changes are safe in either mode
    await h.page.setViewportSize({width:1200,height:700});await h.tick(300);
    await h.page.setViewportSize({width:320,height:560});await h.tick(300);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close()}
});

test('with motion allowed the title animates in and ends fully visible',async()=>{
  const h=await openHome();
  try{
    await sleep(1800); // CSS animations run on real time, not the page clock
    const op=await h.page.evaluate(()=>[...document.querySelectorAll('h1 .ch')].every(c=>getComputedStyle(c).opacity==='1'));
    assert.ok(op);
  }finally{await h.close()}
});

test('home page ships no replayed or embedded price data',()=>{
  const html=fs.readFileSync(path.join(root,'home/index.html'),'utf8');
  assert.doesNotMatch(html,/TK_SNAPSHOT|replay/i);
  assert.doesNotMatch(html,/"(BTC|ETH|SOL)":\s*\[\s*\d/);
});
