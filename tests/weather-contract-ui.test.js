'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const engine=require('../assets/js/weather-contract-core');
class Element{
 constructor(){this.children=[];this.events={};this.value='';this.attributes={};this.textContent='';}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
 setAttribute(k,v){this.attributes[k]=v;}
 addEventListener(k,v){this.events[k]=v;}
 get text(){return this.textContent+' '+this.children.map(x=>x.text).join(' ');}
}
const date=engine.localDate(Date.now()+2*86400000,'America/New_York');
const contract={status:'matched',location_id:'nyc',station:'KNYC',report_code:'CLINYC',timezone:'America/New_York',date,metric:'high',operator:'greater',lower:51,upper:null,unit:'°F'};
const market={category:'weather',title:'NYC temperature?',outcome:'Above 51°',series_title:'NYC',series_ticker:'KXHIGHNY',event_ticker:'KXHIGHNY-26DEC02',ticker:'KXHIGHNY-26DEC02-T51',closes_at:new Date(Date.now()+3*86400000).toISOString(),yes_bid:.42,yes_ask:.45,volume_24h_contracts:100,weather_contract:contract};
const feed=(category='weather')=>({schema_version:2,status:'ok',source:'Kalshi public market data',category,asset:category==='crypto'?'btc':null,partial:false,series_sampled:1,execution_enabled:false,snapshot_fetched_at:new Date().toISOString(),markets:[{...market,category}]});
const weather=()=>{const fixtureNow=Date.now();return ({schema_version:1,status:'ok',source:'NOAA / National Weather Service',execution_enabled:false,location:{id:'nyc',station:'KNYC',timezone:'America/New_York'},snapshot_fetched_at:new Date().toISOString(),expires_at:new Date(fixtureNow+60000).toISOString(),forecast:{issued_at:new Date().toISOString(),valid_until:new Date(fixtureNow+12*3600000).toISOString(),metrics:{high:{unit:'°F',intervals:[{starts_at:new Date(engine.midnight(date,contract.timezone)+12*3600000).toISOString(),ends_at:new Date(engine.midnight(date,contract.timezone)+20*3600000).toISOString(),value:52}]}}}});};
const response=data=>({ok:true,json:async()=>data});
function setup(fetcher,initialClock=Date.now()){
 let clock=initialClock,tick;
 const nodes=Object.fromEntries(['search','sort','sortStatus','minVolume','within24h','favoritesOnly','favoritesStatus','clearFilters','resetView','shareView','shareStatus','shareFallback','shareLink','filterError','preferencesStatus','category','asset','assetControl','marketHeading','markets','refresh','feedStatus','coverage'].map(x=>[x,new Element()]));nodes.category.value='weather';nodes.asset.value='btc';nodes.sort.value='volume';
 const document={getElementById:id=>nodes[id],createElement:()=>new Element(),addEventListener(){}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../assets/js/kalshi-predictions.js'),'utf8'),{document,window:{tkNow:()=>clock,TKWeatherContracts:engine},fetch:fetcher,AbortController,setTimeout,clearTimeout,setInterval:fn=>tick=fn,Date,Intl,encodeURIComponent});
 return {nodes,settle:()=>new Promise(r=>setImmediate(r)),tick(ms){clock+=ms;tick();}};
}
test('contract cards join the matched forecast, show independent quote odds and expire weather before market quotes',async()=>{
 const urls=[];const app=setup(async url=>{urls.push(url);return response(url.startsWith('/api/weather-signals')?weather():feed());});await app.settle();await app.settle();
 assert.equal(urls.filter(u=>u.includes('/api/weather-signals')).length,1);assert.match(urls[1],/location=nyc/);
 assert.match(app.nodes.markets.text,/Forecast leans YES · Low confidence/);assert.match(app.nodes.markets.text,/Market-implied YES: 42–45%/);assert.match(app.nodes.markets.text,/CLINYC/);assert.match(app.nodes.markets.text,/No win probability/);
 app.tick(61000);assert.match(app.nodes.markets.text,/Signal withheld/);assert.doesNotMatch(app.nodes.markets.text,/Forecast leans YES/);assert.match(app.nodes.markets.text,/42–45%/);
 app.nodes.sort.events.change();assert.doesNotMatch(app.nodes.markets.text,/Forecast leans YES/);
});
test('weather failures and unmatched contracts retain market odds without inventing a confidence score',async()=>{
 const app=setup(async url=>url.startsWith('/api/weather-signals')?{ok:false}:response(feed()));await app.settle();await app.settle();assert.match(app.nodes.markets.text,/Signal withheld · Confidence unavailable/);assert.match(app.nodes.markets.text,/42–45%/);
 const unsupported={...market,weather_contract:{status:'unsupported',reason:'Unknown report code'}};
 const other=setup(async()=>response({...feed(),markets:[unsupported]}));await other.settle();assert.match(other.nodes.markets.text,/Unknown report code/);assert.doesNotMatch(other.nodes.markets.text,/Forecast leans/);
});
test('switching categories discards delayed weather responses and keeps the crypto card free of weather signals',async()=>{
 let resolve;const app=setup(async url=>url.startsWith('/api/weather-signals')?new Promise(r=>resolve=r):response(feed(new URL(url,'https://test').searchParams.get('category'))));await app.settle();
 app.nodes.category.value='crypto';await app.nodes.category.events.change();resolve(response(weather()));await app.settle();assert.doesNotMatch(app.nodes.markets.text,/Weather prediction|Forecast leans|Market-implied YES/);
});
test('one-sided prices do not become invented market probabilities',async()=>{
 const app=setup(async url=>response(url.startsWith('/api/weather-signals')?weather():{...feed(),markets:[{...market,yes_bid:null}]}));await app.settle();await app.settle();assert.match(app.nodes.markets.text,/two-sided quote required/);assert.match(app.nodes.markets.text,/Forecast leans YES/);
});

test('current-day observed rain shows its cutoff and very low confidence without requiring a forecast; expiry clears the lean',async()=>{
 const clock=Date.parse('2026-12-02T23:00:00Z'),stamp=n=>new Date(n).toISOString();
 const c={...contract,date:'2026-12-02',metric:'rain',operator:'greater',lower:0,upper:null,unit:'in'};
 const w={schema_version:1,status:'ok',source:'NOAA / National Weather Service',execution_enabled:false,location:{id:'nyc',station:'KNYC',timezone:c.timezone},snapshot_fetched_at:stamp(clock),expires_at:stamp(clock+60000),forecast:null,rainfall_observation:{status:'ok',source:'NWS daily climate report',location_id:'nyc',station:'KNYC',report_code:'CLINYC',report_date:c.date,unit:'in',value:.27,trace:false,starts_at:'2026-12-02T05:00:00Z',ends_at:'2026-12-02T21:00:00Z',issued_at:'2026-12-02T21:49:00Z',valid_until:stamp(clock+30000)}};
 const app=setup(async url=>response(url.startsWith('/api/weather-signals')?w:{...feed(),snapshot_fetched_at:stamp(clock),markets:[{...market,weather_contract:c}]}),clock);
 await app.settle();await app.settle();assert.match(app.nodes.markets.text,/Observed rainfall leans YES · Very low confidence/);assert.match(app.nodes.markets.text,/observed precipitation so far: 0.27 in · through/);assert.match(app.nodes.markets.text,/42–45%/);assert.doesNotMatch(app.nodes.markets.text,/NWS forecast: 0.27/);
 app.tick(31000);assert.match(app.nodes.markets.text,/Signal withheld/);assert.doesNotMatch(app.nodes.markets.text,/Observed rainfall leans/);assert.match(app.nodes.markets.text,/42–45%/);
});
function comparisonSource(w,value=50){
 const range=w.forecast.metrics.high.intervals[0],start=Date.parse(range.starts_at),end=Date.parse(range.ends_at);
 return {id:'met_no',provider_id:'met_no',status:'ok',location_id:'nyc',issued_at:w.forecast.issued_at,valid_until:w.forecast.valid_until,temperature:{unit:'°F',points:Array.from({length:(end-start)/3600000},(_,i)=>({at:new Date(start+i*3600000).toISOString(),value}))}};
}

test('each added rain station joins its own NWS and MET estimates beside market odds and confidence',async()=>{
 const fixtures=require('./fixtures/weather-rain-contracts.json'),seen=new Set();
 for(const raw of fixtures){
  const c=engine.match(raw,'KXRAIN');if(seen.has(c.location_id))continue;seen.add(c.location_id);
  c.date=engine.localDate(Date.now()+2*86400000,c.timezone);
  const w=weather(),start=engine.midnight(c.date,c.timezone),end=start+86400000;
  w.expires_at=new Date(Date.parse(w.snapshot_fetched_at)+60000).toISOString();w.forecast.valid_until=new Date(Date.parse(w.forecast.issued_at)+12*3600000).toISOString();
  w.location={id:c.location_id,station:c.station,timezone:c.timezone};w.forecast.metrics={rain:{unit:'in',intervals:[{starts_at:new Date(start).toISOString(),ends_at:new Date(end).toISOString(),value:.1}]}};
  w.comparison_sources=[{id:'met_no',provider_id:'met_no',status:'ok',location_id:c.location_id,issued_at:w.forecast.issued_at,valid_until:w.forecast.valid_until,rain:{unit:'in',intervals:[{starts_at:new Date(start).toISOString(),ends_at:new Date(end).toISOString(),value:.2}]}}];
  const urls=[],app=setup(async url=>{urls.push(url);return response(url.startsWith('/api/weather-signals')?w:{...feed(),markets:[{...market,ticker:raw.ticker,event_ticker:raw.event_ticker,series_ticker:'KXRAIN',weather_contract:c}]});});
  await app.settle();await app.settle();assert.ok(urls.includes('/api/weather-signals?location='+c.location_id));
  assert.match(app.nodes.markets.text,/Forecast leans YES · Low confidence/);assert.match(app.nodes.markets.text,/2 comparable products \/ 2 providers/);assert.match(app.nodes.markets.text,/MET Norway/);assert.match(app.nodes.markets.text,/42–45%/);assert.ok(app.nodes.markets.text.includes(c.report_code));
 }
 assert.equal(seen.size,12);
});
test('source disagreements replace the combined lean and show each source estimate beside unchanged odds',async()=>{
 const w=weather();w.comparison_sources=[comparisonSource(w)];
 const app=setup(async url=>response(url.startsWith('/api/weather-signals')?w:feed()));await app.settle();await app.settle();
 assert.match(app.nodes.markets.text,/Forecasts disagree · Very low confidence/);assert.doesNotMatch(app.nodes.markets.text,/Forecast leans YES/);assert.match(app.nodes.markets.text,/MET Norway/);assert.match(app.nodes.markets.text,/2 comparable products \/ 2 providers/);assert.match(app.nodes.markets.text,/42–45%/);
});
test('a secondary source expiring before the snapshot stops counting and cannot keep a conflict alive',async()=>{
 const w=weather(),s=comparisonSource(w);s.issued_at=new Date(Date.now()-12*3600000+30000).toISOString();s.valid_until=new Date(Date.now()+30000).toISOString();w.comparison_sources=[s];
 const app=setup(async url=>response(url.startsWith('/api/weather-signals')?w:feed()));await app.settle();await app.settle();assert.match(app.nodes.markets.text,/Forecasts disagree/);
 app.tick(31000);assert.match(app.nodes.markets.text,/Forecast leans YES · Low confidence/);assert.doesNotMatch(app.nodes.markets.text,/Forecasts disagree/);assert.match(app.nodes.markets.text,/1 comparable product \/ 1 provider/);
});
