'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const script=fs.readFileSync(path.join(__dirname,'../assets/js/kalshi-predictions.js'),'utf8');
class Element{
 constructor(){this.children=[];this.events={};this.value='';this.attributes={};this.textContent='';}
 append(...items){this.children.push(...items);}
 replaceChildren(...items){this.children=items;}
 setAttribute(k,v){this.attributes[k]=v;}
 addEventListener(k,v){this.events[k]=v;}
 focus(){this.focused=true;}
 get text(){return this.textContent+this.children.map(x=>x.text).join(' ');}
}
function memoryStorage(initial={}){
 const data=new Map(Object.entries(initial));return {data,getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
}
function setup(fetcher,initialCategory='crypto',storage=memoryStorage(),options={}){
 let clock=Date.now(),interval;
 const nodes=Object.fromEntries(['search','sort','sortStatus','minVolume','within24h','favoritesOnly','favoritesStatus','clearFilters','resetView','shareView','shareStatus','shareFallback','shareLink','filterError','preferencesStatus','category','asset','assetControl','marketHeading','markets','refresh','feedStatus','coverage'].map(x=>[x,new Element()]));nodes.asset.value='btc';nodes.category.value=initialCategory;nodes.sort.value='volume';nodes.within24h.checked=false;nodes.favoritesOnly.checked=false;nodes.shareFallback.hidden=true;
 const doc={getElementById:id=>nodes[id],createElement:()=>new Element(),addEventListener(){}};
 const copied=[],browser={tkNow:()=>clock,localStorage:storage,location:new URL(options.url||'https://www.tkempire.io/kalshi-predictions.html'),navigator:{clipboard:options.clipboard||{writeText:async text=>copied.push(text)}}};
 browser.history={replaceState:(_state,_title,url)=>{browser.location=new URL(url);}};
 const context={document:doc,window:browser,fetch:fetcher,AbortController,setTimeout,clearTimeout,setInterval:fn=>{interval=fn;},Date,Intl,encodeURIComponent,URL,URLSearchParams};
 vm.runInNewContext(script,context);
 return {nodes,copied,browser,get now(){return clock;},tick(ms){clock+=ms;interval();},settle:()=>new Promise(r=>setImmediate(r))};
}
function snapshot(change={}){return {schema_version:2,status:'ok',source:'Kalshi public market data',category:'crypto',asset:'btc',partial:false,series_sampled:1,execution_enabled:false,snapshot_fetched_at:new Date().toISOString(),markets:[{category:'crypto',series_title:'BTC',series_ticker:'KXBTCD',event_ticker:'KXBTCD-QA',title:'Bitcoin price?',outcome:'$100 or above',ticker:'KXBTCD-QA-T100',closes_at:new Date(Date.now()+3600000).toISOString(),yes_bid:.42,yes_ask:.45,last_price:null,rules:'Rules'}],...change};}
const response=data=>({ok:true,json:async()=>data});
const cardTickers=app=>app.nodes.markets.children.map(card=>new URL(card.children.find(n=>n.className==='button market-link').href).searchParams.get('op_market_ticker'));
const preferencesKey='tkempire.kalshi.preferences.v1';
const preferenceFeed=async url=>{
 const query=new URL(url,'https://www.tkempire.io').searchParams,category=query.get('category');
 return response(snapshot({category,asset:category==='crypto'?query.get('asset'):null,markets:[{...snapshot().markets[0],category,volume_24h_contracts:1000}]}));
};

const favoritesKey='tkempire.kalshi.favorites.v1';
const favoriteButton=card=>card.children.find(n=>n.className==='favorite-button');

test('favorite buttons save exact outcomes independently and persist the favorites-only filter through reload',async()=>{
 const base=snapshot().markets[0],second={...base,ticker:'KXBTCD-QA-T200',outcome:'Another threshold'},feed=async()=>response(snapshot({markets:[base,second]}));
 const storage=memoryStorage({'polymarket.favorites':'keep'}),app=setup(feed,'crypto',storage);await app.settle();
 const first=favoriteButton(app.nodes.markets.children[0]),other=favoriteButton(app.nodes.markets.children[1]);
 assert.equal(first.attributes['aria-pressed'],'false');assert.equal(first.disabled,false);first.events.click();
 assert.equal(first.attributes['aria-pressed'],'true');assert.match(first.attributes['aria-label'],/Remove favorite KXBTCD-QA-T100/);assert.equal(other.attributes['aria-pressed'],'false');
 assert.deepEqual(JSON.parse(storage.getItem(favoritesKey)),{version:1,tickers:[base.ticker]});assert.equal(storage.getItem('polymarket.favorites'),'keep');
 app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();assert.deepEqual(cardTickers(app),[base.ticker]);
 const reloaded=setup(feed,'crypto',storage);await reloaded.settle();assert.equal(reloaded.nodes.favoritesOnly.checked,true);assert.deepEqual(cardTickers(reloaded),[base.ticker]);
 favoriteButton(reloaded.nodes.markets.children[0]).events.click();assert.match(reloaded.nodes.markets.text,/No saved favorites match/);assert.equal(reloaded.nodes.favoritesOnly.focused,true);assert.deepEqual(JSON.parse(storage.getItem(favoritesKey)).tickers,[]);
});

test('favorites survive category and asset changes while filtering only the current fresh sample',async()=>{
 const feed=async url=>{const params=new URL(url,'https://www.tkempire.io').searchParams,category=params.get('category'),asset=category==='crypto'?params.get('asset'):null,base=snapshot().markets[0];return response(snapshot({category,asset,markets:[{...base,category,ticker:base.event_ticker+'-'+(asset||category).toUpperCase()}]}));};
 const storage=memoryStorage(),app=setup(feed,'crypto',storage);await app.settle();favoriteButton(app.nodes.markets.children[0]).events.click();
 app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();app.nodes.asset.value='eth';await app.nodes.asset.events.change();assert.match(app.nodes.markets.text,/No saved favorites match/);
 app.nodes.favoritesOnly.checked=false;app.nodes.favoritesOnly.events.change();app.nodes.category.value='weather';await app.nodes.category.events.change();favoriteButton(app.nodes.markets.children[0]).events.click();
 app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();assert.deepEqual(cardTickers(app),['KXBTCD-QA-WEATHER']);
 app.nodes.category.value='crypto';app.nodes.asset.value='btc';await app.nodes.category.events.change();assert.deepEqual(cardTickers(app),['KXBTCD-QA-BTC']);assert.equal(JSON.parse(storage.getItem(favoritesKey)).tickers.length,2);
});

test('favorites combine with search, volume and closing filters; reset and clear retain saved contracts',async()=>{
 const base=snapshot().markets[0],storage=memoryStorage({[favoritesKey]:JSON.stringify({version:1,tickers:[base.ticker]})});
 const app=setup(preferenceFeed,'crypto',storage);await app.settle();app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();
 app.nodes.minVolume.value='1001';app.nodes.minVolume.events.input();assert.match(app.nodes.markets.text,/No saved favorites match/);
 app.nodes.minVolume.value='1000';app.nodes.minVolume.events.input();app.nodes.within24h.checked=true;app.nodes.within24h.events.change();assert.deepEqual(cardTickers(app),[base.ticker]);
 app.nodes.search.value='other';app.nodes.search.events.input();assert.match(app.nodes.markets.text,/No saved favorites match/);app.nodes.search.value='';app.nodes.search.events.input();
 await app.nodes.shareView.events.click();const link=new URL(app.copied[0]);assert.equal(link.searchParams.get('favoritesOnly'),'1');assert.ok(!link.href.includes(base.ticker));
 const recipient=setup(preferenceFeed,'crypto',memoryStorage(),{url:link.href});await recipient.settle();assert.equal(recipient.nodes.favoritesOnly.checked,true);assert.match(recipient.nodes.markets.text,/No saved favorites match/);
 app.nodes.clearFilters.events.click();assert.equal(app.nodes.favoritesOnly.checked,false);assert.equal(JSON.parse(storage.getItem(favoritesKey)).tickers.length,1);
 app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();await app.nodes.resetView.events.click();assert.equal(app.nodes.favoritesOnly.checked,false);assert.equal(JSON.parse(storage.getItem(favoritesKey)).tickers.length,1);assert.equal(favoriteButton(app.nodes.markets.children[0]).attributes['aria-pressed'],'true');
});

test('corrupt, oversized and unsupported favorites are ignored; unavailable storage never blocks quotes',async()=>{
 for(const raw of ['{broken','null',JSON.stringify({version:2,tickers:[]}),JSON.stringify({version:1,tickers:'bad'}),'x'.repeat(130001)]){
  const app=setup(preferenceFeed,'crypto',memoryStorage({[favoritesKey]:raw}));await app.settle();assert.equal(favoriteButton(app.nodes.markets.children[0]).attributes['aria-pressed'],'false');assert.match(app.nodes.favoritesStatus.text,/could not be read/);
 }
 const base=snapshot().markets[0],valid=setup(preferenceFeed,'crypto',memoryStorage({[favoritesKey]:JSON.stringify({version:1,tickers:[null,{},'javascript:evil',base.ticker,base.ticker]})}));await valid.settle();assert.match(valid.nodes.favoritesStatus.text,/1 saved/);
 for(const storage of [{getItem(){throw Error('blocked');},setItem(){throw Error('blocked');}},{getItem:()=>null,setItem(){throw Error('quota');}}]){
  const app=setup(preferenceFeed,'crypto',storage);await app.settle();favoriteButton(app.nodes.markets.children[0]).events.click();assert.match(app.nodes.favoritesStatus.text,/for this visit.*may not survive/);
  app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();assert.deepEqual(cardTickers(app),[base.ticker]);
 }
 const unsafe=setup(async()=>response(snapshot({markets:[{...base,ticker:'bad?value'}]})));await unsafe.settle();const button=favoriteButton(unsafe.nodes.markets.children[0]);assert.equal(button.disabled,true);button.events.click();assert.doesNotMatch(unsafe.nodes.favoritesStatus.text,/Favorite saved/);
});

test('favorites-only cannot resurrect stale quotes or replace loading, failed and genuinely empty states',async()=>{
 let resolve;const storage=memoryStorage({[favoritesKey]:JSON.stringify({version:1,tickers:[snapshot().markets[0].ticker]})}),app=setup(()=>new Promise(r=>resolve=r),'crypto',storage);
 app.nodes.favoritesOnly.checked=true;app.nodes.favoritesOnly.events.change();assert.match(app.nodes.markets.text,/Loading/);
 resolve({ok:false});await app.settle();app.nodes.favoritesOnly.events.change();assert.match(app.nodes.feedStatus.text,/unavailable/);
 const retry=app.nodes.refresh.events.click();resolve(response(snapshot()));await retry;assert.equal(cardTickers(app).length,1);
 app.tick(91000);app.nodes.favoritesOnly.events.change();assert.match(app.nodes.markets.text,/expired/);assert.doesNotMatch(app.nodes.markets.text,/42¢/);
 const empty=setup(async()=>response(snapshot({markets:[]})));await empty.settle();empty.nodes.favoritesOnly.checked=true;empty.nodes.favoritesOnly.events.change();assert.match(empty.nodes.markets.text,/No open contracts/);
});

test('favorites storage is bounded and removing an existing favorite remains possible at the limit',async()=>{
 const tickers=Array.from({length:1000},(_,i)=>'SERIES-EVENT-T'+i),storage=memoryStorage({[favoritesKey]:JSON.stringify({version:1,tickers})}),app=setup(preferenceFeed,'crypto',storage);await app.settle();favoriteButton(app.nodes.markets.children[0]).events.click();assert.match(app.nodes.favoritesStatus.text,/reached 1,000/);assert.equal(JSON.parse(storage.getItem(favoritesKey)).tickers.length,1000);
 const base=snapshot().markets[0];tickers[0]=base.ticker;storage.setItem(favoritesKey,JSON.stringify({version:1,tickers}));const full=setup(preferenceFeed,'crypto',storage);await full.settle();favoriteButton(full.nodes.markets.children[0]).events.click();assert.equal(JSON.parse(storage.getItem(favoritesKey)).tickers.length,999);
});

test('Share view round-trips every category and all selections ahead of saved preferences with exact links',async()=>{
 for(const category of ['crypto','politics','economics','sports','weather']){
  const app=setup(preferenceFeed);await app.settle();app.nodes.asset.value='eth';await app.nodes.asset.events.change();app.nodes.category.value=category;await app.nodes.category.events.change();
  app.nodes.sort.value='closing';app.nodes.sort.events.change();app.nodes.minVolume.value='12.5';app.nodes.minVolume.events.input();app.nodes.within24h.checked=true;app.nodes.within24h.events.change();
  app.nodes.search.value='Bitcoin price?';app.nodes.search.events.input();await app.nodes.shareView.events.click();
  assert.equal(app.copied.length,1);assert.match(app.nodes.shareStatus.text,/View link copied/);assert.equal(app.nodes.shareFallback.hidden,true);
  const link=new URL(app.copied[0]);assert.equal(link.origin,'https://www.tkempire.io');assert.equal(link.pathname,'/kalshi-predictions.html');
  assert.deepEqual([...link.searchParams.keys()],['view','category','asset','sort','minVolume','within24h','favoritesOnly','q']);
  const saved=JSON.stringify({version:1,category:'sports',asset:'sol',sort:'volume',minVolume:'999999',within24h:false}),storage=memoryStorage({[preferencesKey]:saved}),requests=[];
  const opened=setup(async url=>{requests.push(url);return preferenceFeed(url);},'crypto',storage,{url:link.href});await opened.settle();
  for(const id of ['category','asset','sort','minVolume','search'])assert.equal(opened.nodes[id].value,app.nodes[id].value);
  assert.equal(opened.nodes.within24h.checked,true);assert.match(requests[0],new RegExp('category='+category));assert.equal(requests.length,1);
  assert.deepEqual(cardTickers(opened),['KXBTCD-QA-T100']);assert.equal(storage.getItem(preferencesKey),saved);
 }
});

test('shared defaults override saved filters; untrusted parameters cannot change feeds or inject page content',async()=>{
 const storage=memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'weather',asset:'sol',sort:'closing',minVolume:'100',within24h:true})});
 const app=setup(preferenceFeed,'crypto',storage,{url:'https://www.tkempire.io/kalshi-predictions.html?view=1&category=__proto__&asset=evil&sort=bad&minVolume=-1&within24h=true&q=%3Cscript%3E&redirect=https://evil.example'});await app.settle();
 assert.equal(app.nodes.category.value,'crypto');assert.equal(app.nodes.asset.value,'btc');assert.equal(app.nodes.sort.value,'volume');assert.equal(app.nodes.minVolume.value,'');assert.equal(app.nodes.within24h.checked,false);assert.equal(app.nodes.search.value,'<script>');
 await app.nodes.shareView.events.click();assert.doesNotMatch(app.copied[0],/redirect|evil/);assert.equal(new URL(app.copied[0]).searchParams.get('q'),'<script>');
 for(const url of ['?view=99&category=politics','?view=1&q='+'x'.repeat(4096)]){
  const ignored=setup(preferenceFeed,'crypto',storage,{url:'https://www.tkempire.io/kalshi-predictions.html'+url});await ignored.settle();assert.equal(ignored.nodes.category.value,'weather');
 }
});

