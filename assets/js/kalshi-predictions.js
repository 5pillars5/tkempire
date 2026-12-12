(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const categories={crypto:'Crypto',politics:'Politics',economics:'Economics',sports:'Sports',weather:'Weather'};
  const PREFERENCES_KEY='tkempire.kalshi.preferences.v1';
  const FAVORITES_KEY='tkempire.kalshi.favorites.v1',MAX_FAVORITES=1000;
  const validTicker=value=>typeof value==='string'&&/^[A-Z0-9][A-Z0-9.\-]{0,119}$/.test(value);
  let favorites=new Set();
  const validMinimum=value=>typeof value==='string'&&(value===''||(/^\d+(?:\.\d*)?$|^\.\d+$/.test(value)&&Number.isFinite(Number(value))&&Number(value)>=0&&Number(value)<=1e14));
  let rememberedMinimum='';
  let markets=[],controller,request=0,fetchedAt=0,state='loading',lastClosingCutoff=0;
  const weatherEngine=window.TKWeatherContracts;
  let matchingWeather=new Map(),weatherCards=[],weatherExpiry=Infinity;
  const DAY=24*60*60*1000;
  const now=()=>typeof window.tkNow==='function'?window.tkNow():Date.now();
  function el(tag,text,cls){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
  function cents(n){return typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=1?new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(n*100)+'¢':'—';}
  function time(value){const d=new Date(value);return Number.isFinite(d.getTime())?d.toLocaleString(): 'Unavailable';}
  function storageStatus(available){
    const message=available?'Selections are remembered in this browser.':'Browser storage is unavailable. Selections will last for this visit.';
    if($('preferencesStatus').textContent!==message)$('preferencesStatus').textContent=message;
  }
  function restorePreferences(){
    try{
      const raw=window.localStorage.getItem(PREFERENCES_KEY);storageStatus(true);
      if(!raw||raw.length>2048)return;
      const preferences=JSON.parse(raw);
      if(!preferences||typeof preferences!=='object'||Array.isArray(preferences)||preferences.version!==1)return;
      if(typeof preferences.category==='string'&&Object.hasOwn(categories,preferences.category))$('category').value=preferences.category;
      if(['btc','eth','sol'].includes(preferences.asset))$('asset').value=preferences.asset;
      if(['volume','closing'].includes(preferences.sort))$('sort').value=preferences.sort;
      if(validMinimum(preferences.minVolume))$('minVolume').value=rememberedMinimum=preferences.minVolume;
      if(typeof preferences.within24h==='boolean')$('within24h').checked=preferences.within24h;
      if(typeof preferences.favoritesOnly==='boolean')$('favoritesOnly').checked=preferences.favoritesOnly;
    }catch(error){
      // Corrupt JSON can be ignored; unavailable storage must not block the public feed.
      if(!(error instanceof SyntaxError))storageStatus(false);
    }
  }
  function rememberPreferences(){
    clearShareFeedback();syncSharedUrl();
    const minimum=$('minVolume').value.trim();
    if(!$('minVolume').validity?.badInput&&validMinimum(minimum))rememberedMinimum=minimum;
    const preferences={version:1,
      category:Object.hasOwn(categories,$('category').value)?$('category').value:'crypto',
      asset:['btc','eth','sol'].includes($('asset').value)?$('asset').value:'btc',
      sort:$('sort').value==='closing'?'closing':'volume',minVolume:rememberedMinimum,
      within24h:$('within24h').checked===true,favoritesOnly:$('favoritesOnly').checked===true};
    try{window.localStorage.setItem(PREFERENCES_KEY,JSON.stringify(preferences));storageStatus(true);}
    catch{storageStatus(false);}
  }
  function restoreFavorites(){
    try{
      const raw=window.localStorage.getItem(FAVORITES_KEY);
      if(raw){
        if(raw.length>130000)throw Error('oversized');
        const saved=JSON.parse(raw);
        if(saved?.version!==1||!Array.isArray(saved.tickers)||saved.tickers.length>MAX_FAVORITES)throw Error('invalid_favorites');
        favorites=new Set(saved.tickers.filter(validTicker));
      }
      $('favoritesStatus').textContent=favorites.size+' saved favorites in this browser.';
    }catch{$('favoritesStatus').textContent='Saved favorites could not be read. Favorites are available for this visit.';}
  }
  function toggleFavorite(m,button){
    if(!marketUrl(m))return;
    const removing=favorites.has(m.ticker);
    if(!removing&&favorites.size>=MAX_FAVORITES){$('favoritesStatus').textContent='You have reached 1,000 favorites. Remove a favorite before adding another.';return;}
    if(removing)favorites.delete(m.ticker);else favorites.add(m.ticker);
    try{
      window.localStorage.setItem(FAVORITES_KEY,JSON.stringify({version:1,tickers:[...favorites]}));
      $('favoritesStatus').textContent=(removing?'Favorite removed. ':'Favorite saved. ')+favorites.size+' saved favorites in this browser.';
    }catch{$('favoritesStatus').textContent='Favorite '+(removing?'removed':'added')+' for this visit. Browser storage is unavailable; changes may not survive reload.';}
    if($('favoritesOnly').checked){render();$('favoritesOnly').focus();}
    else updateFavoriteButton(m,button);
  }
  function updateFavoriteButton(m,button){
    const saved=favorites.has(m.ticker);button.textContent=saved?'★ Favorited':'☆ Favorite';
    button.setAttribute('aria-pressed',saved?'true':'false');
    button.setAttribute('aria-label',(saved?'Remove favorite ':'Add favorite ')+m.ticker);
  }
  function restoreSharedView(){
    const search=window.location?.search;
    if(!search||search.length>4096)return;
    const params=new URLSearchParams(search);if(params.get('view')!=='1')return;
    $('category').value=Object.hasOwn(categories,params.get('category'))?params.get('category'):'crypto';
    $('asset').value=['btc','eth','sol'].includes(params.get('asset'))?params.get('asset'):'btc';
    $('sort').value=params.get('sort')==='closing'?'closing':'volume';
    const minimum=params.get('minVolume');$('minVolume').value=rememberedMinimum=validMinimum(minimum)?minimum:'';
    $('within24h').checked=params.get('within24h')==='1';$('search').value=(params.get('q')||'').slice(0,120);
    $('favoritesOnly').checked=params.get('favoritesOnly')==='1';
  }
  function viewUrl(){
    const url=new URL('/kalshi-predictions.html',window.location.origin);
    const fields={view:'1',category:$('category').value,asset:$('asset').value,sort:$('sort').value,
      minVolume:$('minVolume').value.trim(),within24h:$('within24h').checked?'1':'0',favoritesOnly:$('favoritesOnly').checked?'1':'0',q:$('search').value.slice(0,120)};
    for(const [key,value] of Object.entries(fields))url.searchParams.set(key,value);
    return url.href;
  }
  function syncSharedUrl(reset=false){
    if(!window.location?.search)return;
    const url=new URL(window.location.href);if(url.searchParams.get('view')!=='1')return;
    if(reset)for(const key of ['view','category','asset','sort','minVolume','within24h','favoritesOnly','q'])url.searchParams.delete(key);
    try{window.history.replaceState(null,'',reset?url.href:viewUrl());}catch{/* View controls still work if URL updates are blocked. */}
  }
  function clearShareFeedback(){
    $('shareStatus').textContent='';$('shareFallback').hidden=true;$('shareLink').value='';
  }
  $('shareView').addEventListener('click',async()=>{
    clearShareFeedback();
    if($('minVolume').validity?.badInput||!validMinimum($('minVolume').value.trim())){
      $('shareStatus').textContent='Enter a valid minimum volume before sharing this view.';return;
    }
    const link=viewUrl();
    try{await window.navigator.clipboard.writeText(link);$('shareStatus').textContent='View link copied. Opens these selections with fresh market data.';}
    catch{$('shareLink').value=link;$('shareFallback').hidden=false;$('shareStatus').textContent='Copying is unavailable. Copy the view link below.';}
  });
  function marketUrl(m){
    const valid=v=>typeof v==='string'&&/^[A-Z0-9][A-Z0-9.\-]{0,119}$/.test(v);
    if(!valid(m.series_ticker)||!valid(m.event_ticker)||!valid(m.ticker)||
      !m.event_ticker.startsWith(m.series_ticker+'-')||!m.ticker.startsWith(m.event_ticker+'-'))return null;
    // Kalshi resolves the event ID to its canonical slug and selects this exact outcome.
    return 'https://kalshi.com/markets/'+m.series_ticker.toLowerCase()+'/market/'+m.event_ticker.toLowerCase()+'?op_market_ticker='+encodeURIComponent(m.ticker);
  }
  function weatherSignal(m,node){
    const contract=m.weather_contract,entry=matchingWeather.get(contract?.location_id);
    const result=weatherEngine&&(weatherEngine.evaluateWithSources||weatherEngine.evaluate)(contract,entry?.data,now());
    node.replaceChildren(el('h4','Weather prediction signal'));
    const bid=m.yes_bid,ask=m.yes_ask;
    const valid=n=>typeof n==='number'&&Number.isFinite(n)&&n>0&&n<1;
    node.append(el('p','Market-implied YES: '+(valid(bid)&&valid(ask)&&bid<=ask?new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(bid*100)+'–'+new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(ask*100)+'% (bid–ask, before fees)':'Unavailable · two-sided quote required')));
    if(contract?.status==='matched')node.append(el('p','Matched rules: '+contract.report_code+' · '+contract.date+' · '+contract.metric+' · '+(contract.operator==='between'?contract.lower+' to '+contract.upper:contract.operator==='greater'?'> '+contract.lower:'< '+contract.upper)+' '+contract.unit));
    if(entry?.status==='loading'){node.append(el('p','Loading matching station forecast…'));return;}
    if(result?.observed_rainfall){const o=result.observed_rainfall;node.append(el('p','NWS observed precipitation so far: '+new Intl.NumberFormat(undefined,{maximumFractionDigits:3}).format(o.value)+' in'+(o.trace?' (trace treated as zero)':'')+' · through '+time(o.ends_at)+' · preliminary report'));}
    if(result?.status==='indicative'){
      node.append(el('strong',(result.basis==='observed_rainfall'?'Observed rainfall leans ':'Forecast leans ')+result.side+' · '+(result.confidence==='very_low'?'Very low':'Low')+' confidence'),el('p',(result.basis==='observed_rainfall'?'Observed precipitation: ':result.basis==='observed_plus_forecast'?'Observed + remaining NWS forecast: ':'NWS forecast: ')+new Intl.NumberFormat(undefined,{maximumFractionDigits:3}).format(result.value)+' '+result.unit));
      const details=el('details');details.append(el('summary','Why confidence is limited'),el('p',result.coverage),el('p',result.reason),el('p','Forecast updated '+time(result.issued_at)));node.append(details);
    }else if(result?.status==='conflict')node.append(el('strong','Forecasts disagree · Very low confidence'),el('p',result.reason));
    else node.append(el('strong','Signal withheld · Confidence unavailable'),el('p',result?.reason||contract?.reason||'Weather contract matching is unavailable.'));
    if(result?.sources?.length){
      node.append(el('p',result.agreement+' · '+result.product_count+' comparable '+(result.product_count===1?'product':'products')+' / '+result.provider_count+' '+(result.provider_count===1?'provider':'providers')+'.'));
      const details=el('details');details.append(el('summary','Compare forecast sources'));
      for(const source of result.sources){
        details.append(el('p',source.name+': '+(source.status==='ok'?new Intl.NumberFormat(undefined,{maximumFractionDigits:3}).format(source.value)+' '+source.unit+' · '+source.side+' · updated '+time(source.issued_at):source.reason)));
      }
      details.append(el('p','Hourly-sample extremes may differ from reported daily extremes. Agreement is corroboration, not measured accuracy or a win probability.'));
      node.append(details);
    }
  }
  function updateWeatherCards(){
    if(state!=='ready'||$('category').value!=='weather')return;
    for(const {market,node} of weatherCards)weatherSignal(market,node);
    const future=Array.from(matchingWeather.values()).flatMap(v=>[v.data?.expires_at,v.data?.forecast?.valid_until,v.data?.rainfall_observation?.valid_until,...(Array.isArray(v.data?.comparison_sources)?v.data.comparison_sources:[]).map(s=>s?.valid_until)]).map(Date.parse).filter(n=>Number.isFinite(n)&&n>now());
    weatherExpiry=future.length?Math.min(...future):Infinity;
  }
  async function loadMatchingWeather(current,active){
    if(!weatherEngine)return;
    const ids=[...new Set(markets.filter(m=>m.weather_contract?.status==='matched').map(m=>m.weather_contract.location_id))];
    for(const id of ids)matchingWeather.set(id,{status:'loading'});
    updateWeatherCards();let next=0;
    await Promise.all(Array.from({length:Math.min(2,ids.length)},async()=>{
      while(next<ids.length&&current===request){
        const id=ids[next++],local=new AbortController(),abort=()=>local.abort(),timer=setTimeout(abort,13000);
        active.signal.addEventListener('abort',abort,{once:true});
        try{
          if(active.signal.aborted)throw Error('aborted');
          const response=await fetch('/api/weather-signals?location='+encodeURIComponent(id),{cache:'no-store',signal:local.signal});
          if(!response.ok)throw Error('weather_unavailable');const data=await response.json();
          if(current!==request)return;
          matchingWeather.set(id,{status:'ready',data});
        }catch{if(current!==request)return;matchingWeather.set(id,{status:'unavailable'});}
        finally{clearTimeout(timer);active.signal.removeEventListener('abort',abort);}
        updateWeatherCards();
      }
    }));
  }
  // One validation gate for both the visible load and the silent background refresh.
  function validSnapshot(data,category,asset,stamp,age){return !(data.status!=='ok'||data.schema_version!==2||data.source!=='Kalshi public market data'||data.category!==category||data.asset!==asset||data.execution_enabled!==false||typeof data.partial!=='boolean'||!Array.isArray(data.markets)||data.markets.length>60||data.markets.some(m=>!m||m.category!==category)||!Number.isFinite(stamp)||age>90000||age < -30000);}
  let backgroundBusy=false;
  // Keep the list's height while it has no fresh content, so the page never collapses under a reader.
  function holdHeight(){const box=$('markets');if(!box||!box.style||typeof box.getBoundingClientRect!=='function')return;const h=box.getBoundingClientRect().height;if(h>0)box.style.minHeight=Math.round(h)+'px';}
  function releaseHeight(){const box=$('markets');if(box&&box.style)box.style.minHeight='';}
  // Background refreshes keep the order the reader is looking at: known contracts stay where they are and
  // new ones go to the end. Changing sort, filters or category, or tapping Refresh, re-sorts normally.
  let shownOrder=null,keepOrder=false;
  function render(){
    if(state!=='ready')return;
    const sticky=keepOrder&&shownOrder;keepOrder=false;
    if(now()-fetchedAt>90000){expire();return;}
    const currentTime=now();markets=markets.filter(m=>Date.parse(m.closes_at)>currentTime);
    const volume=m=>typeof m.volume_24h_contracts==='number'&&Number.isFinite(m.volume_24h_contracts)?m.volume_24h_contracts:-1;
    const rawMinimum=$('minVolume').value.trim(),minimum=rawMinimum===''?null:Number(rawMinimum),withinDay=$('within24h').checked;
    const invalid=$('minVolume').validity?.badInput||!validMinimum(rawMinimum);
    $('filterError').textContent=invalid?'Minimum volume must be a number from 0 to 100,000,000,000,000 contracts.':'';
    $('minVolume').setAttribute('aria-invalid',invalid?'true':'false');
    lastClosingCutoff=currentTime+DAY;
    if(invalid){$('markets').replaceChildren(el('p','Enter a valid minimum volume to filter this sample.','empty'));$('sortStatus').textContent='Check the minimum volume filter.';return;}
    const query=$('search').value.trim().toLowerCase(),list=markets.filter(m=>
      (m.title+' '+m.outcome+' '+m.ticker).toLowerCase().includes(query)&&
      (minimum===null||volume(m)>=minimum)&&(!withinDay||Date.parse(m.closes_at)<=lastClosingCutoff)&&(!$('favoritesOnly').checked||favorites.has(m.ticker)));
    const byVolume=(a,b)=>volume(b)-volume(a),byClose=(a,b)=>Date.parse(a.closes_at)-Date.parse(b.closes_at);
    const soonest=$('sort').value==='closing';
    list.sort((a,b)=>(soonest?byClose(a,b)||byVolume(a,b):byVolume(a,b)||byClose(a,b))||a.ticker.localeCompare(b.ticker));
    if(sticky){const pos=t=>shownOrder.has(t)?shownOrder.get(t):Infinity;list.sort((a,b)=>pos(a.ticker)-pos(b.ticker));}  // stable sort keeps the normal order among new contracts
    shownOrder=new Map(list.map((m,i)=>[m.ticker,i]));
    $('sortStatus').textContent='Showing '+list.length+' of '+markets.length+' contracts · '+(soonest?'soonest closing first':'highest 24-hour volume first')+' within this sample.'+(minimum!==null?' Minimum 24-hour volume: '+minimum.toLocaleString()+' contracts.':'')+(withinDay?' Closing within the next 24 hours.':'')+($('favoritesOnly').checked?' Favorites only.':'');
    $('markets').replaceChildren();releaseHeight();
    weatherCards=[];
    if(!list.length){$('markets').append(el('p',markets.length?($('favoritesOnly').checked?'No saved favorites match this sample and its filters. Turn off Favorites only to save contracts; try another category or asset to find other favorites.':'No matching contracts in this sample. Adjust the filters or search to see more results.'):'No open contracts were returned in this sample.','empty'));return;}
    for(const m of list){
      const card=el('article',undefined,'market');card.append(el('div','KALSHI · '+categories[m.category].toUpperCase(),'eyebrow'),el('h3',m.title),el('div',m.outcome,'outcome'));
      const prices=el('dl',undefined,'quotes');
      for(const [label,n] of [['Yes bid',m.yes_bid],['Yes ask',m.yes_ask],['Last trade',m.last_price]]){const item=el('div');item.append(el('dt',label),el('dd',cents(n)));prices.append(item);}
      card.append(prices,el('p','Closes '+time(m.closes_at)),el('p','24h volume: '+(typeof m.volume_24h_contracts==='number'?m.volume_24h_contracts.toLocaleString()+' contracts':'Unavailable')),el('p','Series: '+m.series_title),el('p','Contract: '+m.ticker));
      if(m.category==='weather'){
        const signal=el('section',undefined,'weather-contract-signal');weatherSignal(m,signal);weatherCards.push({market:m,node:signal});card.append(signal);
      }
      if(m.rules){const rules=el('details');rules.append(el('summary','Settlement rules excerpt'),el('p',m.rules));card.append(rules);}
      const href=marketUrl(m);
      const favorite=el('button',undefined,'favorite-button');favorite.type='button';updateFavoriteButton(m,favorite);
      favorite.disabled=!href;favorite.addEventListener('click',()=>toggleFavorite(m,favorite));card.append(favorite);
      if(href){
        const link=el('a','Open exact market on Kalshi ↗','button market-link');
        link.href=href;link.target='_blank';link.rel='noopener noreferrer';
        link.setAttribute('aria-label','Open exact Kalshi market '+m.ticker+' (opens in a new tab)');card.append(link);
      }else card.append(el('p','Exact market link unavailable.','muted'));
      $('markets').append(card);
    }
  }
  function expire(){
    markets=[];fetchedAt=0;state='expired';matchingWeather.clear();weatherCards=[];weatherExpiry=Infinity;controller?.abort();
    holdHeight();
    $('markets').replaceChildren(el('p','This snapshot has expired. Refresh to retrieve a new exchange snapshot.','empty'));
    $('feedStatus').textContent='Snapshot expired · refresh for new data';
    $('sortStatus').textContent='Refresh to sort a new sample.';
  }
  async function load(options){
    const background=!!(options&&options.background)&&state==='ready';
    const current=++request,category=$('category').value,asset=category==='crypto'?$('asset').value:null;controller?.abort();controller=new AbortController();
    if(background)return refreshInBackground(current,category,asset);
    $('assetControl').hidden=category!=='crypto';$('asset').disabled=category!=='crypto';$('marketHeading').textContent=categories[category]+' contracts';
    state='loading';markets=[];fetchedAt=0;matchingWeather=new Map();weatherCards=[];weatherExpiry=Infinity;$('coverage').textContent='A bounded sample of public Kalshi '+categories[category].toLowerCase()+' contracts.';$('markets').replaceChildren(el('p','Loading public market data…','empty'));
    $('sortStatus').textContent='Sorting applies to the current sample.';
    $('filterError').textContent='';
    $('markets').setAttribute('aria-busy','true');$('refresh').disabled=true;$('feedStatus').textContent='Checking Kalshi’s public exchange feed…';
    const activeController=controller;
    const timeout=setTimeout(()=>activeController.abort(),15000);
    try{
      const response=await fetch('/api/kalshi-predictions?category='+encodeURIComponent(category)+(asset?'&asset='+encodeURIComponent(asset):''),{cache:'no-store',signal:controller.signal});
      if(!response.ok)throw Error('unavailable');const data=await response.json();
      if(current!==request)return;
      const stamp=Date.parse(data.snapshot_fetched_at),age=now()-stamp;
      if(!validSnapshot(data,category,asset,stamp,age))throw Error('invalid_snapshot');
      markets=data.markets;fetchedAt=stamp;state='ready';render();
      if(category==='weather')void loadMatchingWeather(current,activeController);
      $('feedStatus').textContent=(data.partial?'Partial feed · '+data.unavailable_series+' series unavailable · ':'')+categories[category]+' · Kalshi snapshot fetched '+time(data.snapshot_fetched_at)+' · '+markets.length+' sampled contracts';
      $('coverage').textContent='Sampled open '+(asset?asset.toUpperCase():categories[category])+' contracts from '+data.series_sampled+' series. The feed selects up to 60 contracts by reported 24-hour volume; filtering and sorting apply only to those returned contracts, not the full Kalshi catalog. '+(category!=='crypto'?'Up to eight series are selected by reported lifetime series volume. ':'')+(data.more_available?'More contracts exist beyond this sample. ':'')+(data.partial?'Some series could not be retrieved; coverage is reduced. ':'')+'Review complete contract terms and trading fees on Kalshi.';
    }catch(error){
      if(current!==request)return;
      state='error';markets=[];fetchedAt=0;$('markets').replaceChildren(el('p','Market data is unavailable. Try Refresh, or browse Kalshi directly.','empty'));
      $('feedStatus').textContent='Feed unavailable · no current quotes displayed';
    }finally{clearTimeout(timeout);if(current===request){$('refresh').disabled=false;$('markets').setAttribute('aria-busy','false');}}
  }
  // Silent refresh before the 90 s expiry: the current cards stay until a validated snapshot replaces
  // them in one synchronous render, so a reader's place in the list is never lost to a reload.
  async function refreshInBackground(current,category,asset){
    const activeController=controller,timeout=setTimeout(()=>activeController.abort(),15000);
    try{
      const response=await fetch('/api/kalshi-predictions?category='+encodeURIComponent(category)+(asset?'&asset='+encodeURIComponent(asset):''),{cache:'no-store',signal:activeController.signal});
      if(!response.ok)throw Error('unavailable');const data=await response.json();
      if(current!==request||state!=='ready')return;
      const stamp=Date.parse(data.snapshot_fetched_at),age=now()-stamp;
      if(!validSnapshot(data,category,asset,stamp,age))throw Error('invalid');
      markets=data.markets;fetchedAt=stamp;matchingWeather=new Map();weatherExpiry=Infinity;keepOrder=true;render();
      if(category==='weather')void loadMatchingWeather(current,activeController);
      $('feedStatus').textContent=(data.partial?'Partial feed · '+data.unavailable_series+' series unavailable · ':'')+categories[category]+' · Kalshi snapshot fetched '+time(data.snapshot_fetched_at)+' · '+markets.length+' sampled contracts';
    }catch{/* keep the current snapshot until it expires; expiry is still enforced */}
    finally{clearTimeout(timeout);}
  }
  $('category').addEventListener('change',()=>{rememberPreferences();return load();});$('asset').addEventListener('change',()=>{rememberPreferences();return load();});$('refresh').addEventListener('click',load);$('search').addEventListener('input',()=>{clearShareFeedback();syncSharedUrl();render();});$('sort').addEventListener('change',()=>{rememberPreferences();render();});
  $('minVolume').addEventListener('input',()=>{rememberPreferences();render();});$('within24h').addEventListener('change',()=>{rememberPreferences();render();});
  $('favoritesOnly').addEventListener('change',()=>{rememberPreferences();render();});
  $('clearFilters').addEventListener('click',()=>{$('minVolume').value='';$('within24h').checked=false;$('favoritesOnly').checked=false;$('filterError').textContent='';rememberPreferences();render();});
  $('resetView').addEventListener('click',()=>{
    $('category').value='crypto';$('asset').value='btc';$('sort').value='volume';
    $('minVolume').value='';rememberedMinimum='';$('within24h').checked=false;$('favoritesOnly').checked=false;$('search').value='';
    $('minVolume').setAttribute('aria-invalid','false');$('filterError').textContent='';
    clearShareFeedback();syncSharedUrl(true);
    try{window.localStorage.removeItem(PREFERENCES_KEY);$('preferencesStatus').textContent='View reset. Saved Kalshi selections cleared.';}
    catch{$('preferencesStatus').textContent='View reset for this visit. Browser storage could not be cleared; saved selections may return on reload.';}
    return load();
  });
  setInterval(()=>{if(state==='ready'){
    if(now()>=weatherExpiry)updateWeatherCards();
    if(now()-fetchedAt>90000)expire();
    else if(now()-fetchedAt>60000&&!document.hidden&&!backgroundBusy){backgroundBusy=true;load({background:true}).finally(()=>{backgroundBusy=false;});}
    else if(markets.some(m=>Date.parse(m.closes_at)<=now())||$('within24h').checked&&markets.some(m=>Date.parse(m.closes_at)>lastClosingCutoff&&Date.parse(m.closes_at)<=now()+DAY))render();
  }},1000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state==='ready')render();});
  restorePreferences();restoreSharedView();restoreFavorites();load();
})();
