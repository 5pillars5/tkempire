'use strict';
/* Smart Money: find consistently winning Hyperliquid wallets, watch their public positions,
 * and paper-copy every position they open (late, at our own price, after fees) to measure
 * whether copying them actually works. Pure functions only; no keys, no execution. */
const WATCH_SIZE=30;
const RULES=Object.freeze({minAccount:250000,minMonthRoi:0.03,maxMonthRoi:20,maxTurnover:400,minWeekRoi:-0.15});
const SLIPPAGE=0.0005,FEE_ROUND_TRIP=0.0009,MIN_EVENT_USD=25000,MAX_CLOSED=800,MAX_EVENTS=150,MIN_SCORED=20;
const n=v=>{const x=Number(v);return Number.isFinite(x)?x:null;};
const short=a=>a.slice(0,6)+'…'+a.slice(-4);
const ADDR=/^0x[0-9a-f]{40}$/;

function windows(row){const out={};for(const w of row.windowPerformances||[]){if(Array.isArray(w)&&w[1])out[w[0]]={pnl:n(w[1].pnl),roi:n(w[1].roi),vlm:n(w[1].vlm)};}return out;}
// Keep wallets that are winning now AND over their whole history, with real size, and that aren't market-making bots.
function selectWinners(rows,rules=RULES,size=WATCH_SIZE){
  const out=[];
  for(const r of rows||[]){
    const addr=String(r?.ethAddress||'').toLowerCase();if(!ADDR.test(addr))continue;
    const acct=n(r.accountValue),w=windows(r),m=w.month,a=w.allTime,wk=w.week;
    if(!acct||!m||!a||!wk||[m.pnl,m.roi,m.vlm,a.pnl,a.roi,wk.roi].some(v=>v===null))continue;
    if(acct<rules.minAccount||m.pnl<=0||a.pnl<=0||m.roi<rules.minMonthRoi||m.roi>rules.maxMonthRoi||wk.roi<rules.minWeekRoi)continue;
    if(m.vlm/acct>rules.maxTurnover)continue;                          // market makers churn thousands of times their size
    const score=Math.min(m.roi,3)*0.6+Math.min(a.roi,5)*0.25+Math.max(Math.min(wk.roi,1),-1)*0.15;
    out.push({address:addr,name:typeof r.displayName==='string'&&r.displayName.length<=40?r.displayName:null,account:acct,
      month:{pnl:m.pnl,roi:m.roi,vlm:m.vlm},week:{pnl:wk.pnl,roi:wk.roi},all_time:{pnl:a.pnl,roi:a.roi},score:+score.toFixed(4)});
  }
  out.sort((x,y)=>y.score-x.score||y.month.pnl-x.month.pnl);
  return out.slice(0,size).map((w,i)=>({rank:i+1,...w}));
}
// Normalise a clearinghouseState into {coin:{side,size,entry,value,upnl,lev}} (core perps only).
function positions(state){
  const out={};
  for(const ap of state?.assetPositions||[]){
    const p=ap?.position;if(!p||typeof p.coin!=='string'||p.coin.includes(':')||p.coin.length>20)continue;
    const szi=n(p.szi),entry=n(p.entryPx),value=n(p.positionValue);if(!szi||!entry||value===null)continue;
    out[p.coin]={side:szi>0?'LONG':'SHORT',size:Math.abs(szi),entry,value:Math.abs(value),upnl:n(p.unrealizedPnl)||0,lev:n(p.leverage?.value)||null};
  }
  return out;
}
// Opens, closes and flips between two snapshots of one wallet. Size changes alone are not events.
function diff(prev,curr){
  const ev=[];
  for(const [coin,p] of Object.entries(curr)){const o=prev[coin];
    if(!o)ev.push({type:'open',coin,side:p.side,value:p.value,entry:p.entry,lev:p.lev});
    else if(o.side!==p.side){ev.push({type:'close',coin,side:o.side,value:o.value,entry:o.entry});ev.push({type:'open',coin,side:p.side,value:p.value,entry:p.entry,lev:p.lev});}}
  for(const [coin,o] of Object.entries(prev))if(!curr[coin])ev.push({type:'close',coin,side:o.side,value:o.value,entry:o.entry});
  return ev;
}
const copyId=(addr,coin,at)=>addr.slice(2,10)+'-'+coin+'-'+at;
// Paper copy: we see their trade late, so we enter at the current mid, worse by slippage, and pay round-trip fees.
function applyEvents(book,addr,events,mids,at){
  const out=[];
  for(const e of events){
    const mid=n(mids[e.coin]);
    if(e.type==='open'){
      if(!mid||e.value<MIN_EVENT_USD){out.push({...e,copy:null});continue;}
      const entry=e.side==='LONG'?mid*(1+SLIPPAGE):mid*(1-SLIPPAGE);
      const c={id:copyId(addr,e.coin,at),address:addr,coin:e.coin,side:e.side,entry,opened_at:at,their_entry:e.entry,their_value:e.value};
      book.open=book.open.filter(x=>!(x.address===addr&&x.coin===e.coin));book.open.push(c);out.push({...e,copy:{entry}});
    }else{
      const i=book.open.findIndex(x=>x.address===addr&&x.coin===e.coin);
      if(i<0||!mid){out.push({...e,copy:null});continue;}
      const c=book.open.splice(i,1)[0],exit=c.side==='LONG'?mid*(1-SLIPPAGE):mid*(1+SLIPPAGE);
      const ret=(c.side==='LONG'?exit/c.entry-1:1-exit/c.entry)-FEE_ROUND_TRIP;
      const done={...c,exit,closed_at:at,ret:+ret.toFixed(6)};book.closed.push(done);out.push({...e,copy:{entry:c.entry,exit,ret:done.ret}});
    }
  }
  if(book.closed.length>MAX_CLOSED)book.closed=book.closed.slice(-MAX_CLOSED);
  return out;
}
function stats(closed){
  const by={};for(const c of closed)(by[c.address]||(by[c.address]=[])).push(c.ret);
  const one=a=>{const k=a.length,s=a.reduce((x,y)=>x+y,0);return {copies:k,avg_ret:k?+(s/k).toFixed(6):null,win_rate:k?+(a.filter(r=>r>0).length/k).toFixed(4):null,total_ret:+s.toFixed(6),verified:k>=MIN_SCORED};};
  const per={};for(const [a,r] of Object.entries(by))per[a]=one(r);
  return {overall:one(closed.map(c=>c.ret)),wallets:per,min_copies_for_verdict:MIN_SCORED};
}
function emptyLive(){return {schema_version:1,source:'TK_SMART_MONEY',updated_at:null,baseline_done:{},state:{},open:[],closed:[],events:[],
  disclosure:'PUBLIC_WALLET_STUDY_PAPER_COPY_ONLY_NOT_ADVICE',execution_authority:'none'};}