test('clipboard failures and missing clipboard expose the same safe manually copyable link',async()=>{
 for(const clipboard of [{writeText:async()=>{throw Error('denied');}},{}]){
  const app=setup(preferenceFeed,'crypto',memoryStorage(),{clipboard,url:'https://www.tkempire.io/kalshi-predictions.html?token=do-not-copy#private'});await app.settle();await app.nodes.shareView.events.click();
  assert.match(app.nodes.shareStatus.text,/Copying is unavailable/);assert.equal(app.nodes.shareFallback.hidden,false);assert.match(app.nodes.shareLink.value,/view=1/);assert.doesNotMatch(app.nodes.shareLink.value,/token|private/);
  app.nodes.sort.value='closing';app.nodes.sort.events.change();assert.equal(app.nodes.shareFallback.hidden,true);assert.equal(app.nodes.shareLink.value,'');
 }
});

test('invalid volume cannot be shared even during feed loading or errors; sharing does not request data',async()=>{
 let calls=0,resolve;const app=setup(()=>{calls++;return new Promise(r=>resolve=r);});
 app.nodes.minVolume.value='-1';await app.nodes.shareView.events.click();assert.equal(app.copied.length,0);assert.match(app.nodes.shareStatus.text,/valid minimum/);assert.match(app.nodes.markets.text,/Loading/);
 app.nodes.minVolume.value='';app.nodes.minVolume.validity={badInput:true};await app.nodes.shareView.events.click();assert.equal(app.copied.length,0);
 app.nodes.minVolume.validity={badInput:false};await app.nodes.shareView.events.click();assert.equal(app.copied.length,1);assert.equal(calls,1);
 resolve({ok:false});await app.settle();await app.nodes.shareView.events.click();assert.equal(app.copied.length,2);assert.match(app.nodes.feedStatus.text,/unavailable/);assert.equal(calls,1);
});

