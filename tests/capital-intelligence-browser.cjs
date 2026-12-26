'use strict';
// Actual archive bundle -> production-shaped handler -> browser; no external browser requests.
const test=require('node:test'),a=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),C=require('../lib/capital-intelligence-core'),P=require('../lib/capital-publication');
const bundle=JSON.parse(fs.readFileSync(process.env.CAPITAL_TEST_BUNDLE,'utf8'));
const now=new Date().toISOString(),p=P.verify(bundle,now);a.equal(p.status,'ok');
const handle=require('../api/capital-flow').createHandler({env:{CAPITAL_PUBLICATION_ENABLED:'true'},readBundle:()=>bundle,clock:()=>now});
const types={'.html':'text/html','.js':'application/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2'};
let server,browser,origin;
test.before(async()=>{
 server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(u.pathname==='/api/capital-flow'){res.status=n=>{res.statusCode=n;return res;};res.json=j=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(j));};return handle(req,res);}
  const f=path.resolve(root,'.'+u.pathname);
  if(!f.startsWith(root+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.statusCode=404;return res.end();}
  res.setHeader('Content-Type',types[path.extname(f)]||'application/octet-stream');fs.createReadStream(f).pipe(res);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
 let executablePath=process.env.CHROME_BIN;
 if(!executablePath)for(const b of ['google-chrome','chromium','chromium-browser']){try{executablePath=execFileSync('which',[b],{encoding:'utf8'}).trim();break;}catch{}}
 a.ok(executablePath,'Chrome required');browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
});
test.after(async()=>{if(browser)await browser.close();if(server)await new Promise(resolve=>server.close(resolve));});
for(const width of [320,390,1440])test('verified data, menu, direct sources and stable scroll at '+width,async()=>{
 const context=await browser.newContext({viewport:{width,height:width===1440?900:720},reducedMotion:'reduce'});
 try{
 const page=await context.newPage();await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 await page.goto(origin+'/capital-flow.html');await page.waitForFunction(()=>document.querySelectorAll('#observations article').length===4);
 a.equal(await page.locator('#publication').innerText(),'Verified archive replay · research only');
 const links=await page.locator('#observations a').evaluateAll(xs=>xs.map(x=>({href:x.href,target:x.target,rel:x.rel})));
 a.equal(links.length,4);for(const l of links){a.match(l.href,/^https:\/\/(www\.federalreserve\.gov\/releases\/h8\/\d{8}\/default\.htm|api\.fiscaldata\.treasury\.gov\/.*record_date:eq:\d{4}-\d\d-\d\d)/);a.equal(l.target,'_blank');a.match(l.rel,/noopener/);}
 a.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'horizontal overflow');
 await page.locator('.empire-global-nav__toggle').click();a.equal(await page.locator('.empire-global-nav__links a[href="/capital-flow.html"]').count(),1);
 a.equal(await page.locator('.empire-global-nav__links a[href="/capital-flow.html"]').getAttribute('aria-current'),'page');await page.keyboard.press('Escape');
 await page.evaluate(()=>scrollTo(0,Math.min(250,document.documentElement.scrollHeight-innerHeight)));await page.waitForTimeout(150);const before=await page.evaluate(()=>scrollY);
 let navigations=0;page.on('framenavigated',f=>{if(f===page.mainFrame())navigations++;});await page.waitForTimeout(6500);
 a.equal(navigations,0);a.ok(Math.abs((await page.evaluate(()=>scrollY))-before)<=2,'unsolicited scroll');
 await page.locator('#filter').selectOption('tga');a.equal(await page.locator('#observations article').count(),1);
 await page.goto(origin+'/experience/index.html');await page.locator('#more summary').click();a.equal(await page.locator('#more a[href="/capital-flow.html"]').count(),1);
 await page.goto(origin+'/home/index.html');a.equal(await page.locator('a[href="/capital-flow.html"]').count(),1);
 }finally{await context.close();}
});

