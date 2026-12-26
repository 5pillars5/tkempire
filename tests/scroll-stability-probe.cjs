'use strict';
// Scroll-stability probe: opens public pages in a mobile browser, reads mid-page while every background
// update keeps running, and records anything the user did not ask for: navigations and reloads, scroll
// jumps (especially to the top), focus moves, layout shifts with their source elements, and document
// height collapses that force the browser to clamp the scroll position.
//
//   PROBE_BASE      origin that serves the pages        (default: local static server of this repo)
//   PROBE_DATA      origin for /api/** responses        (default: none = /api fails, or PROBE_FIXTURES)
//   PROBE_FIXTURES  directory of recorded /api responses (replayed; see PROBE_RECORD)
//   PROBE_RECORD    directory to write /api responses into
//   PROBE_PAGES     comma list of paths                  (default: every public page)
//   PROBE_WIDTHS    comma list                           (default: 320,360,390,430)
//   PROBE_SECONDS   reading + scrolling time per run     (default: 120)
//   PROBE_REALTIME  1 = wall clock (no page.clock)       (default: simulated clock, real network)
//   PROBE_OUT       JSON results file
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const PUBLIC_PAGES=['/home/index.html','/experience/index.html','/genesis-signals.html','/results.html','/dashboard.html','/testnet.html','/portfolio.html','/app.html','/eai-live.html','/radar.html','/kalshi-predictions.html','/smart-money-signals.html','/smart-money.html','/smart-money-flow.html','/wallet-watch.html','/smart-money-market.html','/research.html','/learn.html','/recovery.html','/about.html','/community.html','/join.html','/capital-flow.html','/services.html','/web-studio.html'];
const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.webmanifest':'application/manifest+json','.ico':'image/x-icon'};
const env=process.env,sleep=ms=>new Promise(r=>setTimeout(r,ms));