test('editing shared views updates reload selections and Reset view removes shared state without affecting other keys',async()=>{
 const storage=memoryStorage({'polymarket.preferences':'keep'}),app=setup(preferenceFeed,'crypto',storage,{url:'https://www.tkempire.io/kalshi-predictions.html?view=1&category=weather&sort=closing&minVolume=100&within24h=1'});await app.settle();
 app.nodes.minVolume.value='20';app.nodes.minVolume.events.input();app.nodes.search.value='price & above';app.nodes.search.events.input();
 const reloaded=setup(preferenceFeed,'crypto',storage,{url:app.browser.location.href});await reloaded.settle();assert.equal(reloaded.nodes.minVolume.value,'20');assert.equal(reloaded.nodes.search.value,'price & above');
 await app.nodes.resetView.events.click();assert.equal(app.browser.location.search,'');assert.equal(storage.getItem(preferencesKey),null);assert.equal(storage.getItem('polymarket.preferences'),'keep');
 const reset=setup(preferenceFeed,'crypto',storage,{url:app.browser.location.href});await reset.settle();assert.equal(reset.nodes.category.value,'crypto');assert.equal(reset.nodes.sort.value,'volume');assert.equal(reset.nodes.minVolume.value,'');assert.equal(reset.nodes.within24h.checked,false);assert.equal(reset.nodes.search.value,'');
});

