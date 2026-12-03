(() => {
'use strict';
const $=id=>document.getElementById(id), FRESH_MS=90000;
const state={poly:null,kalshi:null};let busy=false;
const nf=new Intl.NumberFormat(undefined,{maximumFractionDigits:1}), cents=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=1?nf.format(x*100)+'¢':'—';
const count=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0?nf.format(x):'—';
const time=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toLocaleString():'Unavailable';
function node(tag,text,cls){const el=document.createElement(tag);if(text!==null)el.textContent=text;if(cls)el.className=cls;return el;}
function fresh(d){const t=Date.parse(d?.snapshot_fetched_at);return Number.isFinite(t)&&Date.now()-t>=-10000&&Date.now()-t<FRESH_MS;}
function searchText(r){return [r.title,r.league,r.series_title,r.series_ticker,r.ticker,r.outcome,...(Array.isArray(r.markets)?r.markets.map(m=>m.question):[])].filter(v=>typeof v==='string').join(' ').toLowerCase();}
function polyCard(e){
  const card=node('article',null,'sport-card');
  card.append(node('h3',e.title),node('p',[e.league,e.ended?'Reported ended':e.live?'Reported in progress':e.source_status||'Game status unavailable'].filter(Boolean).join(' · '),'sport-meta'));
  card.append(node('p','Score: '+(e.reported_score||'Unavailable')+(e.reported_period?' · '+e.reported_period:'')+(e.reported_elapsed?' · '+e.reported_elapsed:''),'sport-score'));
  card.append(node('p','Start: '+time(e.start_at),'sport-meta'),node('p','24h reported volume: '+count(e.volume_24h),'sport-meta'));
  if(Array.isArray(e.markets)&&e.markets.length){const detail=node('details',null);detail.append(node('summary','Market details ('+e.markets.length+' of '+e.market_count+')'));
    for(const m of e.markets){const p=node('div',null,'sport-market');p.append(node('strong',m.question),node('p',m.outcomes.map(o=>o.name+': '+cents(o.price)).join(' · ')),node('p','24h reported volume: '+count(m.volume_24h),'sport-meta'));detail.append(p);}card.append(detail);}
  if(typeof e.slug==='string'&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.slug)){const a=node('a','Source event');a.href='https://polymarket.com/event/'+e.slug;a.rel='noopener noreferrer';card.append(a);}
  return card;
}
function kalshiCard(m){
  const card=node('article',null,'sport-card');
  card.append(node('h3',m.title),node('p',[m.series_title,m.outcome].filter(Boolean).join(' · '),'sport-meta'),node('p','Yes bid / ask: '+cents(m.yes_bid)+' / '+cents(m.yes_ask)),node('p','24h volume: '+count(m.volume_24h_contracts)+' contracts','sport-meta'),node('p','Closes: '+time(m.closes_at),'sport-meta'));
  if(m.rules){const details=node('details',null);details.append(node('summary','Contract rule excerpt'),node('p',m.rules));card.append(details);}
  return card;
}
function render(){
  const q=$('sportSearch').value.trim().toLowerCase(), provider=$('sportProvider').value;
  let shown=0;
  for(const k of ['poly','kalshi']){
    const d=state[k], target=$(k+'Rows'), status=$(k+'Status'), isPoly=k==='poly', valid=fresh(d);
    $(k+'Section').hidden=provider!=='all'&&provider!==k;
    target.setAttribute('aria-busy',String(busy));
    target.replaceChildren();
    const rows=valid?(isPoly?d.events:d.markets):[];
    $(k+'Count').textContent=valid?count(rows.length):'—';
    if(isPoly)$('liveCount').textContent=valid?count(rows.filter(x=>x.live&&!x.ended).length):'—';
    if(!valid){
      status.textContent=busy?'Loading fresh data…':d?'Snapshot expired; refresh required':'Feed unavailable; no data inferred';
      target.append(node('p',busy?'Retrieving public snapshot…':'No verified current sample.','sport-note'));continue;
    }
    status.textContent='Fetched '+time(d.snapshot_fetched_at)+(d.partial?' · Partial sample':'')+(isPoly&&d.excluded?' · '+d.excluded+' excluded':'');
    const filtered=rows.filter(r=>!q||searchText(r).includes(q));
    if(!$(k+'Section').hidden)shown+=filtered.length;
    if(!filtered.length)target.append(node('p',q?'No matches in this sample.':'No validated rows in this sample.','sport-note'));
    else for(const row of filtered)target.append(isPoly?polyCard(row):kalshiCard(row));
  }
  $('sportFilterStatus').textContent=shown+' sampled rows shown. Events and contracts are different record types.';
}
async function fetchFeed(path,key){
  const ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),14000);
  try{
    const r=await fetch(path,{cache:'no-store',signal:ctl.signal});if(!r.ok)throw Error('feed');
    const d=await r.json(),rows=key==='poly'?d.events:d.markets;
    if(d.status!=='ok'||d.execution_enabled!==false||!fresh(d)||!Array.isArray(rows)||rows.length>(key==='poly'?24:60)||(key==='kalshi'&&d.category!=='sports'))throw Error('schema');
    state[key]=d;
  }catch{state[key]=null;}finally{clearTimeout(timer);}
}
async function refresh(){
  if(busy)return;busy=true;$('sportRefresh').disabled=true;render();
  await Promise.all([fetchFeed('/api/sports-research','poly'),fetchFeed('/api/kalshi-predictions?category=sports','kalshi')]);
  busy=false;$('sportRefresh').disabled=false;render();
}
$('sportRefresh').addEventListener('click',refresh);$('sportSearch').addEventListener('input',render);$('sportProvider').addEventListener('change',render);
setInterval(()=>{if(!document.hidden)refresh();},60000);
setInterval(()=>{if(!busy&&Object.values(state).some(d=>d&&!fresh(d))){for(const k of Object.keys(state))if(state[k]&&!fresh(state[k]))state[k]=null;render();}},5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){render();refresh();}});
refresh();
})();
