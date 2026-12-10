'use strict';
/* Empire Radar: listens to Polymarket for money-moving events (Fed, economy, tariffs, war & oil,
 * crypto, weather). Finds big bets, fresh wallets that bet big (possible early knowledge) and
 * proven-profitable wallets, plus sudden odds moves, and maps each to the markets it can move.
 * Public data only. Pure analysis here; network access is injected. */
const GAMMA='https://gamma-api.polymarket.com',DATA='https://data-api.polymarket.com/v2';
const TAGS=['fed','fed-rates','economy','inflation','recession','tariffs','trade-war','china','geopolitics','middle-east','iran','ukraine','oil','commodities','crypto','bitcoin','weather','hurricanes'];
const CATS=[
  {id:'fed',label:'Fed & rates',icon:'🏦',moves:['BTC','Gold','USD/JPY','Stocks'],re:/\b(fed|fomc|powell|rate cuts?|rate hikes?|interest rates?|bps|basis points|federal funds)\b/i},
  {id:'econ',label:'Economy',icon:'📊',moves:['BTC','Gold','Stocks','EUR/USD'],re:/\b(cpi|inflation|recession|gdp|unemployment|jobs report|payrolls|pce|treasury|yields?|debt ceiling|shutdown)\b/i},
  {id:'trade',label:'Tariffs & trade',icon:'🚢',moves:['Stocks','BTC','USD'],re:/\b(tariffs?|trade (deal|war)|sanctions?|export (ban|controls?)|china)\b/i},
  {id:'war',label:'War & oil',icon:'🛢️',moves:['Oil','Gold','BTC'],re:/\b(oil|opec|crude|iran|israel|hormuz|red sea|houthis?|russia|ukraine|ceasefire|invade|invasion|strikes?|war|missiles?|venezuela|saudi)\b/i},
  {id:'crypto',label:'Crypto',icon:'₿',moves:['BTC','ETH','SOL'],re:/\b(bitcoin|btc|ethereum|eth|solana|crypto|stablecoins?|etfs?|sec|coinbase|microstrategy)\b/i},
  {id:'weather',label:'Weather',icon:'🌀',moves:['Oil','Nat gas'],re:/\b(hurricanes?|tropical storm|storms?|el ni[nñ]o|la ni[nñ]a|heat ?waves?|temperature|weather)\b/i},
];
// windowMs: a bet counts as "last 24h" by its TRADE time, enforced here (the API's start= is not relied on).
// skewMs: trades up to 5 min in the future are accepted as clock skew; anything further ahead is dropped.
// NEW = wallet joined ≤ newDays ago (unknown age is never NEW). THIN = ≤ thinTrades lifetime trades. Both can apply.
const RULES=Object.freeze({minBetUsd:5000,whaleUsd:50000,newDays:14,thinTrades:15,sharpPnl:50000,perCat:6,flowMarkets:24,maxWallets:40,sparkMarkets:18,
  windowMs:86400000,skewMs:300000,maxFeed:60});
// The "moves" lists on each category are hypotheses picked by hand, not measured relationships.
const IMPACT_NOTE='Possible link · unmeasured';
// null, undefined, blank strings and booleans are unknown (Number(null) would wrongly give 0)
const num=v=>{if(v===null||v===undefined||typeof v==='boolean'||(typeof v==='string'&&!v.trim()))return null;const x=Number(v);return Number.isFinite(x)?x:null;};
const list=v=>{if(Array.isArray(v))return v;try{const a=JSON.parse(v);return Array.isArray(a)?a:[];}catch{return [];}};
const str=(v,n=200)=>typeof v==='string'?v.slice(0,n):null;
const catOf=text=>CATS.find(c=>c.re.test(text))||null;
const ADDR=/^0x[0-9a-fA-F]{40}$/;

