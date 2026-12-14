'use strict';
/* Empire Radar recorder (runs in the 5-minute heartbeat). Builds the long-term dataset:
 *  - every flagged bet (fresh wallet / proven-sharp wallet / whale) on money-moving markets, kept forever
 *  - a 24-hour follow-up on each one: did the odds move the way the bettor bet? (the "edge" we can score later)
 *  - hourly odds snapshots of every watched market
 * Optional Telegram alerts when RADAR_ALERTS_ENABLED=true. Public data only; no trading. */
const radar=require('../../lib/radar-core.js');
const O=require('./outcome-integrity.js');
const {notifyTelegram,_store:{assertContext,session,verifiedJson}}=require('../eai-setup-alerts-v1/scan.js');
const PREFIX='data/radar-v1/';
const DAY_MS=86400000,PING_USD=25000,MAX_PINGS=5,TIMEOUT_MS=3*DAY_MS;
// History files are partitioned by TRADE day, but follow-ups are timed from seen_at (up to ~24h later).
// So look back far enough to reach the timeout, and also keep an index of days that still hold pending
// follow-ups (pending.json), so a record stays reachable until it is scored or marked unavailable,
// even if the heartbeat stops for days.
const LOOKBACK_DAYS=Math.ceil((radar.RULES.windowMs+radar.RULES.skewMs+TIMEOUT_MS)/DAY_MS)+1;
const day=ms=>new Date(ms).toISOString().slice(0,10);
const pct=v=>Math.round(v*100)+'%';
const usd=v=>v>=1e6?'$'+(v/1e6).toFixed(2)+'M':v>=1e3?'$'+(v/1e3).toFixed(1)+'K':'$'+Math.round(v);
const esc=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
// at = trade time; seen_at = when the radar first found it (set once, never overwritten: known tx are skipped).
// Legacy trade fields remain intact; missing discovery evidence cannot qualify for a 24h outcome.
function record(a){return {tx:a.tx,at:a.at,seen_at:a.seen_at||null,wallet:a.wallet,who:a.who,flags:a.flags,usd:a.usd,side:a.side,outcome:a.outcome,toward_yes:a.toward_yes,price:a.price,
  market:a.market,question:a.question,label:a.label,cat:a.cat,yes_at_scan:a.yes_now,wallet_profile:a.wallet_profile,after24h:null};}