test('saved category and filters are restored before the first request, with fresh source links',async()=>{
 const storage=memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'weather',asset:'eth',sort:'closing',minVolume:'12.5',within24h:true})}),requests=[];
 const app=setup(async url=>{requests.push(url);return preferenceFeed(url);},'crypto',storage);await app.settle();
 assert.equal(requests.length,1);assert.match(requests[0],/category=weather/);assert.doesNotMatch(requests[0],/asset=/);
 assert.equal(app.nodes.category.value,'weather');assert.equal(app.nodes.asset.value,'eth');assert.equal(app.nodes.sort.value,'closing');
 assert.equal(app.nodes.minVolume.value,'12.5');assert.equal(app.nodes.within24h.checked,true);assert.equal(app.nodes.assetControl.hidden,true);
 assert.equal(cardTickers(app).length,1);assert.match(app.nodes.preferencesStatus.text,/remembered in this browser/);
});
test('selection changes survive a new page instance without touching other provider preferences',async()=>{
 const storage=memoryStorage({'polymarket.preferences':'keep-me'}),app=setup(preferenceFeed,'crypto',storage);await app.settle();
 app.nodes.asset.value='sol';await app.nodes.asset.events.change();app.nodes.category.value='economics';await app.nodes.category.events.change();
 app.nodes.sort.value='closing';app.nodes.sort.events.change();app.nodes.minVolume.value='25.75';app.nodes.minVolume.events.input();app.nodes.within24h.checked=true;app.nodes.within24h.events.change();
 const reloaded=setup(preferenceFeed,'crypto',storage);await reloaded.settle();
 for(const [id,value] of [['asset','sol'],['category','economics'],['sort','closing'],['minVolume','25.75']])assert.equal(reloaded.nodes[id].value,value);
 assert.equal(reloaded.nodes.within24h.checked,true);assert.equal(storage.getItem('polymarket.preferences'),'keep-me');
 assert.deepEqual(Object.keys(JSON.parse(storage.getItem(preferencesKey))).sort(),['version','category','asset','sort','minVolume','within24h','favoritesOnly'].sort());
});
test('invalid, oversized and unsupported saved preferences use safe defaults',async()=>{
 for(const raw of ['{broken',JSON.stringify(null),JSON.stringify([]),'x'.repeat(2049),JSON.stringify({version:99,category:'weather'}),JSON.stringify({version:1,category:'__proto__',asset:'javascript:',sort:'invalid',minVolume:'-1',within24h:'false'})]){
  const app=setup(preferenceFeed,'crypto',memoryStorage({[preferencesKey]:raw}));await app.settle();
  assert.equal(app.nodes.category.value,'crypto');assert.equal(app.nodes.asset.value,'btc');assert.equal(app.nodes.sort.value,'volume');assert.equal(app.nodes.minVolume.value,'');assert.equal(app.nodes.within24h.checked,false);
  assert.match(app.nodes.feedStatus.text,/Kalshi snapshot/);
 }
 const app=setup(preferenceFeed,'crypto',memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'politics',minVolume:Infinity,within24h:false})}));await app.settle();
 assert.equal(app.nodes.category.value,'politics');assert.equal(app.nodes.minVolume.value,'');
});
test('blocked or full browser storage leaves the live research page usable',async()=>{
 for(const storage of [{getItem(){throw Error('blocked');},setItem(){throw Error('blocked');}},{getItem:()=>null,setItem(){throw Error('quota');}}]){
  const app=setup(preferenceFeed,'crypto',storage);await app.settle();app.nodes.sort.value='closing';app.nodes.sort.events.change();
  assert.match(app.nodes.preferencesStatus.text,/last for this visit/);assert.equal(cardTickers(app).length,1);assert.match(app.nodes.sortStatus.text,/soonest/);
 }
});
test('an invalid minimum draft cannot replace the last valid saved filter',async()=>{
 const storage=memoryStorage(),app=setup(preferenceFeed,'crypto',storage);await app.settle();
 app.nodes.minVolume.value='50';app.nodes.minVolume.events.input();app.nodes.minVolume.value='-1';app.nodes.minVolume.events.input();
 app.nodes.category.value='weather';await app.nodes.category.events.change();
 const reloaded=setup(preferenceFeed,'crypto',storage);await reloaded.settle();assert.equal(reloaded.nodes.minVolume.value,'50');assert.equal(reloaded.nodes.category.value,'weather');
});
test('Clear filters persists the reset while retaining the category and sort order',async()=>{
 const storage=memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'sports',asset:'eth',sort:'closing',minVolume:'100',within24h:true})});
 const app=setup(preferenceFeed,'crypto',storage);await app.settle();app.nodes.clearFilters.events.click();
 const reloaded=setup(preferenceFeed,'crypto',storage);await reloaded.settle();
 assert.equal(reloaded.nodes.minVolume.value,'');assert.equal(reloaded.nodes.within24h.checked,false);assert.equal(reloaded.nodes.category.value,'sports');assert.equal(reloaded.nodes.sort.value,'closing');assert.equal(reloaded.nodes.asset.value,'eth');
});