// Gamma events → binary markets we care about (no 5-minute coin flips, nothing expired).
function marketsFrom(events,now){
  const seen=new Set(),out=[];
  for(const ev of events||[]){
    if(!ev||ev.closed||!Array.isArray(ev.markets))continue;
    const group=[];
    for(const m of ev.markets){
      if(!m||m.closed||m.active===false||!m.conditionId||seen.has(m.conditionId))continue;
      const text=(ev.title||'')+' — '+(m.question||'');
      if(/up or down|\bhit \$|above \$[\d,]+ on|price of .+ on /i.test(text))continue;
      const cat=catOf(text);if(!cat)continue;
      const end=Date.parse(m.endDate||ev.endDate);if(Number.isFinite(end)&&end<now)continue;
      const outcomes=list(m.outcomes),prices=list(m.outcomePrices).map(Number),tokens=list(m.clobTokenIds).map(String);
      if(outcomes.length!==2||prices.length!==2||tokens.length!==2||!(prices[0]>=0&&prices[0]<=1))continue;
      seen.add(m.conditionId);
      group.push({id:m.conditionId,slug:str(m.slug),event:str(ev.title),event_slug:str(ev.slug),question:str(m.question),label:str(m.groupItemTitle,60)||null,cat:cat.id,
        yes:prices[0],outcomes:outcomes.map(o=>String(o).slice(0,40)),token_yes:tokens[0],token_no:tokens[1],
        d1h:num(m.oneHourPriceChange),d24h:num(m.oneDayPriceChange),d1w:num(m.oneWeekPriceChange),
        vol24h:num(m.volume24hr)||0,volume:num(m.volumeNum??m.volume)||0,liquidity:num(m.liquidityNum??m.liquidity)||0,
        end_date:str(m.endDate||ev.endDate,40),image:/^https:\/\/polymarket-upload\.s3\.[\w.-]+\.amazonaws\.com\//.test(m.icon||ev.icon||'')?(m.icon||ev.icon):null});
    }
    // multi-outcome events (e.g. "Fed decision in January?"): keep the 3 most likely outcomes
    group.sort((a,b)=>b.yes-a.yes);out.push(...group.slice(0,3));
  }
  return out;
}
function pick(markets,rules=RULES){
  const out=[];
  for(const c of CATS)out.push(...markets.filter(m=>m.cat===c.id).sort((a,b)=>b.vol24h-a.vol24h).slice(0,rules.perCat));
  return out;
}
// Trade time (ms) if it falls inside the window ending at `now`; otherwise null.
// Exactly windowMs old is included; older, missing, invalid or > skewMs in the future is excluded.
function tradeMs(ts,now,rules=RULES){
  const s=num(ts);if(s===null||s<=0)return null;
  const ms=s*1000,age=now-ms;   // (ts was validated as a finite positive number above)
  return age<=rules.windowMs&&age>=-rules.skewMs?ms:null;
}
function inWindow(at,now,rules=RULES){const ms=Date.parse(at);return Number.isFinite(ms)&&now-ms<=rules.windowMs&&now-ms>=-rules.skewMs;}
// A trade, normalised: who, how much, and whether it pushes toward YES. Null if outside the 24h window.
function bet(t,m,now=Date.now(),rules=RULES){
  if(!t||!ADDR.test(t.proxy_wallet||'')||!(num(t.size)>0)||!(num(t.price)>0))return null;
  const ms=tradeMs(t.timestamp,now,rules);if(ms===null)return null;
  const usd=t.size*t.price,onYes=String(t.outcome)===m.outcomes[0],buy=t.side==='BUY';
  return {tx:str(t.transaction_hash,80),wallet:t.proxy_wallet.toLowerCase(),who:str(t.pseudonym||t.name,40),market:m.id,usd:+usd.toFixed(2),
    side:buy?'BUY':'SELL',outcome:str(t.outcome,40),toward_yes:onYes===buy,price:t.price,at:new Date(ms).toISOString()};
}
function profile(stats,now,rules=RULES){
  const s=stats?.data||stats;if(!s||typeof s!=='object')return null;
  const join=num(s.join_date),tr=num(s.trades),trades=tr!==null&&tr>=0?tr:null,pnl=num(s.all_time_pnl?.realized_pnl??s.all_time_pnl?.economic_pnl);
  const ageDays=join&&join>0?(now/1000-join)/86400:null;
  return {trades,age_days:ageDays===null?null:+ageDays.toFixed(1),pnl:pnl===null?null:Math.round(pnl),
    new_wallet:ageDays!==null&&ageDays>=0&&ageDays<=rules.newDays,thin:trades!==null&&trades<=rules.thinTrades,sharp:pnl!==null&&pnl>=rules.sharpPnl};
}
function flags(b,p,rules=RULES){const f=[];if(p?.new_wallet)f.push('NEW');if(p?.thin)f.push('THIN');if(p?.sharp)f.push('SHARP');if(b.usd>=rules.whaleUsd)f.push('WHALE');return f;}
function heat(m){return Math.abs(m.d1h||0)*300+Math.abs(m.d24h||0)*100+Math.log10(1+m.vol24h)*2+(m.alerts||0)*6;}
// Returns {feed, leads}: `leads` is the complete flagged set (archived by the recorder, and what every count
// uses); `feed` is the public payload whose `alerts` list is capped at maxFeed for display only.
function build({markets,bets,profiles,sparks,now,rules=RULES}){
  const byM=new Map(markets.map(m=>[m.id,{...m,bets_24h:0,flow_yes:0,flow_no:0,alerts:0,spark:sparks[m.id]||null}]));
  const alerts=[],seenAt=new Date(now).toISOString();
  // every 24h figure (bets_24h, flow, alerts, sector counts) comes from this one filtered set
  for(const b of bets.filter(b=>inWindow(b.at,now,rules))){
    const m=byM.get(b.market);if(!m)continue;
    m.bets_24h++;if(b.toward_yes)m.flow_yes+=b.usd;else m.flow_no+=b.usd;
    const p=profiles[b.wallet]||null,f=flags(b,p,rules);
    if(f.length){m.alerts++;alerts.push({...b,seen_at:seenAt,flags:f,wallet_profile:p,question:m.question,event:m.event,label:m.label,cat:m.cat,yes_now:m.yes,outcomes:m.outcomes,
      // NEW ×3 and SHARP ×2 are unproven research heuristics for ranking, not measured edge
      score:+(b.usd/1000*(p?.new_wallet?3:1)*(p?.sharp?2:1)).toFixed(1)});}
  }
  const ms=[...byM.values()].map(m=>({...m,flow_yes:Math.round(m.flow_yes),flow_no:Math.round(m.flow_no),heat:+heat(m).toFixed(2)}));
  alerts.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)||b.score-a.score);
  const cats=CATS.map(c=>{const mine=ms.filter(m=>m.cat===c.id).sort((a,b)=>b.heat-a.heat);
    return {id:c.id,label:c.label,icon:c.icon,moves:c.moves,moves_basis:'hypothesis',moves_note:IMPACT_NOTE,markets:mine.length,heat:+mine.reduce((s,m)=>s+m.heat,0).toFixed(1),hottest:mine[0]?.id||null,alerts:mine.reduce((s,m)=>s+m.alerts,0)};});
  const feed={status:'ok',source:'TK_EMPIRE_RADAR',updated_at:seenAt,window_hours:rules.windowMs/3600000,rules,cats,markets:ms.sort((a,b)=>b.heat-a.heat),
    alerts:alerts.slice(0,rules.maxFeed),lead_count:alerts.length,new_wallet_bets:alerts.filter(a=>a.flags.includes('NEW')).length,
    disclosure:'PUBLIC_PREDICTION_MARKET_DATA_NOT_ADVICE'};
  return {feed,leads:alerts};
}
function assemble(input){return build(input).feed;}
async function pool(items,n,fn){const out=new Array(items.length);let i=0;await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{while(i<items.length){const k=i++;try{out[k]=await fn(items[k]);}catch{out[k]=null;}}}));return out;}
// Full scan with an injected getter: get(url) → parsed JSON or null.
async function scan(get,now=Date.now(),rules=RULES){const r=await scanAll(get,now,rules);return r?r.feed:null;}
// Full scan: {feed, leads} or null. The recorder uses `leads` so nothing past the display cap is lost.
async function scanAll(get,now=Date.now(),rules=RULES){
  const evs=(await pool(TAGS,6,t=>get(GAMMA+'/events?closed=false&active=true&tag_slug='+t+'&order=volume24hr&ascending=false&limit=6'))).flatMap(x=>Array.isArray(x)?x:[]);
  const markets=pick(marketsFrom(evs,now),rules);
  if(markets.length<4)return null;
  const since=Math.floor(now/1000)-86400;
  const flowSet=markets.slice().sort((a,b)=>b.vol24h-a.vol24h).slice(0,rules.flowMarkets);
  const tradeLists=await pool(flowSet,8,async m=>{
    let r=await get(DATA+'/trades?condition='+m.id+'&filter_type=CASH&filter_amount='+rules.minBetUsd+'&start='+since+'&limit=40');
    if(!Array.isArray(r?.data))r=await get(DATA+'/trades?condition='+m.id+'&start='+since+'&limit=100');
    return (r?.data||[]).map(t=>bet(t,m,now,rules)).filter(b=>b&&b.usd>=rules.minBetUsd);
  });
  const bets=tradeLists.flatMap(x=>x||[]);
  const wallets=[...new Map(bets.sort((a,b)=>b.usd-a.usd).map(b=>[b.wallet,b])).keys()].slice(0,rules.maxWallets);
  const stats=await pool(wallets,8,w=>get(DATA+'/user-stats?user='+w));
  const profiles={};wallets.forEach((w,i)=>{const p=profile(stats[i],now,rules);if(p)profiles[w]=p;});
  const sparkSet=markets.slice().sort((a,b)=>b.vol24h-a.vol24h).slice(0,rules.sparkMarkets);
  const hist=await pool(sparkSet,8,m=>get(DATA+'/prices-history?token_id='+m.token_yes+'&start='+since+'&bucket_seconds=3600&limit=30'));
  const sparks={};sparkSet.forEach((m,i)=>{const pts=(hist[i]?.data||[]).map(p=>num(p.price)).filter(v=>v!==null&&v>=0&&v<=1);if(pts.length>=3)sparks[m.id]=pts.slice(-24).map(v=>+v.toFixed(4));});
  return build({markets,bets,profiles,sparks,now,rules});
}
// Simple JSON getter with a size cap, used by both the API and the watcher.
function getter(fetchImpl=fetch,maxBytes=4e6){
  return async url=>{const r=await fetchImpl(url,{redirect:'error',headers:{Accept:'application/json','User-Agent':'tk-empire-radar'},signal:AbortSignal.timeout(8000)});
    if(!r.ok)return null;const t=await r.text();if(t.length>maxBytes)return null;try{return JSON.parse(t);}catch{return null;}};
}
module.exports={TAGS,CATS,RULES,IMPACT_NOTE,marketsFrom,pick,tradeMs,inWindow,bet,profile,flags,build,assemble,scan,scanAll,getter,pool};