function chromePath(){
  if(env.CHROME_BIN)return env.CHROME_BIN;
  for(const b of ['google-chrome','chromium','chromium-browser']){try{return execFileSync('which',[b],{encoding:'utf8'}).trim()}catch{}}
  throw new Error('Chrome required (set CHROME_BIN)');
}
function staticServer(dir){
  return new Promise(res=>{
    const s=http.createServer((req,resp)=>{
      const u=new URL(req.url,'http://x');let p=decodeURIComponent(u.pathname);if(p==='/')p='/home/index.html';
      const f=path.resolve(dir,'.'+p);
      if(!f.startsWith(dir+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){resp.writeHead(404);resp.end();return}
      resp.setHeader('Content-Type',mime[path.extname(f)]||'application/octet-stream');resp.setHeader('Cache-Control','no-store');fs.createReadStream(f).pipe(resp);
    });
    s.listen(0,'127.0.0.1',()=>res({server:s,origin:'http://127.0.0.1:'+s.address().port}));
  });
}
const fixtureName=u=>{const x=new URL(u);const q=[...x.searchParams].filter(([k])=>!/^(ts|t|_|cb)$/.test(k)).map(([k,v])=>k+'='+v).join('&');return (x.pathname+(q?'?'+q:'')).replace(/[^a-z0-9]+/gi,'_').slice(0,180)+'.json'};

// In-page recorder. Runs before any page script.
function recorder(){
  const R=window.__probe={events:[],t0:performance.now(),userScroll:0,lastY:0};
  const at=()=>Math.round(performance.now()-R.t0);
  const desc=el=>{if(!el||el.nodeType!==1)return String(el&&el.nodeName);let s=el.tagName.toLowerCase();if(el.id)s+='#'+el.id;if(el.classList&&el.classList.length)s+='.'+[...el.classList].slice(0,3).join('.');return s};
  window.__probeUserScroll=n=>{R.userScroll=n};
  // height ledger of large blocks above the reading position, to attribute each jump to what changed
  let ledger=new Map();
  const blocks=()=>[...document.querySelectorAll('body *')].filter(el=>{const r=el.getBoundingClientRect();return r.height>24&&r.width>innerWidth*0.6&&r.bottom+scrollY<=scrollY+innerHeight*1.2}).slice(0,400);
  const snapLedger=()=>{const m=new Map();for(const el of blocks())m.set(el,Math.round(el.getBoundingClientRect().height));return m};
  const culprits=()=>{const now=snapLedger(),out=[];for(const [el,h] of now){const was=ledger.get(el);if(was!==undefined&&was!==h)out.push({node:desc(el),from:was,to:h})}
    for(const [el,h] of ledger)if(!el.isConnected)out.push({node:desc(el),removed:true,from:h});ledger=now;return out.sort((a,b)=>Math.abs((b.to||0)-b.from)-Math.abs((a.to||0)-a.from)).slice(0,5)};
  // Reading anchor: the block at the centre of the screen after the reader's last scroll. What a reader
  // feels is whether THIS moves on screen. Chrome's scroll anchoring may change scrollY to keep it still
  // when content above changes height; that is not a glitch. A visible move or its removal is.
  let anchor=null;
  // Layout position on screen (offsetTop chain minus scroll): transform-only entrance animations, such as
  // a card easing in after the reader scrolls it into view, are not displacement of the page layout.
  const layoutTop=el=>{let y=0;for(let e=el;e;e=e.offsetParent)y+=e.offsetTop;return y-scrollY};
  const pickAnchor=()=>{let el=document.elementFromPoint(innerWidth/2,innerHeight*0.45);
    while(el&&el!==document.body&&el.getBoundingClientRect().height<12)el=el.parentElement;
    if(!el||el===document.body||el===document.documentElement){anchor=null;return}
    // the nearest ancestor with an id survives list re-renders; it locates the reader when the fine element is replaced
    let box=el.parentElement;while(box&&box!==document.body&&!box.id)box=box.parentElement;
    if(box===document.body)box=null;
    anchor={el,top:layoutTop(el),desc:desc(el),box,boxTop:box?layoutTop(box):null}};
  const checkAnchor=why=>{if(!anchor||R.userScroll)return;
    if(!anchor.el.isConnected){
      // A re-render replaced the element (often with identical content). That alone is not movement:
      // judge by the surviving container, then re-anchor at the same point on screen.
      const b=anchor.box,moved=b&&b.isConnected?layoutTop(b)-anchor.boxTop:null;
      if(moved===null||Math.abs(moved)>2)R.events.push({t:at(),type:'visual-jump',why,removed:true,containerMoved:moved,anchor:anchor.desc,changed:culprits()});
      else R.events.push({t:at(),type:'replaced',anchor:anchor.desc});
      pickAnchor();return}
    const top=layoutTop(anchor.el),d=top-anchor.top;
    if(Math.abs(d)>2){R.events.push({t:at(),type:'visual-jump',why,delta:Math.round(d),anchor:anchor.desc,scrollY:Math.round(scrollY),changed:culprits()});anchor.top=top}};
  // reading displacement: fine element if it survived, otherwise its container
  window.__probeAnchorTop=()=>!anchor?null:anchor.el.isConnected?layoutTop(anchor.el)-anchor.top:anchor.box&&anchor.box.isConnected?layoutTop(anchor.box)-anchor.boxTop:'removed';
  setInterval(()=>checkAnchor('interval'),250);
  window.__probeLedger=()=>{ledger=snapLedger();pickAnchor()};
  addEventListener('scroll',()=>{const y=scrollY,dy=y-R.lastY;R.lastY=y;
    if(R.userScroll===0&&Math.abs(dy)>2){R.events.push({t:at(),type:'scroll-jump',from:Math.round(y-dy),to:Math.round(y),toTop:y<40&&y-dy>200,docH:document.documentElement.scrollHeight,changed:culprits()});checkAnchor('scroll')}
    else if(R.userScroll)ledger=snapLedger();
  },{passive:true,capture:true});
  addEventListener('focusin',e=>{if(!R.userFocus)R.events.push({t:at(),type:'focus',target:desc(e.target)})},true);
  addEventListener('beforeunload',()=>{R.events.push({t:at(),type:'beforeunload'});try{sessionStorage.setItem('__probeUnload',String(Date.now()))}catch{}});
  try{new PerformanceObserver(l=>{for(const e of l.getEntries()){if(e.hadRecentInput)continue;if(e.value<0.001)continue;
    R.events.push({t:at(),type:'layout-shift',value:+e.value.toFixed(4),sources:(e.sources||[]).slice(0,4).map(s=>({node:desc(s.node),dy:Math.round((s.currentRect&&s.previousRect)?s.currentRect.y-s.previousRect.y:0),dh:Math.round((s.currentRect&&s.previousRect)?s.currentRect.height-s.previousRect.height:0)}))})}}).observe({type:'layout-shift',buffered:false})}catch{}
  let lastH=0;
  const watchH=()=>{const h=document.documentElement.scrollHeight;if(lastH&&h<lastH-40&&scrollY+innerHeight>h-40)R.events.push({t:at(),type:'height-collapse',from:lastH,to:h,scrollY:Math.round(scrollY)});lastH=h};
  const startH=()=>{try{new ResizeObserver(watchH).observe(document.documentElement)}catch{}};
  if(document.documentElement)startH();else document.addEventListener('readystatechange',startH,{once:true});
}

async function runOne(browser,{origin,page:pathName,width,seconds,data,fixtures,record}){
  const context=await browser.newContext({viewport:{width,height:Math.round(width*2.05)},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const page=await context.newPage();
  const navs=[],errors=[],apiCalls={};let inflight=0;
  page.on('framenavigated',f=>{if(f===page.mainFrame())navs.push({t:Date.now(),url:f.url()})});
  page.on('pageerror',e=>errors.push(String(e.message).slice(0,160)));
  await context.addInitScript(recorder);
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin===origin&&!u.pathname.startsWith('/api/'))return route.continue();
    if(u.pathname.startsWith('/api/')&&(u.origin===origin||(data&&u.origin===new URL(data).origin))){
      apiCalls[u.pathname]=(apiCalls[u.pathname]||0)+1;inflight++;try{
      if(fixtures){const f=path.join(fixtures,fixtureName(req.url()));if(fs.existsSync(f)){const x=JSON.parse(fs.readFileSync(f,'utf8'));return route.fulfill({status:x.status,contentType:'application/json',body:x.body})}return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'})}
      if(u.pathname==='/api/capital-flow'&&data&&data!==origin)return route.fulfill({status:503,contentType:'application/json',body:'{"status":"unavailable"}'});
      if(data){try{const r=await route.fetch({url:data+u.pathname+u.search,timeout:15000});const body=await r.text();if(record){fs.mkdirSync(record,{recursive:true});fs.writeFileSync(path.join(record,fixtureName(req.url())),JSON.stringify({status:r.status(),body,recorded_at:new Date().toISOString()}))}return route.fulfill({status:r.status(),contentType:'application/json',body})}catch{return route.abort()}}
      return route.abort();}finally{inflight--}
    }
    if(/fonts\.(googleapis|gstatic)\.com/.test(u.host)&&env.PROBE_FONTS==='1')return route.continue();
    return route.abort();
  });
  const sim=env.PROBE_REALTIME!=='1';
  if(sim)await page.clock.install({time:fixtures&&env.PROBE_FIXTURE_TIME?Date.parse(env.PROBE_FIXTURE_TIME):Date.now()});
  const advance=async ms=>{if(sim){const step=250;for(let t=0;t<ms;t+=step){await page.clock.runFor(Math.min(step,ms-t));await sleep(8)}}else await sleep(ms)};
  await page.goto(origin+pathName,{waitUntil:'domcontentloaded',timeout:30000}).catch(e=>errors.push('goto '+e.message.slice(0,80)));
  await advance(4000);
  // Settle: wait (up to 30 s) until no /api request has been in flight for 2 s, so the reading test covers
  // background updates rather than the page's first load. Shifts during first load are still recorded.
  let quiet=0;for(let t=0;t<30000&&quiet<2000;t+=250){await advance(250);quiet=inflight===0?quiet+250:0}
  const loadShifts=await page.evaluate(()=>{const e=__probe.events.splice(0);return e.filter(x=>x.type==='layout-shift').reduce((a,x)=>a+x.value,0)});
  // read from the middle of the page
  const H=await page.evaluate(()=>document.documentElement.scrollHeight);
  const target=Math.max(0,Math.min(H-await page.evaluate(()=>innerHeight)-10,Math.round(H*0.45)));
  await page.evaluate(y=>{__probeUserScroll(1);scrollTo({top:y,behavior:'instant'});__probe.lastY=scrollY;__probeLedger();setTimeout(()=>__probeUserScroll(0),0)},target);
  await advance(300);
  const startY=await page.evaluate(()=>scrollY);
  const anchorStart=await page.evaluate(()=>__probeAnchorTop());
  const navBase=navs.length;
  // stationary reading for 60% of the time, then scrolling (with touch-style wheel steps) for 40%
  const readMs=Math.round(seconds*1000*0.6),scrollMs=seconds*1000-readMs;
  await advance(readMs);
  const afterRead=await page.evaluate(()=>scrollY);
  const anchorEnd=await page.evaluate(()=>__probeAnchorTop());
  let expected=afterRead,dir=1,maxDev=0;
  for(let t=0;t<scrollMs;t+=500){
    const room=await page.evaluate(()=>[scrollY,document.documentElement.scrollHeight-innerHeight]);
    if(room[0]+90>room[1])dir=-1;else if(room[0]<90)dir=1;
    await page.evaluate(d=>{__probeUserScroll(1);scrollBy({top:d,behavior:'instant'});__probe.lastY=scrollY;__probeLedger();setTimeout(()=>__probeUserScroll(0),0)},90*dir);
    expected=await page.evaluate(()=>scrollY);
    await advance(500);
    const y=await page.evaluate(()=>scrollY);maxDev=Math.max(maxDev,Math.abs(y-expected));
  }
  const res=await page.evaluate(()=>({events:__probe.events,finalY:Math.round(scrollY),active:document.activeElement&&document.activeElement.tagName,unload:(()=>{try{return sessionStorage.getItem('__probeUnload')}catch{return null}})()}));
  await context.close();
  const ev=res.events;
  const visual=ev.filter(e=>e.type==='visual-jump');
  return {page:pathName,width,startY:Math.round(startY),afterRead:Math.round(afterRead),readDrift:Math.round(afterRead-startY),scrollMaxDeviation:Math.round(maxDev),
    firstLoadCls:+loadShifts.toFixed(4),visualJumps:visual,replaced:ev.filter(e=>e.type==='replaced').length,readDisplacement:anchorStart===null?null:anchorEnd==='removed'||anchorEnd===null?'anchor-removed':Math.round(anchorEnd),
    navigations:navs.length-navBase,reloads:ev.filter(e=>e.type==='beforeunload').length,
    scrollJumps:ev.filter(e=>e.type==='scroll-jump'),toTop:ev.filter(e=>e.toTop).length,
    focus:ev.filter(e=>e.type==='focus'),heightCollapses:ev.filter(e=>e.type==='height-collapse'),
    layoutShifts:ev.filter(e=>e.type==='layout-shift'),cls:+ev.filter(e=>e.type==='layout-shift').reduce((a,e)=>a+e.value,0).toFixed(4),
    errors,apiCalls};
}

async function main(){
  const excluded=new Set((env.PROBE_EXCLUDE_PAGES||'').split(','));
  const pages=(env.PROBE_PAGES?env.PROBE_PAGES.split(','):PUBLIC_PAGES).filter(p=>!excluded.has(p));
  const widths=(env.PROBE_WIDTHS||'320,360,390,430').split(',').map(Number);
  const seconds=Number(env.PROBE_SECONDS||120);
  let origin=env.PROBE_BASE,srv=null;
  if(!origin){srv=await staticServer(root);origin=srv.origin}
  const browser=await chromium.launch({headless:true,executablePath:chromePath(),args:['--no-sandbox','--disable-dev-shm-usage']});
  const out=[];
  try{
    for(const p of pages)for(const w of widths){
      const r=await runOne(browser,{origin,page:p,width:w,seconds,data:env.PROBE_DATA,fixtures:env.PROBE_FIXTURES,record:env.PROBE_RECORD});
      out.push(r);
      const bad=failing(r);
      console.log(`${bad?'FAIL':warning(r)?'WARN':'ok  '} ${p} @${w}: nav=${r.navigations} reload=${r.reloads} toTop=${r.toTop} visual=${r.visualJumps.length} readMove=${r.readDisplacement} focus=${r.focus.length} | info: scrollAdjust=${r.scrollJumps.length} drift=${r.readDrift} dev=${r.scrollMaxDeviation} collapses=${r.heightCollapses.length} cls=${r.cls} firstLoadCls=${r.firstLoadCls}${r.errors.length?' errors='+r.errors.length:''}`);
      if(bad||warning(r)||r.heightCollapses.length)console.log('  DETAIL '+JSON.stringify({page:p,width:w,visual:r.visualJumps.slice(0,4),jumps:r.scrollJumps.slice(0,3),collapses:r.heightCollapses.slice(0,3),shifts:r.layoutShifts.sort((a,b)=>b.value-a.value).slice(0,4)}).slice(0,3000));
    }
  }finally{await browser.close();if(srv)srv.server.close()}
  if(env.PROBE_OUT)fs.writeFileSync(env.PROBE_OUT,JSON.stringify(out,null,1));
  return out;
}
// A run fails on what a reader experiences: a navigation or reload, a jump to the top, focus moving,
// or the text they are reading moving on screen (or disappearing). Scroll-position changes made by the
// browser to keep that text still (scroll anchoring) are reported but are not failures.
function moveSize(v){return v.removed?Math.abs(v.containerMoved===null||v.containerMoved===undefined?Infinity:v.containerMoved):Math.abs(v.delta||0)}
function failing(r,limit=Number(env.PROBE_MOVE_LIMIT||2)){return !!(r.navigations||r.reloads||r.toTop||r.focus.length||r.visualJumps.some(v=>moveSize(v)>limit)||(r.readDisplacement!==null&&(r.readDisplacement==='anchor-removed'||Math.abs(r.readDisplacement)>limit)))}
function warning(r){return !failing(r)&&!!(r.visualJumps.length||(typeof r.readDisplacement==='number'&&Math.abs(r.readDisplacement)>2))}
module.exports={main,runOne,recorder,staticServer,PUBLIC_PAGES,fixtureName,failing,warning};
if(require.main===module)main().then(o=>{const bad=o.filter(r=>failing(r));console.log(`PROBE_DONE runs=${o.length} failing=${bad.length} warnings=${o.filter(warning).length} move_limit_px=${env.PROBE_MOVE_LIMIT||2}`);process.exitCode=bad.length?1:0}).catch(e=>{console.error(e);process.exitCode=2});
