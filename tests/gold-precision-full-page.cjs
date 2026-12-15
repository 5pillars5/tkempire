'use strict';
// Real full EAI Live Deck, not the component harness. Offline, fixture responses only.
// Run: CHROME_BIN=/usr/bin/chromium node --test --test-concurrency=1 tests/gold-precision-full-page.cjs
// No installs, paid calls, order methods, deployments or writes outside the disposable checkout.
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const {staticServer}=require('./scroll-stability-probe.cjs');
const M=require('../assets/js/eai-gold-precision-v1.js');
const WIDTHS=[320,360,390,430],SECONDS=120,STEP=M.STEP,t=Date.parse('2026-12-08T10:00:00Z');
const candle=(i,o=3700,h=3703,l=3697,c=3700)=>({t:t+i*STEP,T:t+(i+1)*STEP-1,s:'xyz:GOLD',i:'15m',o,h,l,c,v:1});
const prefix=[...Array.from({length:20},(_,i)=>candle(i)),candle(20,3700,3707,3699,3701),candle(21,3701,3702,3698,3699)];
const z=M.makeSetup(prefix,21);
assert.ok(z&&z.side==='SELL','deterministic sweep fixture');
const rows=[...prefix,candle(22,z.entry,z.entry+1,z.entry-1,z.entry),candle(23,z.entry,z.entry+1,z.targets[0]-.1,z.targets[0]),candle(24,z.targets[0],z.targets[0]+1,z.targets[0]-1,z.targets[0])];
assert.equal(M.replay(z,rows.slice(0,-1))[0].hits[0].n,1);
const T=t+24*STEP+10000,sleep=ms=>new Promise(r=>setTimeout(r,ms));
function chromePath(){if(process.env.CHROME_BIN)return process.env.CHROME_BIN;for(const b of ['google-chrome','chromium','chromium-browser'])try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}throw Error('Preinstalled Chromium required');}
async function run(browser,origin,width){
  const ctx=await browser.newContext({viewport:{width,height:Math.round(width*2.05)},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  let page,calls=0,successes=0,failures=0;
  const errors=[],nav=[],missing=[],states=new Set();
  try{
    assert.equal(typeof ctx.routeWebSocket,'function','offline WebSocket routing required');
    await ctx.routeWebSocket('**/*',ws=>ws.close());
    await ctx.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==origin||req.method()!=='GET')return route.abort();
      if(u.pathname==='/api/eai-candles'&&u.searchParams.get('coin')==='GOLD'&&u.searchParams.get('interval')==='15m'){
        assert.equal(u.searchParams.get('provenance'),'tp15-v1','strict shared request');
        calls++;
        if(calls===2){failures++;return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});}
        const now=await page.evaluate(()=>Date.now());successes++;
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_CANDLES',coin:'GOLD',interval:'15m',step_ms:STEP,provenance:'HL_CANDLE_IDENTITY_V1',source_cutoff_ms:now,retrieved_at:new Date(now).toISOString(),candles:rows})});
      }
      if(u.pathname.startsWith('/api/'))return route.abort();
      return route.continue();
    });
    page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    page.on('framenavigated',f=>{if(f===page.mainFrame())nav.push(f.url());});
    page.on('response',r=>{const u=new URL(r.url());if(u.origin===origin&&!u.pathname.startsWith('/api/')&&/\.(?:js|css|html)$/.test(u.pathname)&&r.status()>=400)missing.push(u.pathname+':'+r.status());});
    await page.clock.install({time:T});
    await page.goto(origin+'/eai-live.html',{waitUntil:'domcontentloaded'});
    assert.equal(await page.locator('#zTP').count(),1);assert.ok(await page.locator('#zTP').isDisabled(),'TP disabled on default 5m');assert.ok(await page.locator('#goldReadout').isHidden());
    await page.locator('#chTabs button[data-p="GOLD"]').click();
    await page.locator('#tfTabs button[data-tf="15m"]').click();
    assert.equal(await page.locator('#zTP').textContent(),'Gold TP');assert.equal(await page.locator('#zTP').getAttribute('aria-pressed'),'false');assert.ok(await page.locator('#zSet').isDisabled());
    await page.locator('#zTP').click();
    await page.waitForFunction(()=>document.getElementById('goldStudyE1')?.textContent.includes('TP 1 /4 touches'),null,{timeout:15000});
    assert.match(await page.locator('#chSrc').textContent(),/XAU\/USD spot reference; contract prices/);
    assert.equal(await page.locator('#zTP').getAttribute('aria-pressed'),'true');
    const read=()=>page.evaluate(()=>{
      const root=document.documentElement,el=document.getElementById('scanner'),box=document.getElementById('goldReadout');
      const r=el.getBoundingClientRect(),b=box.getBoundingClientRect();
      return {sw:root.scrollWidth,cw:root.clientWidth,iw:innerWidth,y:scrollY,top:r.top,readHeight:b.height,focus:document.activeElement?.id||document.activeElement?.tagName,visible:!box.hidden,pressed:document.getElementById('zTP').getAttribute('aria-pressed'),state:document.getElementById('goldStudyStatus').textContent,leg:document.getElementById('goldStudyE1').textContent};
    });
    // Park the reader below the full chart, after intentional navigation/toggle changes.
    await page.evaluate(()=>{const e=document.getElementById('scanner');scrollTo({top:scrollY+e.getBoundingClientRect().top-140,behavior:'instant'});});
    await sleep(1500);
    const first=await read(),navBase=nav.length,started=Date.now();
    assert.ok(first.y>200&&first.visible&&first.pressed==='true'&&first.readHeight>0,'reader and enabled overlay present');
    let maxReader=0,maxScroll=0,maxOverflow=0,maxHeight=0,focusChanges=0,samples=0,toTop=false;
    do{
      const a=await read();samples++;
      states.add(a.state);
      maxReader=Math.max(maxReader,Math.abs(a.top-first.top));maxScroll=Math.max(maxScroll,Math.abs(a.y-first.y));
      maxOverflow=Math.max(maxOverflow,a.sw-a.cw,Math.abs(a.iw-a.cw));maxHeight=Math.max(maxHeight,Math.abs(a.readHeight-first.readHeight));
      if(a.focus!==first.focus)focusChanges++;if(a.y<200)toTop=true;
      assert.ok(a.visible&&a.pressed==='true','overlay must remain enabled through refresh/outage');
      if(Date.now()-started<SECONDS*1000)await sleep(500);
    }while(Date.now()-started<SECONDS*1000);
    const elapsed=Date.now()-started,end=await read();
    assert.ok(elapsed>=120000,'real 120-second observation');assert.ok(samples>=30,'meaningful samples');
    assert.ok(calls>=3&&successes>=2&&failures===1,'refresh, outage and recovery exercised');
    assert.ok([...states].some(s=>s.includes('UNAVAILABLE')),'outage visible');
    assert.ok(end.leg.includes('TP 1 /4 touches'),'recovery re-establishes the same confirmed touch');
    assert.equal(nav.length,navBase,'no navigation/reload');
    assert.deepEqual(errors,[],'no page errors');assert.deepEqual(missing,[],'all requested local page assets available');
    assert.ok(maxOverflow<=0,'no overflow: '+maxOverflow);assert.ok(maxReader<=2,'reader moved '+maxReader+'px');
    assert.ok(maxScroll<=2,'scroll moved '+maxScroll+'px');assert.ok(maxHeight<=1,'readout height changed '+maxHeight+'px');
    assert.equal(focusChanges,0);assert.equal(toTop,false);
    await page.locator('#tfTabs button[data-tf="1h"]').click();assert.ok(await page.locator('#goldReadout').isHidden());assert.equal(await page.locator('#zTP').textContent(),'TP');
    await page.locator('#tfTabs button[data-tf="15m"]').click();
    await page.waitForFunction(()=>document.getElementById('goldStudyE1')?.textContent.includes('TP 1 /4 touches'),null,{timeout:15000});
    await page.locator('#chTabs button[data-p="BTC"]').click();assert.ok(await page.locator('#goldReadout').isHidden());assert.equal(await page.locator('#zTP').textContent(),'TP');
    return {width,elapsed,samples,calls,successes,failures,maxReader,maxScroll,maxOverflow,maxHeight,focusChanges,navigations:0};
  }finally{await ctx.close();}
}
test('Gold TP enabled: full EAI page 120-second stability on four mobile widths', {timeout:240000},async()=>{
  const srv=await staticServer(path.resolve(__dirname,'..'));let browser;
  try{
    browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
    const results=await Promise.allSettled(WIDTHS.map(w=>run(browser,srv.origin,w)));
    for(let i=0;i<results.length;i++)console.log(JSON.stringify({width:WIDTHS[i],...results[i].status==='fulfilled'?{pass:true,...results[i].value}:{pass:false,error:String(results[i].reason)}}));
    assert.deepEqual(results.filter(r=>r.status!=='fulfilled').map(r=>String(r.reason)),[]);
  }finally{if(browser)await browser.close();await new Promise(r=>srv.server.close(r));}
});
