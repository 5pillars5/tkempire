'use strict';
// Replay the actual CI report into the real scorecard markup and script in Chromium.
// No external requests, no trades and no production writes.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process'),{chromium}=require('playwright-core');
const root=path.resolve(__dirname,'..'),mark='EAI_PREVIEW_REPORT=';
const line=fs.readFileSync(process.argv[2],'utf8').split('\n').find(l=>l.startsWith(mark));
assert.ok(line,'Missing generated report');
const report=JSON.parse(line.slice(mark.length));
const api=require('../api/eai-scorecard.js');
assert.ok(api.valid(report,{preview:true,sha:process.env.EAI_PREVIEW_HEAD||report.preview_head}),'Report integrity');
const html=fs.readFileSync(path.join(root,'eai-live.html'),'utf8').replace(/<script\b[\s\S]*?<\/script>/gi,'');
const script=fs.readFileSync(path.join(root,'assets/js/eai-scorecard-panel.js'),'utf8');
const origin='https://eai-scorecard.test';
const pct=n=>Number.isFinite(n)?n.toLocaleString('en-US',{minimumFractionDigits:1,maximumFractionDigits:1})+'%':'—';
async function main(){
 let chrome;for(const bin of ['google-chrome','chromium','chromium-browser'])try{chrome=execFileSync('which',[bin],{encoding:'utf8'}).trim();break}catch{}
 assert.ok(chrome,'Chrome required');
 const browser=await chromium.launch({headless:true,executablePath:chrome,args:['--no-sandbox','--disable-dev-shm-usage']});
 try{
  for(const width of [1440,390]){
   const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'});
   const errors=[];page.on('pageerror',e=>errors.push(e.message));let unavailable=false;
   await page.route('**/*',async route=>{
    const u=new URL(route.request().url());
    if(u.origin===origin&&u.pathname==='/eai-live.html')return route.fulfill({contentType:'text/html',body:html});
    if(u.origin===origin&&u.pathname==='/api/eai-scorecard')return route.fulfill({status:unavailable?503:200,contentType:'application/json',body:JSON.stringify(unavailable?{status:'scorecard_not_published'}:{...report,status:'ok',preview:true,stale:false})});
    return route.abort();
   });
   await page.goto(origin+'/eai-live.html',{waitUntil:'domcontentloaded'});
   assert.equal(await page.locator('#epGrid').isVisible(),false,'initially hidden');
   await page.addScriptTag({content:script});
   await page.waitForFunction(()=>!document.getElementById('epGrid').hidden);
   assert.equal(await page.locator('#epLive .eprate').textContent(),pct(report.live.display.scopes.all.win_rate_pct));
   assert.equal(await page.locator('#epBack .eprate').textContent(),pct(report.backtest.display.scopes.all.win_rate_pct));
   assert.match(await page.locator('#epMeta').textContent(),/Preview snapshot/);
   if(report.coinbase_spot)assert.match(await page.locator('#epCost').textContent(),/At Coinbase spot fees \(0\.75% each way\)/);
   const grade='grade:plus';
   if(report.backtest.display.scopes[grade]){
    await page.selectOption('#epScope',grade);
    assert.equal(await page.locator('#epBack .eprate').textContent(),pct(report.backtest.display.scopes[grade].win_rate_pct));
   }
   await page.evaluate(()=>{for(const [id,key,value] of [['chTabs','p','BTC'],['tfTabs','tf','1h']]){const el=document.getElementById(id);const b=document.createElement('button');b.dataset[key]=value;b.setAttribute('aria-pressed','true');el.replaceChildren(b);}document.getElementById('chTitle').textContent='BTC · 1H'});
   await page.selectOption('#epScope','current');
   const btc=report.backtest.display.scopes['chart:BTC|1h'];
   if(btc)assert.equal(await page.locator('#epBack .eprate').textContent(),pct(btc.win_rate_pct));
   await page.evaluate(()=>{document.querySelector('#chTabs button').dataset.p='GOLD';document.getElementById('chTitle').textContent='GOLD · 1H'});
   await page.waitForFunction(()=>document.getElementById('epBack').textContent.includes('No qualifying sample'));
   assert.match(await page.locator('#epLive').textContent(),/No qualifying sample/);
   await page.selectOption('#epScope','all');
   assert.equal(await page.locator('#epGrid').isVisible(),true);
   assert.ok(await page.locator('#eaiPerf').evaluate(el=>el.scrollWidth<=el.clientWidth+2),'panel overflows');
   const columns=await page.locator('#epGrid').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length);
   assert.equal(columns,width<=580?1:2);
   unavailable=true;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
   await page.waitForFunction(()=>document.getElementById('epGrid').hidden);
   assert.equal(await page.locator('#epGrid').isVisible(),false,'stale values must not remain visible');
   assert.match(await page.locator('#epMeta').textContent(),/Awaiting first/);
   assert.deepEqual(errors,[]);
   console.log('EAI_SCORECARD_BROWSER=PASS width='+width+' populated/current/grade/unsupported/unavailable/responsive');
   await page.close();
  }
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
