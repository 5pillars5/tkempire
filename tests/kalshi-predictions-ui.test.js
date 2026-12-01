'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const script=fs.readFileSync(path.join(__dirname,'../assets/js/kalshi-predictions.js'),'utf8');
class Element{
 constructor(){this.children=[];this.events={};this.value='';this.attributes={};this.textContent='';}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
 setAttribute(k,v){this.attributes[k]=v;}
 addEventListener(k,v){this.events[k]=v;}
 get text(){return this.textContent+this.children.map(x=>x.text).join(' ');}
}
function setup(fetcher,initialCategory='crypto'){
 let clock=Date.now(),interval;
 const nodes=Object.fromEntries(['search','category','asset','assetControl','marketHeading','markets','refresh','feedStatus','coverage'].map(x=>[x,new Element()]));nodes.asset.value='btc';nodes.category.value=initialCategory;
 const doc={getElementById:id=>nodes[id],createElement:()=>new Element(),addEventListener(){}};
 const context={document:doc,window:{tkNow:()=>clock},fetch:fetcher,AbortController,setTimeout,clearTimeout,setInterval:fn=>{interval=fn;},Date,Intl,encodeURIComponent};
 vm.runInNewContext(script,context);
 return {nodes,tick(ms){clock+=ms;interval();},settle:()=>new Promise(r=>setImmediate(r))};
}
function snapshot(change={}){return {schema_version:2,status:'ok',source:'Kalshi public market data',category:'crypto',asset:'btc',partial:false,series_sampled:1,execution_enabled:false,snapshot_fetched_at:new Date().toISOString(),markets:[{category:'crypto',series_title:'BTC',series_ticker:'KXBTCD',event_ticker:'KXBTCD-QA',title:'Bitcoin price?',outcome:'$100 or above',ticker:'KXBTCD-QA-T100',closes_at:new Date(Date.now()+3600000).toISOString(),yes_bid:.42,yes_ask:.45,last_price:null,rules:'Rules'}],...change};}
const response=data=>({ok:true,json:async()=>data});
test('search preserves loading and failed states; refresh can recover',async()=>{
 let resolve;const app=setup(()=>new Promise(r=>resolve=r));
 app.nodes.search.events.input();assert.match(app.nodes.markets.text,/Loading/);assert.equal(app.nodes.refresh.disabled,true);
 resolve({ok:false});await app.settle();app.nodes.search.events.input();assert.match(app.nodes.markets.text,/unavailable/);
 const reload=app.nodes.refresh.events.click();resolve(response(snapshot()));await reload;
 assert.match(app.nodes.markets.text,/Bitcoin price/);assert.equal(app.nodes.refresh.disabled,false);
});
test('expired snapshots clear quotes and search cannot resurrect them',async()=>{
 const app=setup(async()=>response(snapshot()));await app.settle();
 app.tick(91000);app.nodes.search.events.input();assert.match(app.nodes.markets.text,/expired/);assert.doesNotMatch(app.nodes.markets.text,/42¢/);
});
test('old or wrong-provider snapshots fail closed',async()=>{
 for(const change of [{snapshot_fetched_at:new Date(Date.now()-100000).toISOString()},{source:'Another provider'},{asset:'eth'},{category:'politics'},{execution_enabled:true},{schema_version:99}]){
  const app=setup(async()=>response(snapshot(change)));await app.settle();assert.match(app.nodes.feedStatus.text,/unavailable/);assert.doesNotMatch(app.nodes.markets.text,/42¢/);
 }
});
test('category switches request the right feed, hide the crypto asset filter, and ignore late responses',async()=>{
 const pending=[];const app=setup((url)=>new Promise(resolve=>pending.push({url,resolve})));
 app.nodes.category.value='politics';const switching=app.nodes.category.events.change();
 assert.equal(app.nodes.assetControl.hidden,true);assert.equal(app.nodes.asset.disabled,true);
 assert.match(pending[1].url,/category=politics/);assert.doesNotMatch(pending[1].url,/asset=/);
 pending[1].resolve(response(snapshot({category:'politics',asset:null,markets:[{...snapshot().markets[0],category:'politics',title:'Government shutdown?'}]})));await switching;
 pending[0].resolve(response(snapshot()));await app.settle();
 assert.match(app.nodes.markets.text,/Government shutdown/);assert.doesNotMatch(app.nodes.markets.text,/Bitcoin price/);
 app.nodes.category.value='crypto';const back=app.nodes.category.events.change();
 assert.equal(app.nodes.assetControl.hidden,false);assert.equal(app.nodes.asset.disabled,false);
 pending[2].resolve(response(snapshot()));await back;assert.match(app.nodes.markets.text,/Bitcoin price/);
});
test('partial category results disclose reduced coverage and retain available contracts',async()=>{
 const app=setup(async()=>response(snapshot({partial:true,unavailable_series:2})));await app.settle();
 assert.match(app.nodes.feedStatus.text,/Partial feed.*2 series unavailable/);
 assert.match(app.nodes.coverage.text,/coverage is reduced/);assert.match(app.nodes.markets.text,/Bitcoin price/);
});
test('search, genuine empty samples, and closed-contract removal remain distinct',async()=>{
 const app=setup(async()=>response(snapshot()));await app.settle();
 app.nodes.search.value='no-match';app.nodes.search.events.input();assert.match(app.nodes.markets.text,/No matching/);
 app.nodes.search.value='';app.nodes.search.events.input();assert.match(app.nodes.markets.text,/42¢/);
 const empty=setup(async()=>response(snapshot({markets:[]})));await empty.settle();assert.match(empty.nodes.markets.text,/No open contracts/);
 const close=setup(async()=>response(snapshot({markets:[{...snapshot().markets[0],closes_at:new Date(Date.now()+2000).toISOString()}]})));await close.settle();close.tick(3000);assert.match(close.nodes.markets.text,/No open contracts/);
});
test('freshness uses the server clock and an idle timer preserves open rule disclosures',async()=>{
 const app=setup(async()=>response(snapshot()));await app.settle();const card=app.nodes.markets.children[0];
 app.tick(1000);assert.equal(app.nodes.markets.children[0],card);
});
test('same-event thresholds open distinct exact Kalshi contracts in safe new tabs',async()=>{
 const first=snapshot().markets[0],second={...first,ticker:'KXBTCD-QA-T100.99',outcome:'Another threshold'};
 const app=setup(async()=>response(snapshot({markets:[first,second]})));await app.settle();
 const links=app.nodes.markets.children.map(card=>card.children.find(n=>n.className==='button market-link'));
 assert.equal(links.length,2);
 for(const [i,link] of links.entries()){
  const url=new URL(link.href);assert.equal(url.origin,'https://kalshi.com');
  assert.equal(url.pathname,'/markets/kxbtcd/market/kxbtcd-qa');
  assert.deepEqual([...url.searchParams.keys()],['op_market_ticker']);
  assert.equal(url.searchParams.get('op_market_ticker'),[first,second][i].ticker);
  assert.equal(link.target,'_blank');assert.equal(link.rel,'noopener noreferrer');
  assert.match(link.attributes['aria-label'],/opens in a new tab/);
 }
 assert.notEqual(links[0].href,links[1].href);
});
test('exact links preserve source identities across categories and reject unsafe or mismatched identifiers',async()=>{
 for(const category of ['crypto','politics','economics','sports','weather']){
  const app=setup(async()=>response(snapshot({category,asset:category==='crypto'?'btc':null,markets:[{...snapshot().markets[0],category,series_ticker:'SERIES',event_ticker:'SERIES-EVENT',ticker:'SERIES-EVENT-'+category.toUpperCase()}]})),category);await app.settle();
  const link=app.nodes.markets.children[0].children.find(n=>n.className==='button market-link');
  assert.equal(new URL(link.href).searchParams.get('op_market_ticker'),'SERIES-EVENT-'+category.toUpperCase());
 }
 for(const change of [{ticker:'javascript:alert(1)'},{ticker:'KXBTCD-OTHER-T100'},{series_ticker:'OTHER'},{event_ticker:'//evil.example'},{ticker:'KXBTCD-QA-T100?op_side=BUY'},{event_ticker:null}]){
  const app=setup(async()=>response(snapshot({markets:[{...snapshot().markets[0],...change}]})));await app.settle();
  assert.match(app.nodes.markets.text,/Exact market link unavailable/);
  assert.equal(app.nodes.markets.children[0].children.some(n=>n.href),false);
 }
});
