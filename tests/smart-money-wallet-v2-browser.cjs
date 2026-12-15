'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {execFileSync}=require('node:child_process'),{chromium}=require('playwright-core');
const {staticServer}=require('./scroll-stability-probe.cjs');
const C=require('../assets/js/smart-money-wallet-v2-core.js');
const A='0x'+'a'.repeat(40),B='0x'+'b'.repeat(40),H='0x'+'1'.repeat(64);
const T=Date.now(),FIXTURE_ASOF=Math.floor(T/300000)*300000,width=Number(process.env.WALLET_WIDTH||390);
const source='HYPERLIQUID_PUBLIC_WALLET_EVIDENCE_V2';
const rows=Array.from({length:30},(_,i)=>{
 const short=Math.floor(i/2)%2===1,close=i%2===1;
 return C.fill({coin:short?'SOL':'BTC',time:FIXTURE_ASOF-60000+i*100,tid:i+1,oid:i+1,
  side:short?(close?'B':'A'):(close?'A':'B'),dir:(close?'Close ':'Open ')+(short?'Short':'Long'),
  px:String(close?(short?90:110):100),sz:'1',startPosition:String(close?(short?-1:1):0),closedPnl:close?'10':'0',fee:'0.2',feeToken:'USDC',hash:H});
});
const mk=(address,rank,vlm,pnl)=>({address,rank,wallet:address.slice(0,8),month:{vlm,pnl,roi:.5},all_time:{pnl,roi:1},account:100000,live:true,n_positions:rank===1?2:0,positions:rank===1?[{side:'LONG',coin:'BTC',value:110},{side:'SHORT',coin:'SOL',value:90}]:[]});
function chromePath(){if(process.env.CHROME_BIN)return process.env.CHROME_BIN;for(const b of ['google-chrome','chromium','chromium-browser'])try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}throw Error('Chrome required');}
async function main(){
 const srv=await staticServer(path.resolve(__dirname,'..'));
 const browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
 const evidence={width,started_at:new Date().toISOString(),checks:[],board_responses:[]};let ctx;
 try{
  ctx=await browser.newContext({viewport:{width,height:width>500?850:Math.round(width*2.05)},deviceScaleFactor:width>500?1:3,isMobile:width<=430,hasTouch:width<=430,serviceWorkers:'block'});
  let board=0,profile=0,fillRequests=0,nav=0,suspectFillRequests=0;const pg=await ctx.newPage();
  pg.on('framenavigated',f=>{if(f===pg.mainFrame())nav++;});
  pg.on('response',r=>{const u=new URL(r.url());if(u.origin===srv.origin&&u.pathname==='/api/smart-money'&&!u.searchParams.has('wallet'))evidence.board_responses.push({status:r.status(),at:Date.now()});});
  await ctx.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.origin!==srv.origin)return route.abort();
   if(u.pathname==='/api/smart-money'){
    let body,status=200;
    if(!u.searchParams.has('wallet')){
     board++;
     if(board===2){status=503;body={status:'unavailable'};}
     else body={schema_version:1,status:'ok',wallets:[mk(A,1,5000,200),mk(B,2,0,4000000)],consensus:[],events:[],ranked_from:2,updated_at:new Date().toISOString(),watchlist_at:new Date(T).toISOString(),paper:{}};
    }else{
     const asof=Number(u.searchParams.get('asof')),address=u.searchParams.get('wallet');
     if(u.searchParams.get('view')==='meta'){
      profile++;const rr=address===A?rows:[];
      assert.equal(asof%300000,0,'canonical asof');
      assert.ok(rr.every(r=>r.time<=asof),'anchor includes only fills at or before asof');
      body={status:'ok',source,address,asof,watchlist_at:new Date(T).toISOString(),leaderboard:{rank:address===A?1:2,volume:address===A?5000:0,pnl:address===A?200:4000000},anchor_valid:true,anchor_raw_count:rr.length,anchor_rows:rr,
       positions:{complete:true,observed_at:new Date().toISOString(),rows:address===A?[{coin:'BTC',side:'LONG',entry:100,size:1,value:110,upnl:10},{coin:'SOL',side:'SHORT',entry:100,size:1,value:90,upnl:10}]:[]},
       investigation:address===A?null:{note:'Unexplained',portfolio:{},non_funding_ledger:{count:0,types:[],incomplete:false},funding_count:0,spot_balances:[]}};
     }else{
      fillRequests++;const start=Number(u.searchParams.get('start')),end=Number(u.searchParams.get('end')),rr=address===A?rows.filter(r=>r.time>=start&&r.time<=end):[];
      if(address===B&&++suspectFillRequests===1){status=503;body={status:'unavailable',source};}
      else body={status:'ok',source,start,end,rows:rr,raw_count:rr.length,invalid:0};
     }
    }
    return route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
   }
   if(u.pathname.startsWith('/api/'))return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});
   return route.continue();
  });
  await pg.goto(srv.origin+'/eai-live.html',{waitUntil:'domcontentloaded'});
  const card=pg.locator('.wv2-card').first(),rank=pg.locator('.wv2-ranking');
  await card.waitFor({state:'visible',timeout:30000});
  await rank.locator('summary').click();
  await card.locator('summary').click();
  const filter=card.getByRole('combobox',{name:'Filter wallet fills'});
  await filter.waitFor({state:'visible',timeout:30000});
  assert.equal(await card.locator('.wv2-fill').count(),25);
  await card.getByRole('button',{name:/More fills/}).click();
  assert.equal(await card.locator('.wv2-fill').count(),30);
  await filter.selectOption('SHORT');
  assert.equal(await card.locator('.wv2-fill').count(),14);
  assert.match(await card.innerText(),/LONG BTC/);assert.match(await card.innerText(),/SHORT SOL/);
  assert.match(await card.innerText(),/Qualified fill evidence/);
  assert.match(await card.innerText(),/\$144\.00/);
  assert.equal(await card.getByRole('link',{name:/Original wallet/}).getAttribute('href'),'https://app.hyperliquid.xyz/explorer/address/'+A);
  assert.equal(await card.getByRole('link',{name:/Source transaction/}).first().getAttribute('href'),'https://app.hyperliquid.xyz/explorer/tx/'+H);
  assert.match(await rank.innerText(),/1\/2 inspected · 1 qualified/);
  const suspect=pg.locator('.wv2-card').nth(1);
  assert.match(await suspect.locator('summary').innerText(),/ZERO VOLUME · UNVERIFIED/);
  await filter.scrollIntoViewIfNeeded();await filter.focus();
  await pg.evaluate(()=>{window.__walletCard=document.querySelector('.wv2-card');window.__walletFilter=window.__walletCard.querySelector('select');});
  await pg.evaluate(()=>{
   window.__walletSnapshot=()=>{
    const c=window.__walletCard,f=window.__walletFilter,b=c.querySelector('.wv2-body');
    const rect=selector=>{const n=document.querySelector(selector);if(!n)return null;const r=n.getBoundingClientRect();return {top:r.top,height:r.height};};
    const rank=document.querySelector('.wv2-ranking');
    return {t:Date.now(),stale:c.dataset.stale==='true',rankDisabled:rank?.querySelector('button')?.disabled===true,open:c.open,connected:c.isConnected,same:document.querySelector('.wv2-card')===c,focus:document.activeElement===f,filter:f.value,bodyScroll:b.scrollTop,anchor:f.getBoundingClientRect().top,scrollY,overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth,
      geometry:{header:rect('#smart .hd'),meta:rect('#smMeta'),ranking:rect('.wv2-ranking'),rankStatus:rect('.wv2-rank-status'),rankList:rect('.wv2-ranking ol'),wallets:rect('#smWallets'),card:rect('.wv2-card')}};
   };
  });
  const snapshot=()=>pg.evaluate(()=>window.__walletSnapshot());
  const baseline=await snapshot();evidence.baseline=baseline;assert.equal(baseline.overflow,false);assert.equal(baseline.focus,true);
  await pg.evaluate(()=>{
   window.__walletSamples=[];
   window.__walletTransitions=[];
   window.__walletSampler=setInterval(()=>window.__walletSamples.push(window.__walletSnapshot()),500);
   // Capture the completed DOM update at the exact stale-state transition,
   // independently of the half-second sampler phase.
   window.__walletObserver=new MutationObserver(records=>{
    if(records.some(r=>r.type==='attributes'&&r.attributeName==='data-stale')){
     window.__walletTransitions.push(window.__walletSnapshot());
    }
   });
   window.__walletObserver.observe(window.__walletCard,{attributes:true,attributeFilter:['data-stale']});
   window.__walletFinish=()=>{clearInterval(window.__walletSampler);window.__walletObserver.disconnect();return {samples:window.__walletSamples,transitions:window.__walletTransitions};};
  });
  const check=async(label)=>{const s=await snapshot();evidence.checks.push({label,...s,board,profile,fillRequests});assert.equal(s.open,true,label);assert.equal(s.connected,true,label);assert.equal(s.same,true,label);assert.equal(s.focus,true,label);assert.equal(s.filter,'SHORT',label);assert.ok(Math.abs(s.bodyScroll-baseline.bodyScroll)<=2,label+' nested scroll');assert.ok(Math.abs(s.anchor-baseline.anchor)<=2,label+' reader anchor');assert.equal(s.overflow,false,label);assert.equal(nav,1,label+' unsolicited navigation');assert.equal(profile,1,label+' profile refetch');assert.equal(fillRequests,1,label+' fill refetch');};
  await pg.waitForFunction(()=>{
   const cards=[...document.querySelectorAll('.wv2-card')],button=document.querySelector('.wv2-ranking button');
   return cards.length===2&&cards.every(c=>c.dataset.stale==='true')&&button?.disabled===true;
  },{},{timeout:75000});
  assert.equal(board,2,'outage must be the second real board request');
  assert.deepEqual(evidence.board_responses.map(r=>r.status),[200,503]);
  assert.match(await rank.innerText(),/0 qualified/);assert.match(await rank.innerText(),/Ranking unavailable/);assert.equal(await card.getAttribute('data-stale'),'true');await check('first poll outage');
  await pg.waitForFunction(()=>{
   const cards=[...document.querySelectorAll('.wv2-card')],button=document.querySelector('.wv2-ranking button');
   return cards.length===2&&cards.every(c=>!c.hasAttribute('data-stale'))&&button?.disabled===false;
  },{},{timeout:75000});
  assert.equal(board,3,'recovery must be the third real board request');
  assert.deepEqual(evidence.board_responses.map(r=>r.status),[200,503,200]);
  assert.ok(evidence.board_responses[2].at-evidence.board_responses[0].at>=119000,'two real polling intervals required');
  assert.match(await rank.innerText(),/1 qualified/);await check('second poll recovery');
  assert.ok(board>=3);
  Object.assign(evidence,await pg.evaluate(()=>window.__walletFinish()));
  assert.deepEqual(evidence.transitions.map(s=>s.stale),[true,false],'capture both actual stale-state transitions');
  assert.ok(evidence.samples.some(s=>s.stale),'continuous samples must include outage state');
  assert.ok(evidence.samples.length>=200,'insufficient continuous samples');
  for(const s of [...evidence.samples,...evidence.transitions]){assert.ok(s.open&&s.connected&&s.same&&s.focus&&!s.overflow,'reader continuity at '+s.t);assert.equal(s.filter,'SHORT');assert.ok(Math.abs(s.anchor-baseline.anchor)<=2,'sample reader anchor at '+s.t);assert.ok(Math.abs(s.bodyScroll-baseline.bodyScroll)<=2,'sample nested scroll at '+s.t);}
  assert.equal(await card.getAttribute('data-stale'),null,'stale indicator clears on recovery');
  // Exercise the second card only after the stability window, so user-induced layout changes do not contaminate it.
  await suspect.locator('summary').click();
  const retry=suspect.getByRole('button',{name:'Retry',exact:true});await retry.waitFor({timeout:30000});
  assert.match(await suspect.innerText(),/Partial inspection is not ranked/);
  assert.match(await rank.innerText(),/1\/2 inspected · 1 qualified/);
  assert.equal(suspectFillRequests,1);
  await retry.click();await suspect.getByText('Zero-volume profit investigation',{exact:true}).waitFor({timeout:30000});
  await retry.waitFor({state:'detached',timeout:30000});
  assert.equal(suspectFillRequests,2);assert.equal(nav,1,'retry must not reload page');
  assert.match(await suspect.innerText(),/ZERO VOLUME POSITIVE LEADERBOARD/);
  assert.match(await rank.innerText(),/2\/2 inspected · 1 qualified/);
  evidence.elapsed_ms=Date.now()-T;assert.ok(evidence.elapsed_ms>=119000,'real two-minute observation required');evidence.pass=true;console.log(JSON.stringify({width,pass:true,elapsed_ms:evidence.elapsed_ms,baseline:evidence.baseline,checks:evidence.checks,board_responses:evidence.board_responses,sample_count:evidence.samples.length,transitions:evidence.transitions,max_anchor_shift:Math.max(...[...evidence.samples,...evidence.transitions].map(s=>Math.abs(s.anchor-baseline.anchor)))}));
 }catch(e){evidence.pass=false;evidence.error=String(e);if(ctx){try{const p=ctx.pages()[0];if(p){if(!evidence.samples)Object.assign(evidence,await p.evaluate(()=>window.__walletFinish?window.__walletFinish():{samples:[],transitions:[]}));}}catch{}}throw e;
 }finally{
  fs.writeFileSync('wallet-v2-browser-'+width+'.json',JSON.stringify(evidence,null,2));
  if(ctx)await ctx.close();await browser.close();await new Promise(r=>srv.server.close(r));
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
