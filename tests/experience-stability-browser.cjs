'use strict';
// Dedicated regression: real background refreshes, source failure and recovery.
// No production URLs, orders, or network beyond the local static fixture server.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {execFileSync}=require('node:child_process'),{chromium}=require('playwright-core');
const {staticServer}=require('./scroll-stability-probe.cjs');
const width=Number(process.env.EXPERIENCE_WIDTH||390);
function chromePath(){if(process.env.CHROME_BIN)return process.env.CHROME_BIN;for(const b of ['google-chrome','chromium','chromium-browser'])try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}throw Error('Chrome required')}
const source='GENESIS_PUBLIC_SIGNAL_PROJECTION',unit='LEDGER_UNIT_UNVERIFIED';
function parts(view,step){
 const n=Date.now(),t=new Date(n).toISOString(),old=new Date(n-2*86400000).toISOString();
 const signal=(asset,i,locked=false)=>({id:'EXPERIENCE-FIXTURE-'+i,asset,side:'BUY',stage:'PAPER_OPEN',observed_at:old,paper_position_verified:true,levels_embargoed:locked,levels_available_at:old,trigger:12345,stop_loss:12000,take_profit:13000,target:13000,confidence:64});
 const history=(asset,i)=>({id:(i+1).toString(16).padStart(32,'0'),asset,side:'BUY',stage:'PAPER_CLOSED',paper_position_verified:true,position_evidence:'CANONICAL_PAPER_LEDGER',close_evidence:'CANONICAL_CLOSED_PAPER_LEDGER',pnl_unit:unit,realized_pnl:7,result:'WIN',observed_at:old,closed_at:new Date(n-3600000-i*60000).toISOString()});
 const assets=step>=3?(view==='signals'?['BTC']:['ETH']):['BTC','SOL','BNB'];
 const ss=assets.map((asset,i)=>signal(asset,i,step>=3&&view==='signals'));
 const hh=assets.map(history);
 return {health:{code:200,body:{schema_version:1,status:'healthy',source:'GENESIS_PAPER_PUBLIC_SUMMARY',served_at:t,engine:{mode:'paper',running:true},open_trades:{count:ss.length}}},
 aggregate:{code:200,body:{schema_version:1,status:'paper_validation',source:'GENESIS_PAPER_AGGREGATE',updated_at:t,engine:{mode:'paper'},performance:{trades:100,wins:60,losses:40,win_rate:60,total_pnl:12345}}},
 signals:view==='signals'&&step===2?{code:503,body:{status:'publication_disabled'}}:{code:200,body:{schema_version:1,status:'ok',source,mode:'PAPER',execution_authority:'none',generated_at:t,signals:ss}},
 history:{code:200,body:{schema_version:1,status:'ok',source:'GENESIS_VERIFIED_PAPER_HISTORY_V1',mode:'PAPER',execution_authority:'none',pnl_unit:unit,page:1,page_size:50,generated_at:t,revision:'a'.repeat(64),verified_count:hh.length,excluded_count:0,total_closed_count:hh.length,closed_trades:hh,has_more:false}}};
}
async function main(){
 const srv=await staticServer(path.resolve(__dirname,'..')),browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
 const evidence={width,pass:false,phases:[],requests:[]};let context;
 try{
  context=await browser.newContext({viewport:{width,height:width>500?850:Math.round(width*2.05)},deviceScaleFactor:width>500?1:2,isMobile:width<=430,hasTouch:width<=430,reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage(),counts={home:0,signals:0};let nav=0;
  page.on('framenavigated',f=>{if(f===page.mainFrame())nav++});
  await context.route('**/*',async route=>{
   const u=new URL(route.request().url());if(u.origin!==srv.origin)return route.abort();
   if(u.pathname==='/api/genesis/dashboard'){
    const view=u.searchParams.get('view'),step=counts[view]=(counts[view]||0)+1;
    evidence.requests.push({view,step,at:Date.now()});
    if(view==='home'&&step===2)return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({schema_version:1,status:'ok',view,parts:parts(view,step)})});
   }
   if(u.pathname.startsWith('/api/'))return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});
   return route.continue();
  });
  const wait=(fn,arg)=>page.waitForFunction(fn,arg,{timeout:35000});
  const capture=async(id,focus=false)=>{
   await page.evaluate(({id,focus})=>{
    const row=document.getElementById(id),list=row.parentElement;
    window.__experienceAnchor={row,list,summary:focus?row.querySelector('summary'):null,downstream:document.getElementById(id.startsWith('home')?'home-history-state':'signals-stamp')};
    if(focus)window.__experienceAnchor.summary.focus({preventScroll:true});
   },{id,focus});
   return snapshot();
  };
  const snapshot=()=>page.evaluate(()=>{
   const a=window.__experienceAnchor,r=a.row.getBoundingClientRect();
   const state=a.list.previousElementSibling;const statusHeight=state.getBoundingClientRect().height;const statusFloor=innerWidth<=760?132:104;
   return {same:a.row===document.getElementById(a.row.id),connected:a.row.isConnected,top:r.top,documentTop:r.top+scrollY,statusHeight,statusFloor,statusMin:parseFloat(getComputedStyle(state).minHeight),height:r.height,listHeight:a.list.getBoundingClientRect().height,downstream:a.downstream.getBoundingClientRect().top,scrollY,open:a.summary?a.summary.parentElement.open:null,focus:a.summary?document.activeElement===a.summary:null,overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth};
  });
  const check=async(label,b,{focus=false}={})=>{
   const s=await snapshot();evidence.phases.push({label,...s});
   assert.ok(s.same&&s.connected&&!s.overflow,label+' DOM identity and viewport');
   for(const k of ['top','height','listHeight','downstream','scrollY','documentTop','statusHeight'])assert.ok(Math.abs(s[k]-b[k])<=2,label+' '+k+' '+b[k]+' -> '+s[k]);
   assert.ok(b.statusHeight>=b.statusFloor&&b.statusMin>=b.statusFloor,label+' initial responsive status floor');
   assert.ok(s.statusHeight>=s.statusFloor&&s.statusMin>=s.statusFloor,label+' responsive status floor retained');
   if(focus){assert.equal(s.open,true,label+' expanded');assert.equal(s.focus,true,label+' focus')}
  };
  await page.goto(srv.origin+'/experience/index.html',{waitUntil:'domcontentloaded'});
  await wait(()=>document.querySelectorAll('#home-signals-rows li[data-current="true"]').length===3);
  await page.locator('#home-signals-slot-0').scrollIntoViewIfNeeded();
  const home=await capture('home-signals-slot-0');evidence.phases.push({label:'home baseline',...home});
  await wait(()=>document.getElementById('home-signals-state').textContent.includes('Signal details unavailable'));
  assert.equal(await page.locator('#home-signals-rows li[data-current="true"]').count(),0);
  assert.equal(await page.locator('#home-history-rows li[data-current="true"]').count(),0);
  assert.doesNotMatch(await page.locator('#home-signals-rows').innerText(),/BTC|SOL|BNB|64\/100/);
  assert.equal(await page.locator('#home-pnl').innerText(),'—');
  await check('home 503',home);
  await wait(()=>document.querySelector('#home-signals-slot-0[data-current="true"]')?.textContent.includes('ETH'));
  assert.equal(await page.locator('#home-signals-rows li[data-current="true"]').count(),1);
  assert.equal(await page.locator('#home-signals-rows li').count(),3);
  assert.doesNotMatch(await page.locator('#home-signals-rows').innerText(),/BTC|SOL|BNB/);
  await check('home recovery with shorter feed',home);
  assert.equal(nav,1,'no unsolicited navigation/reload');
  await page.locator('a[data-route="signals"]').click();
  await wait(()=>document.querySelectorAll('#signals-rows li[data-current="true"]').length===3);
  const summary=page.locator('#signals-slot-0 summary');await summary.click();
  await summary.scrollIntoViewIfNeeded();
  const signal=await capture('signals-slot-0',true);evidence.phases.push({label:'signals baseline',...signal});
  assert.match(await page.locator('#signals-slot-0 .detail').innerText(),/12,345/);
  const navBase=nav;
  await wait(()=>document.getElementById('signals-state').textContent.includes('Signals not published'));
  assert.equal(await page.locator('#signals-rows li[data-current="true"]').count(),0);
  assert.doesNotMatch(await page.locator('#signals-rows').innerText(),/BTC|SOL|BNB|12,345|12,000|13,000/);
  assert.equal(await page.locator('#signals-rows details[data-key]').count(),0);
  await check('signals publication disabled',signal,{focus:true});
  await wait(()=>document.querySelector('#signals-slot-0[data-current="true"] details')?.textContent.includes('Levels unlock'));
  assert.equal(await page.locator('#signals-rows li[data-current="true"]').count(),1);
  assert.doesNotMatch(await page.locator('#signals-slot-0 .detail').innerText(),/12,345|12,000|13,000/);
  await check('signals recovery with embargoed levels',signal,{focus:true});
  assert.equal(nav,navBase,'no unsolicited navigation/reload');
  for(const view of ['home','signals']){const q=evidence.requests.filter(r=>r.view===view);assert.ok(q.length>=3&&q[2].at-q[0].at>=39000,view+' actual polling intervals')}
  evidence.pass=true;console.log('EXPERIENCE_STABILITY='+JSON.stringify(evidence));
 }catch(e){evidence.error=String(e);console.error('EXPERIENCE_FAILURE='+JSON.stringify(evidence));throw e}
 finally{fs.writeFileSync('experience-stability-'+width+'.json',JSON.stringify(evidence,null,2));if(context)await context.close();await browser.close();await new Promise(r=>srv.server.close(r))}
}
main().catch(e=>{console.error(e);process.exitCode=1});