function describe(a,moves){
  const f=a.flags.includes('NEW')?'🆕 NEW WALLET':a.flags.includes('SHARP')?'🎯 PROVEN WINNER':a.flags.includes('THIN')?'🌱 FEW-TRADES WALLET':'🐋 WHALE';
  const p=a.wallet_profile,side=a.toward_yes?(a.outcomes?.[0]||'YES'):(a.outcomes?.[1]||'NO');
  return '📡 <b>TK EMPIRE RADAR</b> 📡\n'+f+' · <b>'+usd(a.usd)+'</b> on <b>'+esc(String(side).toUpperCase())+'</b>\n\n'+
    '❓ '+esc(a.event||a.question)+(a.label?' — '+esc(a.label):'')+'\n'+
    '📊 Odds now '+pct(a.yes_now)+' YES\n'+
    '👤 '+esc(a.who||a.wallet.slice(0,8))+(p?' · '+(p.age_days!==null?'joined '+Math.max(0,Math.round(p.age_days))+'d ago · ':'')+(p.trades!==null?p.trades+' trades':'')+(p.pnl!==null?' · P&L '+(p.pnl<0?'-':'')+usd(Math.abs(p.pnl)):''):'')+'\n'+
    '🎯 Possible link (unmeasured): '+moves.join(' · ')+'\n\n⚠️ Public prediction-market data · A lead, not a signal · Not advice\n👑 TK Empire — Built for Legacy';
}
async function run({env=process.env,now=Date.now(),io={}}={}){
  assertContext(env);
  const token=env.GITHUB_TOKEN;
  const repo=session(token);
  const read=io.read||(p=>repo.read(PREFIX+p)),store=io.store||((p,o,m)=>repo.store(PREFIX+p,o,m));
  const get=io.get||radar.getter();
  const startedWall=Date.now(),clock=io.clock||(()=>now+Math.max(0,Date.now()-startedWall));
  const full=await radar.scanAll(get,now);if(!full)throw Error('RADAR_SCAN_EMPTY');
  const scanFinished=clock();
  const r=full.feed;
  const yesNow=new Map(r.markets.map(m=>[m.id,m.yes]));
  // 1) archive new flagged bets in their own day's file; 2) fill 24h follow-ups in the last 3 days
  const days=new Map();const load=async d=>{if(!days.has(d))days.set(d,{file:(await read('history/'+d+'.json'))||{schema_version:1,source:'TK_EMPIRE_RADAR',day:d,alerts:[],sent:[]},dirty:false});return days.get(d);};
  const fresh=[];
  for(const a of full.leads){if(!a.tx)continue;const D=await load(day(Date.parse(a.at)));
    if(D.file.alerts.some(x=>x.tx===a.tx))continue;D.file.alerts.push(record(a));D.dirty=true;fresh.push(a);}
  let filled=0;
  const pend=(await read('pending.json'))||{schema_version:1,days:[]};
  const want=new Set(Array.isArray(pend.days)?pend.days.filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)):[]);
  for(let k=0;k<=LOOKBACK_DAYS;k++)want.add(day(now-k*DAY_MS));
  for(const [d] of days)want.add(d);
  for(const d of [...want].sort()){const D=await load(d);
    for(const a of D.file.alerts){
      // Check the deadline BEFORE looking up any odds; never manufacture an overdue sample.
      const first=O.decision(a,now,clock());
      if(first.kind==='keep'||first.kind==='defer')continue;
      if(first.kind==='close'){a.after24h=first.outcome;D.dirty=true;continue;}
      let y=yesNow.get(a.market),started=now,finished=scanFinished;
      if(!O.odds(y)){
        started=clock();
        const gate=O.decision(a,started,started);
        if(gate.kind==='close'){a.after24h=gate.outcome;D.dirty=true;continue;}
        if(gate.kind!=='sample')continue;
        try{
          const g=await get('https://gamma-api.polymarket.com/markets?condition_ids='+a.market);
          const m=Array.isArray(g)?g.find(x=>x.conditionId===a.market):null;
          const ps=m?JSON.parse(m.outcomePrices||'[]').map(v=>typeof v==='string'&&v.trim()!==''?Number(v):v):[];
          if(ps.length===2&&ps.every(O.odds))y=ps[0];
        }catch{}
        finished=clock();
      }
      const result=O.observed(a,y,started,finished);
      if(result.kind==='close'){
        a.after24h=result.outcome;D.dirty=true;
        if(O.classification(a)==='verified_24h')filled++;
      }
    }}
  for(const [d,D] of days)if(D.dirty){D.file.updated_at=new Date(now).toISOString();const receipt=await store('history/'+d+'.json',D.file,'Radar: archive '+d);
    const back=io.store?await read('history/'+d+'.json'):verifiedJson(receipt);if(!back||back.alerts.length!==D.file.alerts.length)throw Error('RADAR_HISTORY_READBACK_FAIL');}
  const stillPending=[...days].filter(([,D])=>D.file.alerts.some(a=>!a.after24h)).map(([d])=>d).sort();
  if(JSON.stringify(stillPending)!==JSON.stringify(pend.days||[]))await store('pending.json',{schema_version:1,source:'TK_EMPIRE_RADAR',updated_at:new Date(now).toISOString(),days:stillPending},'Radar: pending follow-ups');
  // 3) hourly odds snapshot
  const snapDay=day(now),snap=(await read('snapshots/'+snapDay+'.json'))||{schema_version:1,source:'TK_EMPIRE_RADAR',day:snapDay,snapshots:[]};
  const last=snap.snapshots.at(-1);let snapped=false;
  if(!last||now-Date.parse(last.at)>=55*60000){
    snap.snapshots.push({at:new Date(now).toISOString(),markets:r.markets.map(m=>({id:m.id,q:(m.label?m.label+' · ':'')+m.question,cat:m.cat,yes:m.yes,vol24h:Math.round(m.vol24h)}))});
    await store('snapshots/'+snapDay+'.json',snap,'Radar: odds snapshot '+snapDay);snapped=true;
  }
  console.log('RADAR=PASS '+JSON.stringify({markets:r.markets.length,alerts:full.leads.length,new:fresh.length,followups:filled,snapshot:snapped}));
  // 4) optional pings for the strongest leads
  if(env.RADAR_ALERTS_ENABLED!=='true')return {new:fresh.length,filled,telegram:'disabled'};
  const moves=Object.fromEntries(radar.CATS.map(c=>[c.id,c.moves]));
  const ping=fresh.filter(a=>a.usd>=PING_USD&&(a.flags.includes('NEW')||a.flags.includes('SHARP'))).sort((a,b)=>b.score-a.score).slice(0,MAX_PINGS);
  let sent=0;
  for(const a of ping){const D=await load(day(Date.parse(a.at)));if(D.file.sent.includes(a.tx))continue;
    try{await (io.notify||notifyTelegram)(describe(a,moves[a.cat]||[]),env);D.file.sent.push(a.tx);D.dirty=true;sent++;}catch(e){console.error('RADAR_PING=FAIL '+String(e.message||e).slice(0,120));break;}}
  if(sent)for(const [d,D] of days)if(D.dirty)await store('history/'+d+'.json',D.file,'Radar: mark alerts sent '+d);
  console.log('RADAR_PINGS='+sent+' of '+ping.length);
  return {new:fresh.length,filled,telegram:'sent',sent};
}
module.exports={run,describe,record};
