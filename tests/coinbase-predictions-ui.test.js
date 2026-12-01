'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const script=fs.readFileSync(path.join(__dirname,'../assets/js/coinbase-predictions.js'),'utf8');
class Element{
 constructor(){this.children=[];this.events={};this.value='';this.attributes={};this.textContent='';}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
 setAttribute(k,v){this.attributes[k]=v;}
 addEventListener(k,v){this.events[k]=v;}
 get text(){return this.textContent+this.children.map(x=>x.text).join(' ');}
}
function setup(fetcher){
 let clock=Date.now(),interval;
 const nodes=Object.fromEntries(['search','asset','markets','refresh','feedStatus','coverage'].map(x=>[x,new Element()]));nodes.asset.value='btc';
 const doc={getElementById:id=>nodes[id],createElement:()=>new Element(),addEventListener(){}};
 const context={document:doc,window:{tkNow:()=>clock},fetch:fetcher,AbortController,setTimeout,clearTimeout,setInterval:fn=>{interval=fn;},Date,Intl,encodeURIComponent};
 vm.runInNewContext(script,context);
 return {nodes,tick(ms){clock+=ms;interval();},settle:()=>new Promise(r=>setImmediate(r))};
}
function snapshot(change={}){return {schema_version:1,status:'ok',source:'Kalshi public market data',asset:'btc',execution_enabled:false,coinbase_availability:'unverified',snapshot_fetched_at:new Date().toISOString(),markets:[{title:'Bitcoin price?',outcome:'$100 or above',ticker:'KXBTCD-QA-T100',closes_at:new Date(Date.now()+3600000).toISOString(),yes_bid:.42,yes_ask:.45,last_price:null,rules:'Rules'}],...change};}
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
 for(const change of [{snapshot_fetched_at:new Date(Date.now()-100000).toISOString()},{source:'Coinbase'},{asset:'eth'},{execution_enabled:true},{coinbase_availability:'verified'}]){
  const app=setup(async()=>response(snapshot(change)));await app.settle();assert.match(app.nodes.feedStatus.text,/unavailable/);assert.doesNotMatch(app.nodes.markets.text,/42¢/);
 }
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