test('Reset view removes only Kalshi preferences, restores defaults and keeps exact links after reload',async()=>{
 const storage=memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'weather',asset:'eth',sort:'closing',minVolume:'100',within24h:true}),'polymarket.preferences':'keep-me'}),requests=[];
 const fetcher=async url=>{requests.push(url);return preferenceFeed(url);};
 const app=setup(fetcher,'crypto',storage);await app.settle();app.nodes.search.value='draft';app.nodes.minVolume.value='-1';app.nodes.minVolume.events.input();
 await app.nodes.resetView.events.click();
 for(const [id,value] of [['category','crypto'],['asset','btc'],['sort','volume'],['minVolume',''],['search','']])assert.equal(app.nodes[id].value,value);
 assert.equal(app.nodes.within24h.checked,false);assert.equal(app.nodes.minVolume.attributes['aria-invalid'],'false');assert.equal(app.nodes.filterError.text,'');
 assert.equal(storage.getItem(preferencesKey),null);assert.equal(storage.getItem('polymarket.preferences'),'keep-me');assert.match(requests.at(-1),/category=crypto&asset=btc/);
 assert.match(app.nodes.preferencesStatus.text,/Saved Kalshi selections cleared/);assert.deepEqual(cardTickers(app),['KXBTCD-QA-T100']);
 const reloaded=setup(fetcher,'crypto',storage);await reloaded.settle();assert.equal(reloaded.nodes.category.value,'crypto');assert.equal(reloaded.nodes.sort.value,'volume');assert.equal(reloaded.nodes.minVolume.value,'');assert.equal(reloaded.nodes.within24h.checked,false);
 app.nodes.sort.value='closing';app.nodes.sort.events.change();assert.equal(JSON.parse(storage.getItem(preferencesKey)).minVolume,'');
});

