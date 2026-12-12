'use strict';
// Deterministic mobile scroll-stability regressions. No network: /api/** is either scripted or refused,
// timers run on page.clock, and a local server serves this repo.
//   SCROLL_WIDTHS  comma list (default 320,360,390,430)   SCROLL_PAGES  comma list (default: all public pages)
//   SCROLL_SECONDS reading + scrolling time per page (default 120)
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const {runOne,staticServer,PUBLIC_PAGES}=require('./scroll-stability-probe.cjs');
const root=path.resolve(__dirname,'..');
const env=process.env,sleep=ms=>new Promise(r=>setTimeout(r,ms));
const WIDTHS=(env.SCROLL_WIDTHS||'320,360,390,430').split(',').map(Number);
const PAGES=env.SCROLL_PAGES?env.SCROLL_PAGES.split(','):PUBLIC_PAGES;
const SECONDS=Number(env.SCROLL_SECONDS||120);
function chromePath(){
  if(env.CHROME_BIN)return env.CHROME_BIN;
  for(const b of ['google-chrome','chromium','chromium-browser']){try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}}
  throw new Error('Chrome required (set CHROME_BIN)');
}
let browser,srv;
test.before(async()=>{srv=await staticServer(root);browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']})});
test.after(async()=>{if(browser)await browser.close();if(srv)srv.server.close()});

// 1. Root cause: nothing may ever make a page wider than the phone, at any moment of its animations.
test('no page ever overflows the phone width while its animations and timers run',async()=>{
  const bad=[];
  for(const p of PAGES)for(const w of WIDTHS){
    const ctx=await browser.newContext({viewport:{width:w,height:Math.round(w*2.05)},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
    await ctx.route('**/*',r=>{const u=new URL(r.request().url());return u.origin===srv.origin&&!u.pathname.startsWith('/api/')?r.continue():r.abort()});
    const pg=await ctx.newPage();await pg.clock.install({time:Date.parse('2026-12-11T20:00:00Z')});
    await pg.goto(srv.origin+p,{waitUntil:'domcontentloaded'});
    let worst=null;
    // CSS animations run on real time: ~7.5 s of real sampling covers a full cycle of the 6 s header light,
    // while page timers advance 8 s (two ticker rotations, a price refresh).
    for(let i=0;i<16;i++){
      await pg.clock.runFor(500);await sleep(450);
      const m=await pg.evaluate(()=>({sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth,iw:innerWidth}));
      if(m.sw>m.cw||m.iw!==m.cw){worst=m;break}
    }
    if(worst)bad.push(`${p} @${w}: scrollWidth ${worst.sw} > ${worst.cw} (innerWidth ${worst.iw})`);
    await ctx.close();
  }
  assert.deepEqual(bad,[],'horizontal overflow makes phones zoom out and lose the reading position');
});

// 2. The header ticker keeps one size while assets and prices of different lengths rotate through it.
test('header ticker and header keep a fixed size through rotations and price changes',async()=>{
  for(const w of WIDTHS){
    const ctx=await browser.newContext({viewport:{width:w,height:Math.round(w*2.05)},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
    let n=0;
    const T=Date.parse('2026-12-11T20:00:00Z');
    await ctx.route('**/*',async r=>{const u=new URL(r.request().url());
      if(u.pathname==='/api/genesis/prices'){n++;const big=n%2===0;const now=await pg.evaluate(()=>Date.now()).catch(()=>T);
        return r.fulfill({status:200,contentType:'application/json',headers:{Date:new Date(now).toUTCString()},body:JSON.stringify({schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_MID',market:'hyperliquid_mainnet_perpetuals',quote_type:'indicative_mid_usd',retrieved_at:new Date(now).toISOString(),prices:big?{BNB:123456.78,SOL:98765.43,APT:0.0123}:{BNB:9.1,SOL:1.2,APT:3.4}})})}
      return u.origin===srv.origin&&!u.pathname.startsWith('/api/')?r.continue():r.abort()});
    const pg=await ctx.newPage();await pg.clock.install({time:T});
    await pg.goto(srv.origin+'/results.html',{waitUntil:'domcontentloaded'});
    await pg.clock.runFor(2000);await sleep(200);
    const sizes=new Set(),heads=new Set();
    for(let i=0;i<24;i++){
      await pg.clock.runFor(1000);await sleep(60);
      const s=await pg.evaluate(()=>{const t=document.querySelector('.tk-ticker'),h=document.querySelector('.empire-global-nav');return t&&h?[Math.round(t.getBoundingClientRect().width*10)/10,Math.round(h.getBoundingClientRect().height*10)/10]:null});
      assert.ok(s,'ticker and header present');sizes.add(s[0]);heads.add(s[1]);
    }
    assert.ok(n>=2,'prices refreshed with different lengths');
    assert.equal(sizes.size,1,`ticker width changed at ${w}px: ${[...sizes]}`);
    assert.equal(heads.size,1,`header height changed at ${w}px: ${[...heads]}`);
    await ctx.close();
  }
});

// 3. Reading still and scrolling, every public page and width, with every background update running.
for(const w of WIDTHS){
  test(`every public page at ${w}px: no navigation, reload, scroll jump or focus theft over ${SECONDS} s`,async()=>{
    const bad=[];
    for(const p of PAGES){
      const r=await runOne(browser,{origin:srv.origin,page:p,width:w,seconds:SECONDS});
      const problems=[];
      if(r.navigations)problems.push('navigations='+r.navigations);
      if(r.reloads)problems.push('reloads='+r.reloads);
      if(r.toTop)problems.push('scroll-to-top='+r.toTop);
      if(r.scrollJumps.length)problems.push('unsolicited scroll jumps='+r.scrollJumps.length+' '+JSON.stringify(r.scrollJumps.slice(0,2)));
      if(Math.abs(r.readDrift)>2)problems.push('reading drift='+r.readDrift);
      if(r.scrollMaxDeviation>2)problems.push('scroll deviation='+r.scrollMaxDeviation);
      if(r.focus.length)problems.push('focus moved to '+r.focus.map(f=>f.target).join(','));
      if(r.visualJumps.length)problems.push('reading position moved on screen '+JSON.stringify(r.visualJumps.slice(0,2)));
      if(problems.length)bad.push(p+': '+problems.join('; '));
    }
    assert.deepEqual(bad,[]);
  });
}

// 3b. Kalshi: snapshots expire after 90 s. Live data showed the whole 60-card list being replaced by a
// one-line "expired" message, collapsing the page under a reader. Silent refresh must keep the reader's
// place; and if refresh fails, expiry must remove quotes without collapsing the page.
// Each refresh reverses the volume ranking (calls%2), the worst case for re-sorting under a reader.
async function kalshiRun(width,refreshOk){
  const T=Date.parse('2026-12-11T20:00:00Z');let calls=0;
  const ctx=await browser.newContext({viewport:{width,height:Math.round(width*2.05)},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  let pg;
  await ctx.route('**/*',async r=>{const u=new URL(r.request().url());
    if(u.pathname==='/api/kalshi-predictions'){calls++;
      if(calls>1&&!refreshOk)return r.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});
      const now=await pg.evaluate(()=>Date.now()).catch(()=>T),cat=u.searchParams.get('category')||'crypto',asset=cat==='crypto'?(u.searchParams.get('asset')||'btc'):null;
      const markets=Array.from({length:60},(_,i)=>({category:cat,series_title:'BTC',series_ticker:'KXBTCD',event_ticker:'KXBTCD-QA',title:'Bitcoin above $'+(90000+i*500)+'?',outcome:'$'+(90000+i*500)+' or above',ticker:'KXBTCD-QA-T'+i,closes_at:new Date(now+6*3600000).toISOString(),yes_bid:.4,yes_ask:.45,last_price:.42,volume_24h_contracts:calls%2?100000-i*1000:1000+i*1000,rules:'Rules'}));
      return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({schema_version:2,status:'ok',source:'Kalshi public market data',category:cat,asset,partial:false,series_sampled:1,execution_enabled:false,snapshot_fetched_at:new Date(now).toISOString(),markets})})}
    return u.origin===srv.origin&&!u.pathname.startsWith('/api/')?r.continue():r.abort()});
  pg=await ctx.newPage();await ctx.addInitScript(()=>{});
  await pg.clock.install({time:T});
  await pg.goto(srv.origin+'/kalshi-predictions.html',{waitUntil:'domcontentloaded'});
  for(let i=0;i<20;i++){await pg.clock.runFor(200);await sleep(20)}
  const n=await pg.evaluate(()=>document.querySelectorAll('#markets article.market').length);
  const target=await pg.evaluate(()=>{const c=document.querySelectorAll('#markets article.market')[30];return Math.round(c.getBoundingClientRect().top+scrollY-200)});
  await pg.evaluate(y=>scrollTo({top:y,behavior:'instant'}),target);
  const y0=await pg.evaluate(()=>scrollY),h0=await pg.evaluate(()=>document.documentElement.scrollHeight);
  const reading=await pg.evaluate(()=>{const el=document.elementFromPoint(innerWidth/2,innerHeight*0.45);const card=el&&el.closest('article.market');const lt=e=>{let y=0;for(let x=e;x;x=x.offsetParent)y+=x.offsetTop;return Math.round(y-scrollY)};return card?{t:card.querySelector('h3').textContent,top:lt(card)}:null});
  let minH=h0,maxMove=0,toTop=false;
  for(let t=0;t<200000;t+=500){await pg.clock.runFor(500);await sleep(6);
    const m=await pg.evaluate(()=>[scrollY,document.documentElement.scrollHeight]);minH=Math.min(minH,m[1]);maxMove=Math.max(maxMove,Math.abs(m[0]-y0));if(m[0]<200)toTop=true}
  const end=await pg.evaluate(t=>{const card=[...document.querySelectorAll('#markets article.market')].find(c=>c.querySelector('h3').textContent===t);
    const lt=e=>{let y=0;for(let x=e;x;x=x.offsetParent)y+=x.offsetTop;return Math.round(y-scrollY)};
    return {cards:document.querySelectorAll('#markets article.market').length,status:document.getElementById('feedStatus').textContent,readingTop:card?lt(card):null,hidden:document.querySelectorAll('#markets article.market.eg-hide').length,inView:[...document.querySelectorAll('#markets article.market')].filter(c=>{const r=c.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight}).filter(c=>c.classList.contains('eg-hide')).length}},reading&&reading.t);
  await ctx.close();return {n,calls,y0,h0,minH,maxMove,toTop,end,reading};
}
test('Kalshi: silent refresh keeps the reader in place across expiry windows',async()=>{
  for(const w of WIDTHS){const r=await kalshiRun(w,true);
    assert.equal(r.n,60,'60 cards rendered');assert.ok(r.calls>=3,`refreshed in the background (${r.calls} calls)`);
    assert.equal(r.toTop,false);assert.ok(r.maxMove<=2,`reader moved ${r.maxMove}px at ${w}px`);
    assert.ok(r.minH>=r.h0-2,`page never shrank (${r.h0} -> ${r.minH})`);assert.equal(r.end.cards,60);assert.doesNotMatch(r.end.status,/expired/i);
    assert.ok(r.reading,'a market card is under the reader');
    assert.equal(r.end.readingTop,r.reading.top,`the market being read (${r.reading.t}) stayed in place although the ranking reversed`);
    assert.equal(r.end.inView,0,'cards re-rendered on screen are not hidden for an entrance animation (no refresh flicker)')}
});
test('Kalshi: if refresh fails, expiry removes quotes but never collapses the page',async()=>{
  for(const w of WIDTHS){const r=await kalshiRun(w,false);
    assert.equal(r.end.cards,0,'expired quotes are not shown');assert.match(r.end.status,/expired/i);
    assert.equal(r.toTop,false,'no jump to the top');assert.ok(r.maxMove<=2,`reader moved ${r.maxMove}px at ${w}px`);
    assert.ok(r.minH>=r.h0-100,`page height held, no collapse (${r.h0} -> ${r.minH})`)}  // a status line may shorten; the list keeps its height
});

// 3c. Dashboard: live data showed the "brain feed" growing by one line every 5 s (a matcher that never
// matched the line it wrote) and being wiped every 30 s, shifting everything below it.
test('Dashboard brain feed keeps a fixed set of lines and a stable height with live updates',async()=>{
  const T=Date.parse('2026-12-11T20:00:00Z');
  const ctx=await browser.newContext({viewport:{width:390,height:800},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  let pg,k=0;
  await ctx.route('**/*',async r=>{const u=new URL(r.request().url());
    if(u.pathname==='/api/genesis/status'){k++;const now=await pg.evaluate(()=>Date.now()).catch(()=>T);
      return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({schema_version:1,status:'paper_validation',source:'GENESIS_PAPER_AGGREGATE',updated_at:new Date(now).toISOString(),engine:{mode:'paper',running:true},performance:{trades:185+k,wins:107,losses:78+k,win_rate:57.8,total_pnl:12.5},positions:{open:2}})})}
    if(u.pathname==='/api/health')return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({status:'ok',engine:{regime:k%2?'BULL':'RANGE'}})});
    return u.origin===srv.origin&&!u.pathname.startsWith('/api/')?r.continue():r.abort()});
  pg=await ctx.newPage();await pg.clock.install({time:T});
  await pg.goto(srv.origin+'/dashboard.html',{waitUntil:'load'});
  const sample=()=>pg.evaluate(()=>{const b=document.getElementById('v3BrainFeed');return b?{lines:b.querySelectorAll('.v3-brain-line').length,h:Math.round(b.getBoundingClientRect().height)}:null});
  for(let i=0;i<80;i++){await pg.clock.runFor(250);await sleep(15)}   // first fills (20 s)
  const first=await sample();assert.ok(first&&first.lines>=1,'feed filled: '+JSON.stringify(first));
  const seen=[];
  for(let i=0;i<120;i++){await pg.clock.runFor(1000);await sleep(15);seen.push(await sample())}  // 2 more minutes
  assert.ok(k>=5,'status refreshed '+k+' times');
  assert.deepEqual([...new Set(seen.map(x=>x.lines))],[first.lines],'line count constant');
  assert.deepEqual([...new Set(seen.map(x=>x.h))],[first.h],'feed height constant');
  await ctx.close();
});

// 4. A service-worker upgrade while a tab is open never reloads or moves it.
test('service worker upgrade activates without reloading or scrolling the open tab',async()=>{
  const real=fs.readFileSync(path.join(root,'sw.js'),'utf8');
  let version=real;
  const server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://x');
    if(u.pathname==='/sw.js'){res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store'});res.end(version);return}
    if(u.pathname==='/sw-host.html'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>sw</title></head><body><div style="height:4000px;background:linear-gradient(#000,#333)">reading</div><script>navigator.serviceWorker.register("/sw.js");</script></body></html>');return}
    const f=path.resolve(root,'.'+decodeURIComponent(u.pathname));
    if(!f.startsWith(root+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.writeHead(404);res.end();return}
    res.writeHead(200);fs.createReadStream(f).pipe(res);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://localhost:'+server.address().port; // localhost is a secure context for service workers
  const ctx=await browser.newContext({viewport:{width:390,height:800},isMobile:true,hasTouch:true});
  await ctx.route('**/*',r=>{const u=new URL(r.request().url());return u.origin===origin?r.continue():r.abort()});
  try{
    const pg=await ctx.newPage();
    const navs=[];pg.on('framenavigated',f=>{if(f===pg.mainFrame())navs.push(f.url())});
    await pg.goto(origin+'/sw-host.html');
    await pg.evaluate(()=>navigator.serviceWorker.ready);
    await pg.reload(); // now controlled by the first worker
    await pg.evaluate(()=>navigator.serviceWorker.ready);
    assert.ok(await pg.evaluate(()=>!!navigator.serviceWorker.controller),'page controlled by the first worker');
    const navBase=navs.length;
    await pg.evaluate(()=>{scrollTo({top:1500,behavior:'instant'});window.__marker='still-here';window.__changes=0;navigator.serviceWorker.addEventListener('controllerchange',()=>window.__changes++)});
    // publish a different worker: older cache name so its activation deletes the previous cache
    version=real.replace(/const CACHE = 'tkempire-v\d+';/,"const CACHE = 'tkempire-v999';");
    assert.notEqual(version,real,'worker bytes changed');
    await pg.evaluate(async()=>{const reg=await navigator.serviceWorker.getRegistration();await reg.update()});
    await pg.waitForFunction(()=>window.__changes>0,null,{timeout:15000});
    await sleep(1500);
    assert.equal(navs.length,navBase,'no navigation or reload of the open tab');
    assert.deepEqual(await pg.evaluate(()=>[window.__marker,Math.round(scrollY)]),['still-here',1500],'same document, same reading position');
    assert.match(await pg.evaluate(async()=>{const r=await fetch('/sw.js',{cache:'no-store'});return r.text()}),/tkempire-v999/);
  }finally{await ctx.close();server.close()}
});
