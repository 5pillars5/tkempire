(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  let markets=[],controller,request=0,fetchedAt=0,state='loading';
  const now=()=>typeof window.tkNow==='function'?window.tkNow():Date.now();
  function el(tag,text,cls){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;}
  function cents(n){return typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=1?new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(n*100)+'¢':'—';}
  function time(value){const d=new Date(value);return Number.isFinite(d.getTime())?d.toLocaleString(): 'Unavailable';}
  function render(){
    if(state!=='ready')return;
    if(now()-fetchedAt>90000){expire();return;}
    markets=markets.filter(m=>Date.parse(m.closes_at)>now());
    const query=$('search').value.trim().toLowerCase(),list=markets.filter(m=>(m.title+' '+m.outcome+' '+m.ticker).toLowerCase().includes(query));
    $('markets').replaceChildren();
    if(!list.length){$('markets').append(el('p',markets.length?'No matching contracts in this sample.':'No open contracts were returned in this sample.','empty'));return;}
    for(const m of list){
      const card=el('article',undefined,'market');card.append(el('div','KALSHI · PUBLIC EXCHANGE','eyebrow'),el('h3',m.title),el('div',m.outcome,'outcome'));
      const prices=el('dl',undefined,'quotes');
      for(const [label,n] of [['Yes bid',m.yes_bid],['Yes ask',m.yes_ask],['Last trade',m.last_price]]){const item=el('div');item.append(el('dt',label),el('dd',cents(n)));prices.append(item);}
      card.append(prices,el('p','Closes '+time(m.closes_at)),el('p','24h volume: '+(typeof m.volume_24h_contracts==='number'?m.volume_24h_contracts.toLocaleString()+' contracts':'Unavailable')),el('p','Contract: '+m.ticker));
      if(m.rules){const rules=el('details');rules.append(el('summary','Settlement rules excerpt'),el('p',m.rules));card.append(rules);}
      card.append(el('p','Coinbase listing: unverified. Check on Coinbase.'));
      $('markets').append(card);
    }
  }
  function expire(){
    markets=[];fetchedAt=0;state='expired';
    $('markets').replaceChildren(el('p','This snapshot has expired. Refresh to retrieve a new exchange snapshot.','empty'));
    $('feedStatus').textContent='Snapshot expired · refresh for new data';
  }
  async function load(){
    const current=++request,asset=$('asset').value;controller?.abort();controller=new AbortController();
    state='loading';markets=[];fetchedAt=0;$('coverage').textContent='A bounded sample of public Kalshi contracts. Coinbase listings are unverified.';$('markets').replaceChildren(el('p','Loading public market data…','empty'));
    $('markets').setAttribute('aria-busy','true');$('refresh').disabled=true;$('feedStatus').textContent='Checking Kalshi’s public exchange feed…';
    const activeController=controller;
    const timeout=setTimeout(()=>activeController.abort(),12000);
    try{
      const response=await fetch('/api/coinbase-predictions?asset='+encodeURIComponent(asset),{cache:'no-store',signal:controller.signal});
      if(!response.ok)throw Error('unavailable');const data=await response.json();
      if(current!==request)return;
      const stamp=Date.parse(data.snapshot_fetched_at),age=now()-stamp;
      if(data.status!=='ok'||data.schema_version!==1||data.source!=='Kalshi public market data'||data.asset!==asset||data.execution_enabled!==false||data.coinbase_availability!=='unverified'||!Array.isArray(data.markets)||data.markets.length>60||!Number.isFinite(stamp)||age>90000||age < -30000)throw Error('invalid_snapshot');
      markets=data.markets;fetchedAt=stamp;state='ready';render();
      $('feedStatus').textContent='Kalshi snapshot fetched '+time(data.snapshot_fetched_at)+' · '+markets.length+' sampled contracts';
      $('coverage').textContent='Bounded sample of open '+asset.toUpperCase()+' contracts, ordered by reported 24-hour contract volume within the sample. '+(data.more_available?'More contracts exist beyond this sample. ':'')+'Coinbase listings and fees must be checked on Coinbase.';
    }catch(error){
      if(current!==request)return;
      state='error';markets=[];fetchedAt=0;$('markets').replaceChildren(el('p','Market data is unavailable. Try Refresh, or browse Coinbase directly.','empty'));
      $('feedStatus').textContent='Feed unavailable · no current quotes displayed';
    }finally{clearTimeout(timeout);if(current===request){$('refresh').disabled=false;$('markets').setAttribute('aria-busy','false');}}
  }
  $('asset').addEventListener('change',load);$('refresh').addEventListener('click',load);$('search').addEventListener('input',render);
  setInterval(()=>{if(state==='ready'){
    if(now()-fetchedAt>90000)expire();
    else if(markets.some(m=>Date.parse(m.closes_at)<=now()))render();
  }},1000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state==='ready')render();});
  load();
})();