test('Reset view replaces a pending feed, ignores late responses and can recover from a feed error',async()=>{
 const pending=[],app=setup(url=>new Promise(resolve=>pending.push({url,resolve})));
 app.nodes.category.value='weather';const weather=app.nodes.category.events.change();
 const reset=app.nodes.resetView.events.click();assert.match(app.nodes.markets.text,/Loading/);assert.equal(app.nodes.assetControl.hidden,false);
 pending[2].resolve(response(snapshot()));await reset;
 pending[1].resolve(response(snapshot({category:'weather',asset:null,markets:[]})));await weather;
 pending[0].resolve(response(snapshot({markets:[]})));await app.settle();assert.deepEqual(cardTickers(app),['KXBTCD-QA-T100']);
 const failed=app.nodes.refresh.events.click();pending[3].resolve({ok:false});await failed;assert.match(app.nodes.feedStatus.text,/unavailable/);
 const retry=app.nodes.resetView.events.click();pending[4].resolve(response(snapshot()));await retry;assert.equal(cardTickers(app).length,1);
});

test('Reset view remains usable when storage cannot be cleared and explains reload limitations',async()=>{
 const storage=memoryStorage({[preferencesKey]:JSON.stringify({version:1,category:'sports',sort:'closing'})});storage.removeItem=()=>{throw Error('blocked');};
 const app=setup(preferenceFeed,'crypto',storage);await app.settle();await app.nodes.resetView.events.click();
 assert.equal(app.nodes.category.value,'crypto');assert.equal(app.nodes.sort.value,'volume');assert.equal(cardTickers(app).length,1);
 assert.match(app.nodes.preferencesStatus.text,/could not be cleared.*may return on reload/);
});

