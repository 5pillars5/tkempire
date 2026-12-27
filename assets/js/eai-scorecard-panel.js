/* EAI scorecard display. Read-only, isolated from chart/scanner strategy. */
(function(){
'use strict';
const byId=id=>document.getElementById(id),scope=byId('epScope'),grid=byId('epGrid'),meta=byId('epMeta'),note=byId('epNote');
if(!scope||!grid||!meta||!note)return;
let data=null;
const number=(v,places=0)=>Number.isFinite(v)?v.toLocaleString('en-US',{minimumFractionDigits:places,maximumFractionDigits:places}):'—';
const percent=v=>Number.isFinite(v)?number(v,1)+'%':'—';
const risk=v=>Number.isFinite(v)?(v>0?'+':'')+number(v,3)+'R':'—';
function element(tag,value,cls){const e=document.createElement(tag);e.textContent=value;if(cls)e.className=cls;return e;}
function current(){const p=document.querySelector('#chTabs [aria-pressed="true"]')?.dataset.p,t=document.querySelector('#tfTabs [aria-pressed="true"]')?.dataset.tf;return 'chart:'+p+'|'+t;}
function title(k){const [kind,v]=k.split(':');if(kind==='asset')return v+' · all tracked timeframes';if(kind==='tf')return v.toUpperCase()+' · all assets';if(kind==='grade')return v==='plus'?'Enhanced B+/S+':'Standard B/S';return k;}
function card(id,label,m,live){
  const el=byId(id);el.replaceChildren(element('h3',label));
  if(!m){el.append(element('p','No qualifying sample for this scope.','small'));return;}
  el.append(element('div',percent(m.win_rate_pct),'eprate'),element('p',m.closed?'Net-positive closed setups (excludes exact scratches)':'No closed setups yet','small'));
  const dl=element('dl','');
  const fields=[['Closed',number(m.closed)],['Wins / losses / scratches',[m.wins,m.losses,m.scratches].map(x=>number(x)).join(' / ')]];
  if(live)fields.push(['Observed',number(m.observed)],['Awaiting scored close',number(m.awaiting_scored_close)]);
  fields.push(['TP1 / TP2 / TP3',[m.tp1_pct,m.tp2_pct,m.tp3_pct].map(percent).join(' / ')],['Net result',risk(m.total_r)],['Average per setup',risk(m.expectancy_r)],['Profit factor',number(m.profit_factor,2)]);
  for(const [k,v] of fields)dl.append(element('dt',k),element('dd',v));
  el.append(dl);if(m.closed<30)el.append(element('p','Small sample — descriptive only.','small'));
}
const dollars=v=>(v<0?'−':'+')+'$'+number(Math.abs(v),2);
function costs(c){
  const el=byId('epCost');if(!el)return;el.hidden=!c;if(!c)return;
  const part=(name,p)=>name+': '+(p.all_taker?dollars(p.all_taker.avg_usd)+' average per setup ('+number(p.trades)+' closed'+(p.all_taker.avg_usd_95ci?'; 95% interval '+p.all_taker.avg_usd_95ci.map(dollars).join(' to '):'')+')':'not enough closed setups');
  el.textContent='At Coinbase spot fees ('+number(c.taker_rate*100,2)+'% each way), B+ buys at $'+number(c.trade_usd)+' each. '+part('Backtest',c.backtest)+'. '+part('Observed',c.live)+'. Slippage not included.';
}
function render(){
  if(!data)return;const k=scope.value==='current'?current():scope.value;
  card('epLive','Observed paper record',data.live.display.scopes[k],true);
  card('epBack','Historical backtest',data.backtest.display.scopes[k],false);
  const ci=data.backtest.overall?.expectancy_95ci_r;
  note.textContent='Research only; 0.09% modeled round-trip fees; excludes funding, additional slippage and depth. R = initial risk. '+(k==='all'&&Array.isArray(ci)?'Historical expectancy 95% interval: '+risk(ci[0])+' to '+risk(ci[1])+'. ':'')+'Archive through '+(data.live.display.archive_through||'not available')+'; unmatched closing groups: '+number(data.live.display.unmatched_terminal)+'. No live execution.';
  costs(data.coinbase_spot);
  grid.hidden=false;
}
async function load(){
  try{const r=await fetch('/api/eai-scorecard',{cache:'no-store',headers:{Accept:'application/json'}}),d=await r.json();
    if(!r.ok||d.status!=='ok'||!d.live?.display?.scopes||!d.backtest?.display?.scopes){data=null;grid.hidden=true;costs(null);meta.textContent=d.status==='scorecard_not_published'?'Awaiting first scorecard publication.':'Scorecard unavailable — no estimates shown.';return;}
    data=d;const selected=scope.value;
    scope.replaceChildren(new Option('All setups','all'),new Option('Current chart','current'));
    const ks=new Set([...Object.keys(d.live.display.scopes),...Object.keys(d.backtest.display.scopes)]);
    for(const k of [...ks].filter(k=>/^(asset|tf|grade):/.test(k)).sort())scope.add(new Option(title(k),k));
    if([...scope.options].some(o=>o.value===selected))scope.value=selected;
    meta.textContent=(d.preview?'Preview snapshot · ':d.stale?'Stale report · ':'Published · ')+d.generated_at+(d.stale&&d.preview?' · stale':'');
    render();
  }catch{data=null;grid.hidden=true;costs(null);meta.textContent='Scorecard unavailable — no estimates shown.';}
}
scope.addEventListener('change',render);
const t=byId('chTitle');if(t)new MutationObserver(()=>{if(scope.value==='current')render();}).observe(t,{childList:true,characterData:true,subtree:true});
let loading=false;async function refresh(){if(loading||document.hidden)return;loading=true;try{await load()}finally{loading=false}}
refresh();setInterval(refresh,300000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
})();
