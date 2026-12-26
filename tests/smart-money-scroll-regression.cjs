'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const {staticServer}=require('./scroll-stability-probe.cjs');
const {execFileSync}=require('node:child_process');
function chromePath(){for(const b of ['google-chrome','chromium','chromium-browser']){try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}}throw Error('Chrome required');}
const path=require('node:path');
for(const width of (process.env.SCROLL_WIDTHS||'320,360,390,430').split(',').map(Number))test('wallet reading position through delayed 60 s outage/recovery at '+width,async()=>{
 const srv=await staticServer(path.resolve(__dirname,'..'));
 let browser,ctx;
 try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
  ctx=await browser.newContext({viewport:{width,height:Math.round(width*2.05)},isMobile:true,hasTouch:true,deviceScaleFactor:3,serviceWorkers:'block'});
  const page=await ctx.newPage();let calls=0,release;
  await ctx.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/api/smart-money-watch'&&u.searchParams.get('view')==='board'){
    const n=++calls;
    if(n>1)await new Promise(resolve=>{release=resolve});
    const bad=n<3;
    return route.fulfill({status:bad?503:200,contentType:'application/json',body:JSON.stringify(bad?{status:'unavailable'}:{status:'ok',fetched_at:'2026-12-26T16:00:00Z',rows:[]})});
   }
   return u.origin===srv.origin&&!u.pathname.startsWith('/api/')?route.continue():route.abort();
  });
  await page.clock.install();await page.goto(srv.origin+'/smart-money.html');
  await page.waitForFunction(()=>document.querySelector('#boardStatus')?.textContent.includes('unavailable'));
  const measure=()=>page.evaluate(()=>{const input=document.querySelector('#walletInput'),status=document.querySelector('#boardStatus');return {top:input.getBoundingClientRect().top,y:scrollY,status:status.getBoundingClientRect().height,overflow:status.scrollHeight-status.clientHeight,active:document.activeElement.id,login:input.value};});
  await page.evaluate(()=>{const input=document.querySelector('#walletInput');input.value='0x'+'a'.repeat(40);scrollTo(0,input.getBoundingClientRect().top+scrollY-innerHeight*.4)});
  await page.clock.runFor(100);const before=await measure();
  const stable=async()=>{const after=await measure();assert.ok(Math.abs(after.top-before.top)<=2,JSON.stringify({width,before,after}));assert.equal(after.status,before.status);assert.ok(after.overflow<=1);assert.equal(after.login,before.login);assert.equal(after.active,before.active)};
  for(let target=2;target<=3;target++){
   await page.clock.runFor(60000);for(let i=0;i<100&&calls<target;i++)await new Promise(r=>setTimeout(r,20));assert.equal(calls,target);await stable();release();
   await page.waitForFunction(t=>!document.querySelector('#refresh').disabled&&document.querySelector('#boardStatus').textContent.includes(t),target===2?'unavailable':'No leaderboard rows');
   await page.clock.runFor(300);await stable();
  }
  assert.equal(await page.locator('#totalWallets').innerText(),'0');
 }finally{if(ctx)await ctx.close();if(browser)await browser.close();await new Promise(resolve=>srv.server.close(resolve));}
});