test('volume and rolling closing filters combine with search, sorting and exact links at the 24-hour boundary',async()=>{
 let resolve,calls=0;const app=setup(()=>{calls++;return new Promise(r=>resolve=r);});
 const base=snapshot().markets[0],day=86400000;
 const contract=(suffix,volume,offset)=>({...base,ticker:'KXBTCD-QA-'+suffix,volume_24h_contracts:volume,closes_at:new Date(app.now+offset).toISOString()});
 resolve(response(snapshot({markets:[contract('A',100,3600000),contract('B',10,7200000),contract('C',null,3600000),contract('D',0,10800000),contract('E',1000,day+1),contract('F',50,day)]})));await app.settle();
 app.nodes.minVolume.value='50';app.nodes.minVolume.events.input();app.nodes.within24h.checked=true;app.nodes.within24h.events.change();
 assert.deepEqual(cardTickers(app),['KXBTCD-QA-A','KXBTCD-QA-F']);assert.match(app.nodes.sortStatus.text,/Closing within the next 24 hours/);
 app.nodes.sort.value='closing';app.nodes.sort.events.change();assert.deepEqual(cardTickers(app),['KXBTCD-QA-A','KXBTCD-QA-F']);
 app.nodes.search.value='QA-F';app.nodes.search.events.input();assert.deepEqual(cardTickers(app),['KXBTCD-QA-F']);
 app.nodes.clearFilters.events.click();assert.equal(app.nodes.minVolume.value,'');assert.equal(app.nodes.within24h.checked,false);
 assert.equal(app.nodes.sort.value,'closing');assert.equal(app.nodes.search.value,'QA-F');assert.deepEqual(cardTickers(app),['KXBTCD-QA-F']);
 app.nodes.search.value='';app.nodes.search.events.input();app.nodes.minVolume.value='0';app.nodes.minVolume.events.input();
 assert.equal(cardTickers(app).length,5);assert.ok(!cardTickers(app).includes('KXBTCD-QA-C'));assert.equal(calls,1);
});
test('minimum validation, decimal quantities, empty results and clearing the filter never fabricate matches',async()=>{
 const base=snapshot().markets[0];const app=setup(async()=>response(snapshot({markets:[{...base,volume_24h_contracts:12.5}]})));await app.settle();
 app.nodes.minVolume.value='12.5';app.nodes.minVolume.events.input();assert.equal(cardTickers(app).length,1);
 app.nodes.minVolume.value='12.51';app.nodes.minVolume.events.input();assert.match(app.nodes.markets.text,/No matching/);assert.match(app.nodes.feedStatus.text,/Kalshi snapshot/);
 for(const value of ['-1','NaN','Infinity','1e999','100000000000001']){
  app.nodes.minVolume.value=value;app.nodes.minVolume.events.input();assert.match(app.nodes.filterError.text,/Minimum volume must be/);assert.match(app.nodes.markets.text,/Enter a valid/);assert.equal(app.nodes.minVolume.attributes['aria-invalid'],'true');
 }
 app.nodes.minVolume.value='';app.nodes.minVolume.validity={badInput:true};app.nodes.minVolume.events.input();assert.match(app.nodes.filterError.text,/Minimum volume must be/);
 app.nodes.minVolume.validity={badInput:false};app.nodes.clearFilters.events.click();assert.equal(cardTickers(app).length,1);assert.equal(app.nodes.filterError.text,'');assert.equal(app.nodes.minVolume.attributes['aria-invalid'],'false');
});
test('closing window uses server-adjusted time and admits contracts as they enter the next 24 hours',async()=>{
 let resolve;const app=setup(()=>new Promise(r=>resolve=r));
 resolve(response(snapshot({markets:[{...snapshot().markets[0],closes_at:new Date(app.now+86401000).toISOString()}]})));await app.settle();
 app.nodes.within24h.checked=true;app.nodes.within24h.events.change();assert.match(app.nodes.markets.text,/No matching/);
 app.tick(2000);assert.equal(cardTickers(app).length,1);
 app.tick(90000);app.nodes.minVolume.events.input();app.nodes.within24h.events.change();assert.match(app.nodes.markets.text,/expired/);
});

