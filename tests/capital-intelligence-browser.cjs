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
 }finally{await context.close();}
});