// One watch round over all wallets. A wallet's first snapshot is a silent baseline (no events, no copies).
function round(live,watch,snapshots,mids,at){
  const L=JSON.parse(JSON.stringify(live||emptyLive()));const events=[];
  const book={open:L.open,closed:L.closed};
  for(const w of watch){
    const snap=snapshots[w.address];if(!snap)continue;               // fetch failed: keep the old state
    const prev=L.state[w.address]||{};
    if(!L.baseline_done[w.address]){L.baseline_done[w.address]=at;L.state[w.address]=slim(snap);continue;}
    for(const e of applyEvents(book,w.address,diff(prev,snap),mids,at))
      events.push({id:copyId(w.address,e.coin,at)+'-'+e.type,at,address:w.address,rank:w.rank,name:w.name,...e});
    L.state[w.address]=slim(snap);
  }
  // Wallets that left the watchlist: close their paper copies at the current price, drop their state.
  const keep=new Set(watch.map(w=>w.address));
  for(const a of Object.keys(L.state))if(!keep.has(a)){
    const gone=book.open.filter(c=>c.address===a).map(c=>({type:'close',coin:c.coin,side:c.side,value:0,entry:c.entry}));
    applyEvents(book,a,gone,mids,at);delete L.state[a];delete L.baseline_done[a];}
  L.open=book.open;L.closed=book.closed;L.events=[...events.slice().reverse(),...L.events].slice(0,MAX_EVENTS);L.updated_at=at;
  return {live:L,events};
}
const slim=s=>Object.fromEntries(Object.entries(s).map(([c,p])=>[c,{side:p.side,entry:p.entry,value:Math.round(p.value)}]));
// Aggregate what the winners hold right now, per coin.
function consensus(watch,snapshots){
  const by={};
  for(const w of watch){const s=snapshots[w.address];if(!s)continue;
    for(const [coin,p] of Object.entries(s)){const c=by[coin]||(by[coin]={coin,long_n:0,short_n:0,long_usd:0,short_usd:0});
      if(p.side==='LONG'){c.long_n++;c.long_usd+=p.value}else{c.short_n++;c.short_usd+=p.value}}}
  return Object.values(by).map(c=>({...c,long_usd:Math.round(c.long_usd),short_usd:Math.round(c.short_usd)}))
    .sort((a,b)=>(b.long_n+b.short_n)-(a.long_n+a.short_n)||(b.long_usd+b.short_usd)-(a.long_usd+a.short_usd));
}