test('volume and closing sorts reorder the current sample with deterministic ties and exact links',async()=>{
 const base=snapshot().markets[0],close=Date.now()+3600000;
 const contract=(suffix,volume,hours)=>({...base,ticker:'KXBTCD-QA-'+suffix,volume_24h_contracts:volume,closes_at:new Date(close+hours*3600000).toISOString()});
 const data=[contract('A',10,3),contract('B',100,1),contract('C',10,1),contract('D',null,0),contract('E',0,0),contract('F',10,1)];
 let calls=0;const app=setup(async()=>{calls++;return response(snapshot({markets:data}));});await app.settle();
 assert.deepEqual(cardTickers(app),['B','C','F','A','E','D'].map(s=>'KXBTCD-QA-'+s));
 app.nodes.sort.value='closing';app.nodes.sort.events.change();
 assert.deepEqual(cardTickers(app),['E','D','B','C','F','A'].map(s=>'KXBTCD-QA-'+s));
 assert.match(app.nodes.sortStatus.text,/soonest closing first within this sample/);assert.equal(calls,1);
 app.nodes.search.value='QA-C';app.nodes.search.events.input();assert.deepEqual(cardTickers(app),['KXBTCD-QA-C']);
 app.nodes.search.value='';app.nodes.search.events.input();assert.equal(cardTickers(app)[0],'KXBTCD-QA-E');
 app.nodes.sort.value='volume';app.nodes.sort.events.change();assert.equal(cardTickers(app)[0],'KXBTCD-QA-B');assert.equal(calls,1);
});
test('sort selection survives refresh, category and asset changes',async()=>{
 let app;const fetcher=async()=>{
  const category=app?.nodes.category.value||'crypto';
  return response(snapshot({category,asset:category==='crypto'?(app?.nodes.asset.value||'btc'):null,markets:[{...snapshot().markets[0],category}]}));
 };
 app=setup(fetcher);await app.settle();app.nodes.sort.value='closing';app.nodes.sort.events.change();app.nodes.minVolume.value='0';app.nodes.within24h.checked=true;
 await app.nodes.refresh.events.click();assert.equal(app.nodes.sort.value,'closing');assert.match(app.nodes.sortStatus.text,/soonest/);
 app.nodes.category.value='weather';await app.nodes.category.events.change();assert.equal(app.nodes.sort.value,'closing');assert.match(app.nodes.sortStatus.text,/soonest/);
 app.nodes.category.value='crypto';app.nodes.asset.value='eth';await app.nodes.asset.events.change();assert.equal(app.nodes.sort.value,'closing');assert.match(app.nodes.sortStatus.text,/soonest/);
 assert.equal(app.nodes.minVolume.value,'0');assert.equal(app.nodes.within24h.checked,true);
});
test('search preserves loading and failed states; refresh can recover',async()=>{
 let resolve;const app=setup(()=>new Promise(r=>resolve=r));
 app.nodes.search.events.input();app.nodes.sort.events.change();app.nodes.minVolume.events.input();app.nodes.within24h.events.change();assert.match(app.nodes.markets.text,/Loading/);assert.equal(app.nodes.refresh.disabled,true);
 resolve({ok:false});await app.settle();app.nodes.search.events.input();app.nodes.sort.events.change();app.nodes.minVolume.events.input();app.nodes.within24h.events.change();assert.match(app.nodes.markets.text,/unavailable/);
 const reload=app.nodes.refresh.events.click();resolve(response(snapshot()));await reload;
 assert.match(app.nodes.markets.text,/Bitcoin price/);assert.equal(app.nodes.refresh.disabled,false);
});
test('expired snapshots clear quotes and search cannot resurrect them',async()=>{
 const app=setup(async()=>response(snapshot()));await app.settle();
 app.tick(91000);app.nodes.search.events.input();app.nodes.sort.events.change();assert.match(app.nodes.markets.text,/expired/);assert.doesNotMatch(app.nodes.markets.text,/42¢/);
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
