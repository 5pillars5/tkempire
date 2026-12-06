'use strict';
const assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.png':'image/png','.svg':'image/svg+xml'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const parts=()=>{const t=new Date().toISOString();return {
 health:{code:200,body:{schema_version:1,source:'GENESIS_PAPER_PUBLIC_SUMMARY',status:'healthy',served_at:t,engine:{mode:'paper',running:true,regime:'TREND'},open_trades:{count:2,trades:[],details_public:false}}},
 aggregate:{code:200,body:{schema_version:1,status:'paper_validation',source:'GENESIS_PAPER_AGGREGATE',updated_at:t,engine:{mode:'paper',running:true},performance:{trades:10,wins:6,losses:4,win_rate:60,total_pnl:2},positions:{open:null,comparable_with_health:false}}},
 signals:{code:503,body:{schema_version:1,status:'publication_disabled'}},history:{code:503,body:{schema_version:1,status:'publication_disabled'}}
}};
async function main(){
 const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://localhost'),p=path.resolve(root,'.'+u.pathname);
  if(!p.startsWith(root+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile()){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type',mime[path.extname(p)]||'application/octet-stream');fs.createReadStream(p).pipe(res);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 let browser;
 try{
 let chrome;for(const bin of ['google-chrome','chromium','chromium-browser']){try{chrome=execFileSync('which',[bin],{encoding:'utf8'}).trim();break}catch{}}
 assert.ok(chrome,'Chrome required');browser=await chromium.launch({headless:true,executablePath:chrome,args:['--no-sandbox','--disable-dev-shm-usage']});
 const context=await browser.newContext({serviceWorkers:'block'}),counts={},errors=[];
 await context.addInitScript(()=>{window.__hidden=false;Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.__hidden});window.__visibility=v=>{window.__hidden=v;document.dispatchEvent(new Event('visibilitychange'));};});
 async function open(file,id){
  const page=await context.newPage();counts[id]=[];page.on('pageerror',e=>errors.push(id+': '+e.message));
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url()),p=url.pathname,q=url.searchParams,at=new Date().toISOString();
   counts[id].push(p+url.search);let status=200,body;
   if(p==='/api/genesis/dashboard'){const view=q.get('view');body={schema_version:1,status:'ok',view,parts:parts()};}
   else if(p==='/api/genesis/prices')body={schema_version:1,status:'ok',source:'HYPERLIQUID_PERP_MID',market:'hyperliquid_mainnet_perpetuals',quote_type:'indicative_mid_usd',retrieved_at:at,prices:{BNB:600,SOL:100,APT:2}};
   else if(p==='/api/wallet-watch')body={schema_version:1,status:'ok',wallets:[],trades:[],fetched_at:at,successful_wallets:0,monitored_wallets:0};
   else if(p==='/api/wallet-watch-history')body={status:'ok',rows:[],available_days:3,requested_days:3};
   else {status=503;body={schema_version:1,status:'publication_disabled'};}
   await route.fulfill({status,contentType:'application/json',headers:{Date:new Date().toUTCString(),'Cache-Control':'no-store'},body:JSON.stringify(body)});
  });
  await page.goto(origin+file);return page;
 }
 const home=await open('/experience/index.html','home');await home.waitForFunction(()=>document.querySelector('#home-open')?.textContent==='2');
 assert.match(await home.locator('#home-signals-state').textContent(),/not published/i);
 const a=await open('/wallet-watch.html','wallet');await a.waitForFunction(()=>document.querySelector('#genesis-live-strip')?.textContent.includes('2 reported open PAPER'));
 await sleep(350);const quoteCount=()=>Object.values(counts).flat().filter(x=>x==='/api/genesis/prices').length;
 assert.equal(quoteCount(),1,'same-origin tabs and duplicate ticker consumers share initial quote');
 assert.equal(counts.wallet.filter(x=>x.startsWith('/api/genesis/dashboard?view=live')).length,1);
 assert.equal(counts.wallet.filter(x=>x.startsWith('/api/wallet-watch?')).length,1);
 assert.equal(counts.home.filter(x=>x==='/api/genesis/dashboard?view=home').length,1);
 assert.equal(Object.values(counts).flat().filter(x=>x==='/api/health'||x==='/api/genesis/status').length,0);
 // Hide wallet; five-second health loop must stop. Home still maintains visible quotes.
 await a.evaluate(()=>window.__visibility(true));const before=counts.wallet.length;
 await sleep(5500);assert.equal(counts.wallet.length,before,'hidden wallet must not poll');
 await a.evaluate(()=>window.__visibility(false));await a.waitForFunction(()=>document.querySelector('#genesis-live-strip')?.textContent.includes('2 reported open PAPER'));
 await sleep(400);assert.ok(counts.wallet.length>before,'resume must fetch immediately');
 // No data is persisted in localStorage; no stale quote timestamp is invented.
 assert.equal(await a.evaluate(()=>localStorage.getItem('tkempire-public-prices-v1')),null);
 await sleep(10200);assert.equal(quoteCount(),2,'15-second price cadence remains active without duplicate requests');
 assert.equal(counts.wallet.filter(x=>x.startsWith('/api/wallet-watch?')).length,1,'30-second wallet cadence preserved');
 await a.selectOption('#viewMode','history');await sleep(400);assert.ok(counts.wallet.some(x=>x.startsWith('/api/wallet-watch-history?')));
 assert.deepEqual(errors,[]);console.log('CDN_BROWSER_REQUEST_COUNTS='+JSON.stringify(counts));console.log('CDN_BROWSER_QUALIFICATION=PASS');
 }finally{if(browser)await browser.close();await new Promise(r=>server.close(r));}
}
main().catch(e=>{console.error(e);process.exitCode=1});
