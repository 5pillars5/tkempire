(()=>{"use strict";
const listeners=new Set();
let state={health:null,status:null,openTrades:[],updatedAt:null,error:null};
let quotes={prices:null,at:0};
const QUOTE_ASSETS=["BNB","SOL","APT"];
const fmtQuote=n=>"$"+new Intl.NumberFormat("en-US",{maximumFractionDigits:n<1?4:n<100?3:2}).format(n);
function fresh(v){const t=typeof v==='string'?Date.parse(v):NaN,age=(typeof tkNow==='function'?tkNow():Date.now())-t;return Number.isFinite(t)&&age>=-30000&&age<=120000;}
function validHealth(h){return h&&h.schema_version===1&&h.source==='GENESIS_PAPER_PUBLIC_SUMMARY'&&h.engine?.mode==='paper'&&fresh(h.served_at)&&h.open_trades?.details_public===false;}
function validStatus(s){return s&&s.schema_version===1&&s.source==='GENESIS_PAPER_AGGREGATE'&&s.engine?.mode==='paper'&&fresh(s.updated_at);}
async function getJSON(url){const r=await fetch(url,{cache:"no-store"});if(!r.ok)throw new Error('PAPER_API_UNAVAILABLE');return r.json();}
function normalize(health,status){return {health:validHealth(health)?health:null,status:validStatus(status)?status:null,openTrades:[],updatedAt:new Date().toISOString(),error:null};}
function emit(){listeners.forEach(fn=>{try{fn(state)}catch(e){console.error("GenesisLive listener",e)}});window.dispatchEvent(new CustomEvent("genesis:live",{detail:state}));renderStrip();}
function renderStrip(){
 let el=document.getElementById("genesis-live-strip");
 if(!el){el=document.createElement("div");el.id="genesis-live-strip";el.className="genesis-live-strip";const nav=document.querySelector(".empire-global-nav,nav");if(nav)nav.insertAdjacentElement("afterend",el);else document.body.prepend(el);}
 const inner=document.createElement('div');inner.className='genesis-live-strip__inner';
 const label=document.createElement('b');label.textContent='GENESIS PAPER';inner.appendChild(label);
 const status=document.createElement('span');
 if(!validHealth(state.health)){status.textContent='Paper status unavailable or stale; no live execution inferred.';}
 else{
  const count=state.health.open_trades?.count;
  const verified=Number.isSafeInteger(count)&&count>=0&&count<=100000;
  status.textContent=verified?(count+' reported open PAPER position'+(count===1?'':'s')+' · details private'):'Position count unavailable · details private';
 }
 inner.appendChild(status);
 // Indicative Hyperliquid perp mids for the Genesis universe (not fills, not orders).
 const qfresh=quotes.prices&&Date.now()-quotes.at<=45000;
 const q=document.createElement('span');q.className='gls-quotes';
 const ql=document.createElement('b');ql.textContent='HYPERLIQUID MID';q.appendChild(ql);
 QUOTE_ASSETS.forEach(a=>{const v=qfresh?quotes.prices[a]:undefined;const item=document.createElement('span');item.className='gls-quote';
  const sym=document.createElement('em');sym.textContent=a;item.appendChild(sym);
  item.appendChild(document.createTextNode(' '+(typeof v==='number'&&Number.isFinite(v)&&v>0?fmtQuote(v):'—')));q.appendChild(item);});
 inner.appendChild(q);
 el.replaceChildren(inner);
}
let refreshing=false;
async function refresh(){
 if(refreshing||document.hidden)return;refreshing=true;
 try{let health,status;
 if(window.EmpireDataHub){const p=await window.EmpireDataHub.dashboard("live");health=p.health?.code===200?p.health.body:null;status=p.aggregate?.code===200?p.aggregate.body:null;}
 else [health,status]=await Promise.all([getJSON("/api/health"),getJSON("/api/genesis/status")]);
 state=normalize(health,status);emit();return Boolean(state.health||state.status);}
 catch(e){state={health:null,status:null,openTrades:[],error:'API_UNAVAILABLE',updatedAt:new Date().toISOString()};emit();return false;}
 finally{refreshing=false;}
}
async function refreshQuotes(){
 try{const r=window.EmpireDataHub?await window.EmpireDataHub.prices():await fetch("/api/genesis/prices",{cache:"no-store",headers:{Accept:"application/json"}});
  if(!r.ok)throw new Error("QUOTES_UNAVAILABLE");
  const d=await r.json(),t=Date.parse(d.retrieved_at),server=Date.parse(r.headers.get("Date")||"");
  const skew=(Number.isFinite(server)?server:Date.now())-t;
  if(d.status!=="ok"||d.source!=="HYPERLIQUID_PERP_MID"||!Number.isFinite(t)||Math.abs(skew)>30000||!d.prices||typeof d.prices!=="object")throw new Error("QUOTES_INVALID");
  quotes={prices:d.prices,at:r.receivedAt??Date.now()};
 }catch(e){quotes={prices:null,at:0};}
 renderStrip();return Boolean(quotes.prices);
}
window.GenesisLive={getState:()=>state,refresh,subscribe(fn){listeners.add(fn);if(state.health)fn(state);return()=>listeners.delete(fn)}};
function start(){if(window.EmpireDataHub){window.EmpireDataHub.visiblePoll(refresh,5000);window.EmpireDataHub.visiblePoll(refreshQuotes,15000);}else{refresh();setInterval(()=>{if(!document.hidden)refresh()},5000);refreshQuotes();setInterval(()=>{if(!document.hidden)refreshQuotes()},15000);}}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start,{once:true});
else start();
})();