'use strict';
/* Smart Money watcher (GitHub Actions, protected main only; runs inside the scanner heartbeat).
 * Daily: rank the public Hyperliquid leaderboard into a watchlist of consistent winners.
 * Every round: read those wallets' public positions, log opens/closes, paper-copy them.
 * Telegram pings only when SMART_MONEY_ALERTS_ENABLED=true. No keys, no orders, no execution. */
const core=require('./core');
const {postInfo}=require('../../lib/eai-market-core.js');
const {notifyTelegram,_store:{assertContext,session,verifiedJson}}=require('../eai-setup-alerts-v1/scan.js');
const PREFIX='data/smart-money-v1/';
const LEADERBOARD='https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const REFRESH_MS=20*3600000,HEARTBEAT_MS=60*60000,PING_MIN_USD=250000,MAX_PINGS=8;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function fetchLeaderboard(){
  const r=await fetch(LEADERBOARD,{redirect:'error',headers:{Accept:'application/json'},signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw Error('LEADERBOARD_HTTP_'+r.status);
  const d=await r.json();if(!Array.isArray(d?.leaderboardRows))throw Error('LEADERBOARD_SCHEMA');
  return d.leaderboardRows;
}
async function snapshot(addr){const s=await postInfo({type:'clearinghouseState',user:addr},400000).catch(()=>null);return s&&Array.isArray(s.assetPositions)?core.positions(s):null;}

async function run({env=process.env,now=Date.now(),io={}}={}){
  assertContext(env);
  const token=env.GITHUB_TOKEN,at=new Date(now).toISOString();
  const repo=session(token);
  const read=io.read||(p=>repo.read(PREFIX+p)),store=io.store||((p,o,m)=>repo.store(PREFIX+p,o,m));
  const leaderboard=io.leaderboard||fetchLeaderboard,snap=io.snapshot||snapshot,mids=io.mids||(()=>postInfo({type:'allMids'},400000));
  // 1) watchlist, refreshed about daily
  let watch=await read('WATCHLIST.json');
  if(!watch||now-Date.parse(watch.updated_at)>REFRESH_MS){
    const rows=await leaderboard();const wallets=core.selectWinners(rows);
    if(wallets.length<5)throw Error('TOO_FEW_WINNERS_'+wallets.length);
    watch={schema_version:1,source:'TK_SMART_MONEY',updated_at:at,ranked_from:rows.length,rules:core.RULES,wallets};
    const receipt=await store('WATCHLIST.json',watch,'Refresh Smart Money watchlist');
    const back=io.store?await read('WATCHLIST.json'):verifiedJson(receipt);if(back?.updated_at!==at)throw Error('WATCHLIST_READBACK_FAIL');
  }
  // 2) positions
  const prices=await mids();if(!prices||typeof prices!=='object')throw Error('MIDS_UNAVAILABLE');
  const snaps={};let ok=0;
  for(const w of watch.wallets){const s=await snap(w.address);if(s){snaps[w.address]=s;ok++;}if(!io.snapshot)await sleep(150);}
  if(ok<Math.ceil(watch.wallets.length/2))throw Error('TOO_FEW_SNAPSHOTS_'+ok);
  const prev=await read('LIVE.json');
  const {live,events}=core.round(prev,watch.wallets,snaps,prices,at);
  live.stats=core.stats(live.closed);
  const due=!prev||events.length||Object.keys(live.baseline_done).length!==Object.keys(prev.baseline_done||{}).length||now-Date.parse(prev.updated_at)>HEARTBEAT_MS;
  if(due){
    const receipt=await store('LIVE.json',live,'Smart Money: '+(events.length?events.length+' wallet moves':'heartbeat'));
    const back=io.store?await read('LIVE.json'):verifiedJson(receipt);if(back?.updated_at!==at)throw Error('LIVE_READBACK_FAIL');
  }
  console.log('SMART_MONEY=PASS '+JSON.stringify({at,wallets:watch.wallets.length,snapshots:ok,events:events.length,open_copies:live.open.length,closed_copies:live.closed.length,written:!!due}));
  // 3) optional pings, sent once, after the record is safely stored
  if(env.SMART_MONEY_ALERTS_ENABLED!=='true'||!due)return {events,telegram:'disabled'};
  const byAddr=new Map(watch.wallets.map(w=>[w.address,w]));
  const ping=events.filter(e=>e.type==='open'?e.value>=PING_MIN_USD:!!e.copy).slice(0,MAX_PINGS);
  let sent=0;for(const e of ping){try{await (io.notify||notifyTelegram)(core.describe(e,byAddr.get(e.address)),env);sent++;}catch(err){console.error('SMART_MONEY_PING=FAIL '+String(err.message||err).slice(0,120));break;}}
  console.log('SMART_MONEY_PINGS='+sent+' of '+ping.length);
  return {events,telegram:'sent',sent};
}
module.exports={run};
if(require.main===module)run().catch(e=>{console.error('SMART_MONEY=FAIL '+String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190));process.exitCode=1;});