const esc=s=>String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const usd=v=>{const a=Math.abs(v);return '$'+(a>=1e9?(v/1e9).toFixed(2)+'B':a>=1e6?(v/1e6).toFixed(2)+'M':a>=1e3?(v/1e3).toFixed(1)+'K':v.toFixed(0));};
const px=v=>{if(!Number.isFinite(v))return '—';const a=Math.abs(v);return '$'+(a>=1000?v.toLocaleString('en-US',{maximumFractionDigits:2}):a>=1?v.toFixed(4):v.toFixed(6));};
const pct=v=>(v>=0?'+':'')+(v*100).toFixed(1)+'%';
const FOOT='⚠️ Public wallet study · Paper copy only · Not advice\n👑 TK Empire — Built for Legacy';
function describe(e,w){
  const who='#'+e.rank+' '+esc(e.name||short(e.address)),L=e.side==='LONG';
  const rec=w?'\n📊 Their month: '+usd(w.month.pnl)+' ('+pct(w.month.roi)+') · all-time '+usd(w.all_time.pnl):'';
  if(e.type==='open')return '🐋 <b>TK EMPIRE SMART MONEY</b> 🐋\n'+(L?'🟢 <b>LONG OPENED':'🔴 <b>SHORT OPENED')+'</b> — '+esc(e.coin)+'  |  👤 '+who+'\n\n'+
    '💰 Size: '+usd(e.value)+' @ '+px(e.entry)+(e.lev?' · '+e.lev+'x':'')+rec+'\n'+(e.copy?'📋 Paper copy opened at '+px(e.copy.entry):'📋 No paper copy (too small or no price)')+'\n\n'+FOOT;
  return '🐋 <b>TK EMPIRE SMART MONEY</b> 🐋\n'+'⚪ <b>'+(L?'LONG':'SHORT')+' CLOSED</b> — '+esc(e.coin)+'  |  👤 '+who+'\n'+
    (e.copy?'📋 Paper copy: '+px(e.copy.entry)+' → '+px(e.copy.exit)+'  ('+pct(e.copy.ret)+' after fees)':'📋 No paper copy was open')+'\n\n'+FOOT;
}
module.exports={WATCH_SIZE,RULES,SLIPPAGE,FEE_ROUND_TRIP,MIN_EVENT_USD,MIN_SCORED,selectWinners,positions,diff,applyEvents,stats,emptyLive,round,consensus,describe,short,usd};
