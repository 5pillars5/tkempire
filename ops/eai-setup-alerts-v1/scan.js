'use strict';
/* Scheduled EAI setup scanner (GitHub Actions, protected main only).
 * Reads public Hyperliquid candles, writes the scanner board to data/eai-setups-v1/LATEST.json
 * with read-back verification, then (only when explicitly enabled) sends a Telegram digest of
 * new setups / TP hits / stop hits with an acknowledged, read-back delivery ledger.
 * No VPS access, no exchange keys, no execution. */
const crypto=require('node:crypto');
const core=require('./core');
const {EAI_UNIVERSE,fetchCandles}=require('../../lib/eai-market-core.js');

const OWNER='5pillars5',REPO='tkempire',BRANCH='main';
const BASE='https://api.github.com/repos/'+OWNER+'/'+REPO+'/contents/';
const PREFIX='data/eai-setups-v1/';
const MAX_BYTES=400000,PAUSE_MS=250;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const pathUri=p=>p.split('/').map(encodeURIComponent).join('/');

function assertContext(env){
  if(!env.GITHUB_TOKEN)throw Error('MISSING_SCOPED_GITHUB_TOKEN');
  if(env.GITHUB_REPOSITORY&&env.GITHUB_REPOSITORY!==OWNER+'/'+REPO)throw Error('WRONG_REPO');
  if(env.GITHUB_REF&&env.GITHUB_REF!=='refs/heads/main')throw Error('WRONG_BRANCH');
  if(env.GITHUB_EVENT_NAME==='pull_request')throw Error('PR_WRITE_DISABLED');
}
const {createRepositoryStore}=require('./repository-store.js');
const {readGithub,readJson,storeJson,storeBytes,session}=createRepositoryStore();
async function notifyTelegram(text,env){
  const token=env.EAI_SETUP_TELEGRAM_BOT_TOKEN,chat=env.EAI_SETUP_TELEGRAM_CHAT_ID;
  if(!/^\d{6,20}:[A-Za-z0-9_-]{25,}$/.test(token||'')||!/^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(chat||''))throw Error('TELEGRAM_DESTINATION_NOT_CONFIGURED');
  const r=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({chat_id:chat,text,parse_mode:'HTML',disable_web_page_preview:true}),signal:AbortSignal.timeout(12000)});
  // Never log the URL, token, raw response, or chat ID.
  if(!r.ok)throw Error('TELEGRAM_SEND_HTTP_'+r.status);
  const body=await r.json();
  if(body.ok!==true||!Number.isInteger(body.result?.message_id))throw Error('TELEGRAM_NOT_CONFIRMED');
  return {message_id:body.result.message_id};
}
async function gather(now,fetcher=fetchCandles){
  const sets={};
  for(const pair of EAI_UNIVERSE){
    sets[pair]={};
    for(const tf of Object.keys(core.TFS)){
      try{const c=await fetcher(pair,tf,300,now);if(c&&c.length>=30)sets[pair][tf]=c;}catch{}
      if(fetcher===fetchCandles)await sleep(PAUSE_MS);
    }
  }
  return sets;
}
async function run({env=process.env,now=Date.now(),fetcher}={}){
  assertContext(env);
  const token=env.GITHUB_TOKEN,at=new Date(now).toISOString();
  const {read,store}=session(token);
  const result=core.scan(await gather(now,fetcher),now);
  const ok=result.coverage.filter(c=>c.status==='ok').length;
  if(!ok)throw Error('ALL_MARKET_SERIES_UNAVAILABLE');
  const latest={schema_version:1,source:'EAI_SETUP_SCANNER',market:'hyperliquid_mainnet_perpetuals',scanned_at:at,
    timeframes:Object.keys(core.TFS),series_ok:ok,series_total:result.coverage.length,board:result.board,
    disclosure:'CHART_STUDY_FROM_CLOSED_CANDLES_NOT_A_GENESIS_SIGNAL_NOT_ADVICE',execution_authority:'none'};
  // Keep commits low: rewrite only when the board changed or the last write is ~50+ minutes old.
  const prev=await read(PREFIX+'LATEST.json');
  const changed=!prev||JSON.stringify(prev.board)!==JSON.stringify(latest.board)||now-Date.parse(prev.scanned_at)>50*60000;
  if(changed){
    await store(PREFIX+'LATEST.json',latest,'Update EAI setup scanner board');
    const head=await read(PREFIX+'LATEST.json');
    if(head?.scanned_at!==at)throw Error('BOARD_READBACK_FAIL');
  }
  // Step 1: keep every event permanently (daily files, merged by id, read back).
  let archived=0;
  for(const [day,evs] of core.archiveGroups(result.events,now)){
    const file=PREFIX+'history/'+day+'.json';
    const {archive,added}=core.mergeDay(await read(file),day,evs,now);
    if(!added.length)continue;
    await store(file,archive,'Archive EAI setup events '+day);
    const back=await read(file);
    if(!back||added.some(a=>!back.events.some(e=>e.id===a.id)))throw Error('HISTORY_READBACK_FAIL');
    archived+=added.length;
  }
  console.log('EAI_SCANNER=PASS '+JSON.stringify({at,series_ok:ok,series_total:result.coverage.length,active:result.board.filter(b=>b.setup).length,events:result.events.length,archived,board_written:changed}));

  if(env.EAI_SETUP_ALERTS_ENABLED!=='true'){console.log('TELEGRAM_ALERTS=DISABLED_NO_SEND');return {latest,telegram:'disabled'};}
  if(!env.EAI_SETUP_TELEGRAM_BOT_TOKEN||!env.EAI_SETUP_TELEGRAM_CHAT_ID)throw Error('ALERTS_ENABLED_BUT_DESTINATION_MISSING');
  const file=PREFIX+'DELIVERY.json';
  let ledger=await read(file);
  if(!ledger){
    // First enabled run: acknowledge everything that already exists, send nothing.
    ledger=core.acknowledge(core.initialLedger(at),result.events.map(e=>e.id),now);
    await store(file,ledger,'Initialize EAI setup alert baseline; no backfill');
    console.log('TELEGRAM_BASELINE=PASS NO_HISTORICAL_ALERTS');return {latest,telegram:'baseline'};
  }
  const stale=core.staleIds(result.events,ledger,now);
  const send=core.planDelivery(result.events,ledger,now);
  if(!send.length){
    if(stale.length)await store(file,core.acknowledge(ledger,stale,now),'Acknowledge expired EAI setup events without sending');
    console.log('TELEGRAM_PENDING=0');return {latest,telegram:'no_new_eligible'};
  }
  // One message per event, oldest first; stop at the first failure so nothing is acknowledged unsent.
  const delivered=[];
  for(const e of send){try{await notifyTelegram(core.describe(e),env);delivered.push(e.id);}catch(err){if(!delivered.length)throw err;break;}}
  const acked=core.acknowledge(ledger,[...delivered,...stale],now);
  await store(file,acked,'Acknowledge EAI setup alerts');
  const confirmed=await read(file);
  if(!confirmed||delivered.some(id=>!confirmed.acknowledged[id]))throw Error('DELIVERY_ACK_READBACK_FAIL');
  console.log('TELEGRAM_ALERTS=PASS ACK_READBACK=PASS sent='+delivered.length+' of '+send.length);
  return {latest,telegram:'sent',sent:delivered.length};
}
if(require.main===module)run().catch(e=>{
  console.error('EAI_SCANNER=FAIL '+String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190));
  process.exitCode=1;
});
// Helpers for the scorecard job (same protected-main write rules).
async function listHistory(token){
  const r=await fetch(BASE+pathUri(PREFIX+'history')+'?ref='+BRANCH,{redirect:'error',headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},signal:AbortSignal.timeout(20000)});
  if(r.status===404)return [];
  if(!r.ok)throw Error('GITHUB_LIST_'+r.status);
  const items=await r.json();
  return Array.isArray(items)?items.filter(i=>/^\d{4}-\d{2}-\d{2}\.json$/.test(i.name)).map(i=>i.name).sort():[];
}
const _gh={
  async readHistory(env){assertContext(env);const out=[];for(const n of await listHistory(env.GITHUB_TOKEN)){const d=await readJson(PREFIX+'history/'+n,env.GITHUB_TOKEN);if(d)out.push(d);}return out;},
  async publish(env,report,tradesGz){
    assertContext(env);const token=env.GITHUB_TOKEN;
    await storeJson(PREFIX+'scorecard/LATEST.json',report,token,'Publish EAI setup scorecard');
    const back=await readJson(PREFIX+'scorecard/LATEST.json',token);
    if(back?.generated_at!==report.generated_at)throw Error('SCORECARD_READBACK_FAIL');
    const path=PREFIX+'scorecard/backtest-trades.json.gz';
    await storeBytes(path,tradesGz,token,'Publish EAI setup backtest trades');
  }
};
module.exports={run,gather,notifyTelegram,_gh,_store:{assertContext,readJson,storeJson,session}};
