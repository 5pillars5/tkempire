'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const script=fs.readFileSync(require('node:path').join(__dirname,'../assets/js/weather-signals.js'),'utf8');
class Element{
 constructor(){this.children=[];this.events={};this.value='';this.textContent='';this.attributes={};}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
 setAttribute(k,v){this.attributes[k]=v;}
 addEventListener(k,v){this.events[k]=v;}
 get text(){return this.textContent+' '+this.children.map(c=>c.text).join(' ');}
}
function setup(fetcher,category='weather'){
 let clock=Date.now(),visibility;
 const timers=new Map();let next=0;
 const names=['weatherResearch','category','resetView','weatherLocation','weatherMetric','weatherOperator','weatherThreshold','weatherUnit','weatherRefresh','weatherIntervals','weatherStatus','weatherObservation','weatherAlerts'];
 const nodes=Object.fromEntries(names.map(n=>[n,new Element()]));
 Object.assign(nodes.category,{value:category});nodes.weatherLocation.value='nyc';nodes.weatherMetric.value='high';nodes.weatherOperator.value='gte';
 const document={getElementById:id=>nodes[id],createElement:()=>new Element(),hidden:false,addEventListener:(e,fn)=>visibility=fn};
 vm.runInNewContext(script,{document,window:{tkNow:()=>clock},fetch:fetcher,AbortController,Date,Intl,encodeURIComponent,setTimeout:(fn,ms)=>{const id=++next;timers.set(id,{fn,at:clock+ms});return id;},clearTimeout:id=>timers.delete(id)});
 return {nodes,settle:()=>new Promise(r=>setImmediate(r)),tick(ms){clock+=ms;for(const [id,t] of timers)if(t.at<=clock){timers.delete(id);t.fn();}},foreground(){visibility();}};
}
function snapshot(changes={}){
 const stamp=Date.now(),issued=new Date(stamp).toISOString();
 const metrics=Object.fromEntries(Object.entries({high:'°F',low:'°F',temperature:'°F',rain:'in',snow:'in',ice:'in',wind:'mph',gust:'mph',precipitation_probability:'%'}).map(([k,unit])=>[k,{label:k,unit,intervals:[{starts_at:new Date().toISOString(),ends_at:new Date(Date.now()+3600000).toISOString(),value:k==='high'?60:0}]}]));
 return {schema_version:1,status:'ok',source:'NOAA / National Weather Service',location:{id:'nyc',name:'New York',station:'KNYC',timezone:'America/New_York'},snapshot_fetched_at:issued,expires_at:new Date(stamp+60000).toISOString(),forecast:{issued_at:issued,valid_until:new Date(stamp+12*3600000).toISOString(),metrics},observation:null,alerts:[],partial:true,execution_enabled:false,settlement_mapping_verified:false,...changes};
}
const response=data=>({ok:true,json:async()=>data});
test('Reset view hides weather research and cancels its pending response after the category returns to crypto',async()=>{
 let resolve;const app=setup(()=>new Promise(r=>resolve=r));
 app.nodes.category.value='crypto';app.nodes.resetView.events.click();
 resolve(response(snapshot()));await app.settle();
 assert.equal(app.nodes.weatherResearch.hidden,true);assert.equal(app.nodes.weatherIntervals.text.trim(),'');assert.equal(app.nodes.weatherRefresh.disabled,false);
});
test('weather API loads only for the Weather category and the latest category/location wins',async()=>{
 const pending=[];const app=setup(url=>new Promise(resolve=>pending.push({url,resolve})),'crypto');
 assert.equal(pending.length,0);assert.equal(app.nodes.weatherResearch.hidden,true);
 app.nodes.category.value='weather';app.nodes.category.events.change();assert.equal(pending.length,1);
 app.nodes.weatherLocation.value='chicago';const newer=app.nodes.weatherLocation.events.change();
 const data=snapshot();data.location.id='chicago';data.location.name='Chicago';pending[1].resolve(response(data));await newer;
 pending[0].resolve(response(snapshot()));await app.settle();assert.match(app.nodes.weatherIntervals.text,/Chicago/);assert.doesNotMatch(app.nodes.weatherIntervals.text,/New York/);
 app.nodes.category.value='crypto';app.nodes.category.events.change();assert.equal(app.nodes.weatherResearch.hidden,true);assert.equal(app.nodes.weatherIntervals.text.trim(),'');
});
test('threshold boundaries are explicit and switching units clears old thresholds without a network call',async()=>{
 let calls=0;const app=setup(async()=>{calls++;return response(snapshot());});await app.settle();
 app.nodes.weatherThreshold.value='60';app.nodes.weatherThreshold.events.input();assert.match(app.nodes.weatherIntervals.text,/Meets comparison/);
 app.nodes.weatherOperator.value='gt';app.nodes.weatherOperator.events.change();assert.match(app.nodes.weatherIntervals.text,/Does not meet/);
 app.nodes.weatherOperator.value='lte';app.nodes.weatherOperator.events.change();assert.match(app.nodes.weatherIntervals.text,/Meets comparison/);
 app.nodes.weatherOperator.value='lt';app.nodes.weatherOperator.events.change();assert.match(app.nodes.weatherIntervals.text,/Does not meet/);
 app.nodes.weatherMetric.value='snow';app.nodes.weatherMetric.events.change();assert.equal(app.nodes.weatherThreshold.value,'');assert.equal(app.nodes.weatherUnit.textContent,'in');assert.match(app.nodes.weatherIntervals.text,/Set a threshold/);assert.equal(calls,1);
 app.nodes.weatherThreshold.value='-1';app.nodes.weatherThreshold.events.input();assert.match(app.nodes.weatherIntervals.text,/valid threshold/);
});
test('outages, expired snapshots and invalid provider data cannot show indicators',async()=>{
 for(const data of [snapshot({source:'Other'}),snapshot({expires_at:new Date(Date.now()-1000).toISOString()}),snapshot({execution_enabled:true})]){
  const app=setup(async()=>response(data));await app.settle();assert.match(app.nodes.weatherStatus.text,/unavailable/);assert.equal(app.nodes.weatherIntervals.text.trim(),'');
 }
 const app=setup(async()=>response(snapshot()));await app.settle();assert.match(app.nodes.weatherIntervals.text,/60/);
 app.tick(61000);app.nodes.weatherThreshold.events.input();app.foreground();assert.match(app.nodes.weatherStatus.text,/expired/);assert.equal(app.nodes.weatherIntervals.text.trim(),'');assert.equal(app.nodes.weatherAlerts.text.trim(),'');
});
test('missing forecast/alerts are distinct from zero precipitation and no active alerts',async()=>{
 const app=setup(async()=>response(snapshot({forecast:null,alerts:null})));await app.settle();assert.match(app.nodes.weatherIntervals.text,/unavailable or stale/);assert.match(app.nodes.weatherAlerts.text,/does not mean/);
 const good=setup(async()=>response(snapshot()));await good.settle();good.nodes.weatherMetric.value='rain';good.nodes.weatherMetric.events.change();assert.match(good.nodes.weatherIntervals.text,/0 in/);assert.match(good.nodes.weatherAlerts.text,/No active alerts returned/);
});
