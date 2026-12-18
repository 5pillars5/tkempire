'use strict';
/* EAI setup scanner and alert planner (pure functions, no I/O).
 * Uses the same walk-forward chart-setup logic as the EAI Live Deck (assets/js/eai-setups.js).
 * Only CLOSED candles count for alerts: the newest (forming) candle is never used.
 * Chart study for research: not a Genesis signal, not advice, no execution. */
const S=require('../../assets/js/eai-setups.js');
const T=require('./trades.js');
const {EAI_UNIVERSE}=require('../../lib/eai-market-core.js');
const TFS=Object.freeze({'1h':3600000,'4h':14400000,'1d':86400000});
const TFL=Object.freeze({'1h':'1H','4h':'4H','1d':'1D'});
const HTF=Object.freeze({'1h':'4h','4h':'1d','1d':null});
const RECENT_CANDLES=T.MAX_HOLD+10; // setups this recent are followed until their trade closes
const ACTIVE_CANDLES=12;      // a setup older than this no longer shows as live on the board

function round(v){if(!Number.isFinite(v))return null;const a=Math.abs(v);const d=a>=1000?2:a>=1?4:a>=.01?6:8;return Number(v.toFixed(d));}

// One pair/timeframe: latest setup for the board, plus every alertable event.
function grader(tf,closed,htfCandles){
  const h=HTF[tf];
  if(!h)return S.makeGrader(closed,TFS[tf]);
  return Array.isArray(htfCandles)&&htfCandles.length?S.makeGrader(closed,TFS[tf],htfCandles,TFS[h]):()=>'standard';
}
function analyse(pair,tf,candles,now,htfCandles){
  const step=TFS[tf];
  if(!Array.isArray(candles)||candles.length<30)return {entry:null,events:[]};
  // Drop the forming candle if present, then treat the series as fully closed.
  const closed=candles.filter(k=>k.t+step<=now);
  if(closed.length<30)return {entry:null,events:[]};
  const series=closed.concat([{...closed.at(-1),t:closed.at(-1).t+step}]); // sentinel "live" candle, never used
  const g=grader(tf,closed,htfCandles);
  const e50=S.ema(closed,50),e200=S.ema(closed,200);
  const setups=S.computeSetups(series).map(z=>({...S.withTargets(z,series),grade:g(z),gated:S.gated(z,closed,e50,e200)}));
  const lastIdx=closed.length-1,events=[];
  let latest=null;
  for(const z of setups){
    if(z.i<lastIdx-RECENT_CANDLES)continue;
    const o=T.simulate(z,closed);
    const base=pair+'|'+tf+'|'+z.t;
    const setupAt=closed[z.i].t+step;
    events.push({id:base+'|setup',type:'setup',at:setupAt,pair,tf,side:z.side,grade:z.grade,kind:z.kind,level:round(z.level),touches:z.touches,
      entry:round(z.entry),stop:round(z.stop),targets:z.targets.map(round),gated:z.gated});
    for(const h of o.hits)events.push({id:base+'|tp'+h.n,type:'tp',n:h.n,at:closed[h.i].t+step,pair,tf,side:z.side,entry:round(z.entry),price:round(z.targets[h.n-1])});
    if(o.stop)events.push({id:base+'|stop',type:'stop',at:closed[o.stop.i].t+step,pair,tf,side:z.side,entry:round(z.entry),price:round(z.stop),after_tp:o.hits.length,pnl_r:o.pnl_r,result:o.result});
    if(o.expire)events.push({id:base+'|expire',type:'expire',at:closed[o.expire.i].t+step,pair,tf,side:z.side,entry:round(z.entry),price:round(o.expire.price),after_tp:o.hits.length,pnl_r:o.pnl_r,result:o.result});
    if(o.hits.length===3)events.at(-1).pnl_r=o.pnl_r,events.at(-1).result=o.result;
    const status=o.stop?(o.hits.length?'stopped after TP'+o.hits.length:'stopped'):o.hits.length===3?'TP3 reached':o.expire?'time exit':o.hits.length?'TP'+o.hits.length+' reached':'open';
    latest={side:z.side,grade:z.grade,gated:z.gated,kind:z.kind,level:round(z.level),touches:z.touches,entry:round(z.entry),stop:round(z.stop),
      targets:z.targets.map(round),confirmed_at:new Date(setupAt).toISOString(),age_candles:lastIdx-z.i,
      status,tp_hits:o.hits.length,stopped:!!o.stop,closed:o.closed};
  }
  const active=!!latest&&!latest.closed&&latest.age_candles<=ACTIVE_CANDLES;
  return {entry:{pair,tf,last_close:round(closed.at(-1).c),closed_at:new Date(closed.at(-1).t+step).toISOString(),
    setup:active?latest:null},events};
}

// sets: {BTC:{'1h':[candles],...},...}. Missing/failed series are simply absent.
function scan(sets,now){
  const board=[],events=[],coverage=[];
  for(const pair of EAI_UNIVERSE)for(const tf of Object.keys(TFS)){
    const c=sets?.[pair]?.[tf];
    if(!Array.isArray(c)){coverage.push({pair,tf,status:'unavailable'});continue;}
    const r=analyse(pair,tf,c,now,HTF[tf]?sets?.[pair]?.[HTF[tf]]:null);
    if(!r.entry){coverage.push({pair,tf,status:'insufficient'});continue;}
    coverage.push({pair,tf,status:'ok'});board.push(r.entry);events.push(...r.events);
  }
  events.sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
  return {board,events,coverage};
}

