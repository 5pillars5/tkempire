'use strict';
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
 const els=new Map(),create=()=>({textContent:'',hidden:false,value:'',children:[],addEventListener(){},setAttribute(){},append(...kids){this.children.push(...kids)},replaceChildren(){this.children=[]}});
 const get=id=>els.get(id)??(els.set(id,create()),els.get(id));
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
});