// Regression for actual live-data failures at 360 and 430: fresh -> outage ->
// fresh. Use valid test fixtures only; no change to the trading or freshness gate.
for(const width of [320,360,390,430,1440])test('home preview clears unavailable values without removing reading slots at '+width,async()=>{
 const ctx=await browser.newContext({viewport:{width,height:width===1440?900:Math.round(width*2.05)},isMobile:width<500,hasTouch:width<500,deviceScaleFactor:width<500?3:1,reducedMotion:'reduce',serviceWorkers:'block'});
 try{
 const page=await ctx.newPage();
 await page.route('**/*',r=>{
  const u=new URL(r.request().url());
  if(u.origin!==origin)return r.abort();
  if(u.pathname==='/assets/js/empire-data-hub-v1.js')return r.fulfill({contentType:'application/javascript',body:
   'window.EmpireDataHub={prices:async()=>new Response("{}",{status:503}),dashboard:async()=>{const t=new Date().toISOString(),off=window.__homePreviewOff===true,empty={code:503,body:{status:"unavailable"}},signals={schema_version:1,status:"ok",source:"GENESIS_PUBLIC_SIGNAL_PROJECTION",mode:"PAPER",execution_authority:"none",generated_at:t,signals:[0,1,2].map(i=>({id:"fixture-signal-"+i,asset:["BTC","SOL","BNB"][i],side:"BUY",stage:"QUALIFIED",observed_at:t,levels_embargoed:true,confidence:82}))},history={schema_version:1,status:"ok",source:"GENESIS_VERIFIED_PAPER_HISTORY_V1",mode:"PAPER",execution_authority:"none",pnl_unit:"LEDGER_UNIT_UNVERIFIED",page:1,page_size:50,generated_at:t,revision:"b".repeat(64),verified_count:3,excluded_count:0,total_closed_count:3,has_more:false,closed_trades:[0,1,2].map(i=>({id:String(i).repeat(32),asset:["BTC","SOL","BNB"][i],side:"BUY",stage:"PAPER_CLOSED",paper_position_verified:true,position_evidence:"CANONICAL_PAPER_LEDGER",close_evidence:"CANONICAL_CLOSED_PAPER_LEDGER",pnl_unit:"LEDGER_UNIT_UNVERIFIED",realized_pnl:1,result:"WIN",observed_at:new Date(Date.now()-60000).toISOString(),closed_at:t}))};return {aggregate:empty,health:empty,signals:off?empty:{code:200,body:signals},history:off?empty:{code:200,body:history}}}};'});
  if(u.pathname.startsWith('/api/'))return r.fulfill({status:503,contentType:'application/json',body:'{}'});
  return r.continue();
 });
 await page.clock.install();await page.goto(origin+'/experience/index.html');
 await page.waitForFunction(()=>document.querySelector('#home-signals-rows .name strong')?.textContent==='BTC'&&document.querySelector('#home-history-rows .name strong')?.textContent==='BTC');
 await page.evaluate(()=>document.fonts.ready);
 const before=await page.evaluate(()=>{
  const a=document.querySelector('#home-signals-rows .row'),b=document.querySelector('#home-history-rows .row');window.__slots=[a,b];scrollTo(0,a.getBoundingClientRect().top+scrollY-100);
  return {y:scrollY,height:document.documentElement.scrollHeight,top:a.getBoundingClientRect().top,statusHeights:[...document.querySelectorAll('#page-home .home-preview-status')].map(x=>x.getBoundingClientRect().height)};
 });
 await page.evaluate(()=>window.__homePreviewOff=true);await page.clock.runFor(21000);
 await page.waitForFunction(()=>document.querySelector('#home-signals-rows .name strong')?.textContent==='No observation'&&document.querySelector('#home-history-rows .name strong')?.textContent==='No observation');
 const after=await page.evaluate(()=>({same:window.__slots.every(x=>x.isConnected),y:scrollY,height:document.documentElement.scrollHeight,top:window.__slots[0].getBoundingClientRect().top,statusHeights:[...document.querySelectorAll('#page-home .home-preview-status')].map(x=>x.getBoundingClientRect().height),statusOverflow:[...document.querySelectorAll('#page-home .home-preview-status')].map(x=>x.scrollHeight-x.clientHeight),rows:[...document.querySelectorAll('#home-signals-rows .value,#home-history-rows .value')].map(x=>x.textContent)}));
 a.ok(after.same,'reading rows survive outage');a.deepEqual(after.rows,Array(6).fill('—'),'no expired values');
 a.deepEqual(after.statusHeights,before.statusHeights,'status blocks keep their measured height');
 a.ok(after.statusOverflow.every(n=>n<=1),'status content fits without clipping');
 a.ok(Math.abs(after.height-before.height)<=2,'page height remains stable: '+JSON.stringify({before,after}));
 a.ok(Math.abs(after.top-before.top)<=2,'reading position remains stable');
 await page.evaluate(()=>window.__homePreviewOff=false);await page.clock.runFor(21000);
 await page.waitForFunction(()=>document.querySelector('#home-signals-rows .name strong')?.textContent==='BTC'&&document.querySelector('#home-history-rows .name strong')?.textContent==='BTC');
 const recovered=await page.evaluate(()=>({same:window.__slots.every(x=>x.isConnected),height:document.documentElement.scrollHeight,top:window.__slots[0].getBoundingClientRect().top,statusHeights:[...document.querySelectorAll('#page-home .home-preview-status')].map(x=>x.getBoundingClientRect().height)}));
 a.ok(recovered.same,'same rows restored');a.deepEqual(recovered.statusHeights,before.statusHeights,'recovered status geometry');a.ok(Math.abs(recovered.height-before.height)<=2,'recovery preserves page height');a.ok(Math.abs(recovered.top-before.top)<=2,'recovery preserves reading position');
 }finally{await ctx.close();}
});

// The new page is not yet deployed on the production origin and therefore
// cannot be tested there by the existing sitewide live probe. Exercise the
// exact same 120-second probe locally using the real, replayed official bundle.
const {runOne,failing}=require('./scroll-stability-probe.cjs');
for(const width of [320,360,390,430])test('capital page full animated 120-second evidence-backed scroll probe at '+width,async()=>{
 const result=await runOne(browser,{origin,page:'/capital-flow.html',width,seconds:120,data:origin});
 a.ok(result.apiCalls['/api/capital-flow']>0,'actual replay endpoint requested');
 a.equal(result.errors.length,0,JSON.stringify(result.errors));
 a.equal(failing(result,2),false,JSON.stringify(result));
 console.log('CAPITAL_FULL_SCROLL='+JSON.stringify({width,seconds:120,readDisplacement:result.readDisplacement,navigations:result.navigations,reloads:result.reloads,toTop:result.toTop,focus:result.focus.length,visualJumps:result.visualJumps.length}));
});
