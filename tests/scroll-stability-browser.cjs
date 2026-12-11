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
      if(problems.length)bad.push(p+': '+problems.join('; '));
    }
    assert.deepEqual(bad,[]);
  });
}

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