function initialLedger(nowIso){return {schema_version:1,initialized_at:nowIso,acknowledged:{}};}
function validLedger(l){return l&&l.schema_version===1&&l.acknowledged&&typeof l.acknowledged==='object'&&!Array.isArray(l.acknowledged);}
// New, unacknowledged events that are still fresh enough to be worth sending.
function planDelivery(events,ledger,now,{maxAgeMs=3*3600000,limit=10}={}){
  if(!validLedger(ledger))throw Error('INVALID_DELIVERY_LEDGER');
  const fresh=events.filter(e=>e.type!=='expire'&&!Object.hasOwn(ledger.acknowledged,e.id)&&e.at<=now&&now-e.at<=maxAgeMs);
  return fresh.slice(0,limit);
}
// Acknowledge ids; also silently acknowledge anything too old to send, and prune after 45 days.
function acknowledge(ledger,ids,now){
  const out={schema_version:1,initialized_at:ledger.initialized_at,acknowledged:{}};
  const cutoff=now-45*86400000;
  for(const [k,v] of Object.entries(ledger.acknowledged))if(Date.parse(v)>=cutoff)out.acknowledged[k]=v;
  const at=new Date(now).toISOString();for(const id of ids)out.acknowledged[id]=at;
  return out;
}
function staleIds(events,ledger,now,maxAgeMs=3*3600000){return events.filter(e=>!Object.hasOwn(ledger.acknowledged,e.id)&&(e.type==='expire'||now-e.at>maxAgeMs)).map(e=>e.id);}

// ---- Permanent history (step 1) ----
// Every event from ARCHIVE_START on is kept forever in daily files, merged by id (never overwritten).
// observed_at / lag_ms record when the scanner first saw it, so live-observed results can be told
// apart from anything reconstructed after an outage.
const ARCHIVE_START=Date.UTC(2026,11,9);
function dayOf(ms){return new Date(ms).toISOString().slice(0,10);}
function archiveGroups(events,now){
  const g=new Map();
  for(const e of events){if(e.at<ARCHIVE_START||e.at>now)continue;const d=dayOf(e.at);if(!g.has(d))g.set(d,[]);g.get(d).push(e);}
  return g;
}
function mergeDay(existing,day,events,now){
  const base=existing&&existing.schema_version===1&&existing.day===day&&Array.isArray(existing.events)?existing:{schema_version:1,source:'EAI_SETUP_HISTORY',day,events:[]};
  const seen=new Set(base.events.map(e=>e.id)),added=[];
  for(const e of events){if(seen.has(e.id))continue;seen.add(e.id);added.push({...e,at_iso:new Date(e.at).toISOString(),observed_at:new Date(now).toISOString(),lag_ms:now-e.at});}
  if(!added.length)return {archive:base,added};
  const merged={...base,updated_at:new Date(now).toISOString(),events:[...base.events,...added].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id))};
  return {archive:merged,added};
}

const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
function fmt(v){if(!Number.isFinite(v))return '—';const a=Math.abs(v);return a>=1000?v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}):a>=1?v.toFixed(4):v.toFixed(a<.1?6:5);}
function pctFrom(entry,v){if(!Number.isFinite(entry)||!Number.isFinite(v)||!entry)return '';const d=(v-entry)/entry*100;return (d>=0?'+':'')+d.toFixed(1)+'%';}
const KIND={'support bounce':'Support bounce','breakout':'Breakout','resistance rejection':'Resistance rejection','breakdown':'Breakdown'};
const FOOT='⚠️ Chart study, not a Genesis signal · Paper research only · Not advice\n👑 TK Empire — Built for Legacy';
// One Telegram message per event, in the TK Empire signal style.
function describe(e){
  const pair=esc(e.pair)+' · '+TFL[e.tf],B=e.side==='BUY';
  if(e.type==='setup'){
    const P=e.grade==='plus',trend=HTF[e.tf]?TFL[HTF[e.tf]]+' trend':'1D trend (EMA200)';
    return '⚡ <b>TK EMPIRE SETUP</b> ⚡\n'+
      (B?'🟢 <b>BUY':'🔴 <b>SELL')+(P?'+':'')+'</b> — '+pair+'  |  '+(P?(B?'📈':'📉')+' with the '+trend:'➖ standard grade')+'\n\n'+
      '💰 Entry:   <b>$'+fmt(e.entry)+'</b>\n'+
      e.targets.map((t,i)=>'🎯 TP'+(i+1)+' (⅓): $'+fmt(t)+'  ('+pctFrom(e.entry,t)+')').join('\n')+'\n'+
      '🛡 Stop:    $'+fmt(e.stop)+'  ('+pctFrom(e.entry,e.stop)+')\n'+
      '🔍 Edge:    '+esc(KIND[e.kind]||e.kind)+' at $'+fmt(e.level)+' · '+e.touches+' touches'+(P?' · with the '+trend:'')+'\n\n'+FOOT;
  }
  if(e.type==='tp')return '✅ <b>TP'+e.n+' HIT</b> — '+pair+'\n'+(B?'Buy':'Sell')+' from $'+fmt(e.entry)+' → $'+fmt(e.price)+'  ('+pctFrom(e.entry,e.price)+')'+(e.n===1?'\n💡 Rule: the rest stays open toward TP2/TP3':'')+'\n\n'+FOOT;
  return '🛑 <b>STOP HIT</b> — '+pair+'\n'+(B?'Buy':'Sell')+' from $'+fmt(e.entry)+' stopped at $'+fmt(e.price)+'  ('+pctFrom(e.entry,e.price)+')'+(e.after_tp?'  · after TP'+e.after_tp:'')+'\n\n'+FOOT;
}
function telegramDigest(events){return events.map(describe).join('\n\n────────\n\n');}
module.exports={TFS,TFL,HTF,grader,ARCHIVE_START,archiveGroups,mergeDay,dayOf,analyse,scan,initialLedger,planDelivery,acknowledge,staleIds,telegramDigest,describe,round};
