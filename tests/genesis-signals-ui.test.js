'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const file=name=>fs.readFileSync(path.join(root,name),'utf8');
test('Genesis signals page is mobile-responsive, accessible and error-safe',()=>{
  const html=file('genesis-signals.html');
  assert.match(html,/<title>Genesis Signals \| TK Empire<\/title>/);
  for(const id of ['feed-pill','last-update','latest-observation','feed-message','signal-cards',
    'status-filter','search','refresh','all-count','qualified-count','paper-count',
    'mode-label','view-positions','view-closed','view-signals','tab-open-count','tab-closed-count','tab-signal-count','price-feed-status']){
    assert.ok(html.includes('id="'+id+'"'),'missing '+id);
  }
  assert.match(html,/@media\(max-width:720px\)/);
  assert.match(html,/aria-label="Choose Genesis view"/);
  assert.match(html,/id="view-positions"[^>]*aria-pressed="false"/);
  assert.match(html,/id="view-signals"[^>]*aria-pressed="true"/);
  assert.match(html,/id="view-closed"[^>]*aria-pressed="false"/);
  assert.match(html,/view==='closed'/);
  assert.match(html,/Verified closed paper trades/);
  assert.match(html,/Closed-trade feed not verified/);
  assert.match(html,/Close|Closed trades/);
  assert.match(html,/realized_pnl/);
  assert.match(html,/CANONICAL_CLOSED_PAPER_LEDGER|canonical close/i);
  assert.match(html,/No result is inferred from disappearing positions/i);
  assert.match(html,/fetch\('\/api\/genesis\/trade-history\?page='/);
  assert.match(html,/LEDGER_UNIT_UNVERIFIED/);
  assert.match(html,/positions=view==='positions'/);
  assert.match(html,/Only positions corroborated by Genesis/);
  assert.match(html,/Signal trigger/);
  assert.match(html,/paper_position_verified===true/);
  assert.doesNotMatch(html,/id="rejected-count"/);
  assert.match(html,/site-tabs\.js\?v=13/);
  assert.match(html,/cache:'no-store'/);
  assert.match(html,/GENESIS_PUBLIC_SIGNAL_PROJECTION/);
  assert.match(html,/data\.execution_authority!=='none'/);
  assert.match(html,/SIGNAL FEED UNAVAILABLE/);
  assert.match(html,/Closed paper history: publication is off/);
  assert.match(html,/id="view-closed"[^>]*hidden/);
  assert.match(html,/new Date\(/);
  assert.match(html,/Current market mid \(USD\)/);
  assert.match(html,/HYPERLIQUID_PERP_MID/);
  assert.match(html,/fetch\('\/api\/genesis\/prices'/);
  assert.match(html,/MARKET_INDICATION_NOT_EXECUTABLE_PRICE|Indicative Hyperliquid perpetual mid-prices/);
  assert.match(html,/quoteFetchedAt/);
  assert.match(html,/Price stale/);
  assert.match(html,/Market prices unavailable/);
  assert.match(html,/Gross unrealized movement/);
  assert.match(html,/paper-pnl/);
  assert.match(html,/GenesisPaperMark\.calculate/);
  assert.match(html,/not total P&L/i);
  assert.match(html,/genesis-paper-mark\.js\?v=1/);
  assert.match(html,/15000/);
  assert.match(html,/textContent=String\(text\)/);
  assert.equal(html.includes('<nav class="quicklinks"'),false,'Global navigation collision');
  const inline=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map(m=>m[1]).filter(Boolean);
  assert.equal(inline.length,1);
  new vm.Script(inline[0],{filename:'genesis-signals-inline.js'});
});
test('complete verified PAPER history is separate, paginated and fail closed',()=>{
  const html=file('genesis-signals.html');
  for(const id of ['history-progress','history-actions','history-load']){
    assert.match(html,new RegExp('id="'+id+'"'));
  }
  assert.match(html,/fetch\('\/api\/genesis\/trade-history\?page='/);
  assert.match(html,/GENESIS_VERIFIED_PAPER_HISTORY_V1/);
  assert.match(html,/LEDGER_UNIT_UNVERIFIED/);
  assert.match(html,/closedTotal\+closedExcluded/);
  assert.match(html,/history-load'\)\.addEventListener\('click',loadMoreClosed/);
  assert.match(html,/History ledger changed while paging/);
  assert.match(html,/Search applies to loaded records only/);
  assert.match(html,/Full closed-history feed not verified/);
  assert.doesNotMatch(html,/fetch\('\/api\/genesis\/closed-trades'/);
});
test('public Genesis signals entry is included in global navigation and sitemap',()=>{
  const tabs=file('assets/js/site-tabs.js');
  assert.ok(tabs.includes("['Genesis Signals','/genesis-signals.html'"));
  new vm.Script(tabs,{filename:'site-tabs.js'});
  assert.ok(file('sitemap.xml').includes('https://tkempire.io/genesis-signals.html'));
});
test('new public API has no trading verbs, remains feature gated',()=>{
  const api=file('api/genesis/signals.js');
  assert.match(api,/GENESIS_SIGNALS_PUBLICATION_ENABLED/);
  assert.match(api,/CANONICAL_PAPER_LEDGER/);
  assert.match(api,/execution_authority:'none'/);
  assert.match(api,/source:'GENESIS_PUBLIC_SIGNAL_PROJECTION'/);
  assert.doesNotMatch(api,/\/trade\b|placeOrder|createOrder|privateKey|apiSecret/i);
  new vm.Script(api,{filename:'api/genesis/signals.js'});
});

{
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const read=name=>fs.readFileSync(require('node:path').join(__dirname,'..',name),'utf8');
const script=read('genesis-signals.html').match(/<script>\s*([\s\S]+?)<\/script>/)[1];
const now=new Date().toISOString();
const pack=(status,body)=>({ok:status===200,json:async()=>body});
const health=(count,served_at=now)=>pack(200,{schema_version:1,source:'GENESIS_PAPER_PUBLIC_SUMMARY',engine:{mode:'paper'},served_at,open_trades:{count}});
const signals=pack(200,{status:'ok',source:'GENESIS_PUBLIC_SIGNAL_PROJECTION',mode:'PAPER',execution_authority:'none',generated_at:now,signals:[]});
const disabled=pack(503,{status:'publication_disabled'});
const published=pack(200,{schema_version:1,status:'ok',source:'GENESIS_VERIFIED_PAPER_HISTORY_V1',execution_authority:'none',mode:'PAPER',pnl_unit:'LEDGER_UNIT_UNVERIFIED',generated_at:now,revision:'a'.repeat(64),page:1,page_size:50,verified_count:0,excluded_count:0,total_closed_count:0,has_more:false,closed_trades:[]});
async function show(routes,hash=''){
 const els=new Map(),create=()=>({textContent:'',hidden:false,value:'',children:[],dataset:{},style:{},events:{},attrs:{},addEventListener(name,fn){this.events[name]=fn},setAttribute(name,value){this.attrs[name]=value},append(...kids){this.children.push(...kids)},replaceChildren(){this.children=[]}});
 const get=id=>els.get(id)??(els.set(id,create()),els.get(id));
 get('status-filter').value='all';
 const calls=[];
 const body=vm.runInNewContext(script.replace(/\n  refresh\(\);\n  setInterval[\s\S]+?\n\}\)\(\);/,'\n  return refresh();\n})();'),{
   document:{getElementById:get,createElement:create,querySelectorAll:()=>[]},
   location:{hash},history:{replaceState(){}},
   fetch:async url=>{calls.push(url);return routes[url]??pack(503,{status:'upstream_unavailable'})},
 });
 await body;
 return {get,calls};
}
test('homepage primary action is Command Overview; no enrollment scarcity in dashboard',()=>{
 assert.match(read('index.html'),/class="btn primary" href="app.html"/);
 assert.match(read('index.html'),/href="smart-money-signals.html">Explore Smart Money/);
 assert.match(read('index.html'),/dates covered by this sample are not published/);
 assert.doesNotMatch(read('dashboard.html'),/Max Members|Spots limited/);
});
test('zero health count is not an empty signals or history claim',async()=>{
 const {get,calls}=await show({'/api/health':health(0),'/api/genesis/trade-history?page=1':disabled},'#history');
 assert.match(get('paper-health-status').textContent,/reports 0 open positions/);
 assert.equal(get('feed-pill').textContent,'SIGNAL FEED UNAVAILABLE');
 assert.match(get('history-status').textContent,/publication is off/);
 assert.equal(get('history-actions').hidden,true);
 assert.equal(get('view-closed').hidden,true);
 assert.equal(get('all-count').textContent,'—');
 assert.ok(calls.includes('/api/genesis/trade-history?page=1'));
});
test('approved history remains usable when the signals source is disabled',async()=>{
 const {get}=await show({'/api/health':health(2),'/api/genesis/signals':disabled,'/api/genesis/trade-history?page=1':published},'#history');
 assert.match(get('paper-health-status').textContent,/reports 2 open positions/);
 assert.equal(get('feed-pill').textContent,'SIGNALS NOT PUBLISHED');
 assert.equal(get('history-status').textContent,'Closed paper history: published');
 assert.equal(get('view-closed').hidden,false);
 assert.equal(get('signals-title').textContent,'Verified closed paper trades');
 assert.equal(get('history-load').hidden,true);
});
test('verified empty signal feed still renders zero and stale health stays unknown',async()=>{
 const {get}=await show({'/api/health':health(0,'2000-01-01T00:00:00Z'),'/api/genesis/signals':signals});
 assert.equal(get('paper-health-status').textContent,'Paper position count unavailable');
 assert.equal(get('feed-pill').textContent,'VERIFIED PAPER FEED');
 assert.equal(get('all-count').textContent,'0');
 assert.equal(get('history-status').textContent,'Closed paper history: feed unavailable');
 assert.match(get('latest-observation').textContent,/No published observations/);
});
async function adapter(snapshot){
 const module={exports:{}};
 vm.runInNewContext(read('api/genesis/signals.js'),{
   module,Buffer,AbortSignal,
   process:{env:{GENESIS_SIGNALS_PUBLICATION_ENABLED:'true',
     GENESIS_STATUS_URL:'https://api.tkempire.io/internal/genesis/health',
     GENESIS_STATUS_TOKEN:'t'.repeat(48),GENESIS_STATUS_USERNAME:'tkempire-prod'}},
   fetch:async()=>({ok:true,headers:{get:()=>null},text:async()=>JSON.stringify(snapshot)})
 });
 const res={code:0,body:null,setHeader(){return this},status(n){this.code=n;return this},json(v){this.body=v;return this}};
 await module.exports({method:'GET'},res);
 return pack(res.code,JSON.parse(JSON.stringify(res.body)));
}
const projection=(observed_at,generated_at=now)=>({
 schema_version:1,source:'GENESIS_PUBLIC_SIGNAL_PROJECTION',publication_scope:'PUBLIC_APPROVED',
 execution_authority:'none',engine:{mode:'paper',running:true},generated_at,
 signals:[{id:'SYNTHETIC_SOL_0001',asset:'SOL',side:'SELL',stage:'QUALIFIED',observed_at,
 confidence:78,trigger:100,stop_loss:105,target:95,reason_code:'CHECKS_PASSED'}]
});
test('actual API adapter to UI: zero positions cannot hide an approved qualified signal',async()=>{
 const old=new Date(Date.now()-7*86400000).toISOString();
 const routes={'/api/health':health(0),'/api/genesis/signals':await adapter(projection(old))};
 const {get}=await show(routes);
 assert.equal(get('signals-title').textContent,'Genesis signal activity');
 assert.equal(get('view-signals').attrs['aria-pressed'],'true');
 assert.equal(get('all-count').textContent,'1');
 assert.equal(get('paper-count').textContent,'0');
 assert.equal(get('signal-cards').children[0].className,'signal-card');
 assert.match(get('latest-observation').textContent,/7d ago|6d ago/);
 assert.match(get('last-update').textContent,/Snapshot generated/);
 get('view-positions').events.click();
 assert.equal(get('view-positions').attrs['aria-pressed'],'true');
 await get('refresh').events.click();
 assert.equal(get('view-positions').attrs['aria-pressed'],'true');
 get('view-signals').events.click();
 assert.equal(get('signal-cards').children[0].className,'signal-card');
 routes['/api/genesis/signals']=await adapter(projection(old,new Date(Date.now()-121000).toISOString()));
 await get('refresh').events.click();
 assert.equal(get('feed-pill').textContent,'SIGNAL SNAPSHOT STALE');
 assert.equal(get('all-count').textContent,'—');
 assert.equal(get('signal-cards').children[0].className,'empty');
 assert.equal(get('latest-observation').textContent,'Latest published observation: unavailable');
 routes['/api/genesis/signals']=await adapter(projection(new Date().toISOString()));
 await get('refresh').events.click();
 assert.equal(get('feed-pill').textContent,'VERIFIED PAPER FEED');
 assert.equal(get('signal-cards').children[0].className,'signal-card');
 assert.match(get('latest-observation').textContent,/Just observed/);
 const body=await routes['/api/genesis/signals'].json();
 assert.equal(body.signals[0].levels_embargoed,true);
 assert.equal(body.signals[0].trigger,null);
 assert.equal(body.signals[0].stop_loss,null);
 assert.equal(body.signals[0].target,null);
});
test('explicit positions deep link remains available and config failures are not zero signals',async()=>{
 const {get}=await show({'/api/health':health(0),'/api/genesis/signals':pack(503,{status:'not_configured'})},'#positions');
 assert.equal(get('view-positions').attrs['aria-pressed'],'true');
 assert.equal(get('feed-pill').textContent,'SIGNAL FEED NOT CONFIGURED');
 assert.equal(get('all-count').textContent,'—');
 assert.equal(get('latest-observation').textContent,'Latest published observation: unavailable');
});
}
