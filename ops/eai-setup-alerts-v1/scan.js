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
// GitHub's contents API can serve the previous version for a few seconds after a write
// (seen on the 2026-12-19 12:22 UTC scorecard run). Read back a few times before failing.
const TIMING={readbackTries:5,readbackPauseMs:1000};
const pathUri=p=>p.split('/').map(encodeURIComponent).join('/');

function assertContext(env){
  if(!env.GITHUB_TOKEN)throw Error('MISSING_SCOPED_GITHUB_TOKEN');
  if(env.GITHUB_REPOSITORY&&env.GITHUB_REPOSITORY!==OWNER+'/'+REPO)throw Error('WRONG_REPO');
  if(env.GITHUB_REF&&env.GITHUB_REF!=='refs/heads/main')throw Error('WRONG_BRANCH');
  if(env.GITHUB_EVENT_NAME==='pull_request')throw Error('PR_WRITE_DISABLED');
}
async function github(method,path,body,token){
  const r=await fetch(BASE+pathUri(path)+(method==='GET'?'?ref='+BRANCH:''),{method,redirect:'error',
    headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
  if(method==='GET'&&r.status===404)return null;
  if(!r.ok)throw Error('GITHUB_'+method+'_'+r.status);
  return r.json();
}
async function readGithub(path,token){
  const res=await github('GET',path,null,token);
  if(!res)return {sha:null,bytes:null};
  if(res.encoding!=='base64'||typeof res.content!=='string')throw Error('UNEXPECTED_GITHUB_SCHEMA');
  const bytes=Buffer.from(res.content.replace(/\s/g,''),'base64');
  if(bytes.length>MAX_BYTES)throw Error('REPO_OBJECT_OVERSIZE');
  return {sha:res.sha,bytes};
}
async function readBackMatches(path,token,bytes){
  for(let i=0;i<TIMING.readbackTries;i++){
    const after=await readGithub(path,token);
    if(after.bytes&&hash(after.bytes)===hash(bytes))return true;
    if(i<TIMING.readbackTries-1)await sleep(TIMING.readbackPauseMs*(i+1));
  }
  return false;
}
async function readJson(path,token){const d=await readGithub(path,token);return d.bytes?JSON.parse(d.bytes.toString('utf8')):null;}
async function storeJson(path,obj,token,message){
  const bytes=Buffer.from(JSON.stringify(obj,null,2)+'\n');
  if(bytes.length>MAX_BYTES)throw Error('WRITE_SIZE_CAP');
  for(let attempt=0;attempt<4;attempt++){
    const cur=await readGithub(path,token);
    if(cur.bytes&&cur.bytes.equals(bytes))return {sha256:hash(bytes),unchanged:true};
    const body={message,content:bytes.toString('base64'),branch:BRANCH};if(cur.sha)body.sha=cur.sha;
    try{
      await github('PUT',path,body,token);
      if(!await readBackMatches(path,token,bytes))throw Error('WRITE_READBACK_SHA_MISMATCH');
      return {sha256:hash(bytes),unchanged:false};
    }catch(e){if(/GITHUB_PUT_(409|422)/.test(String(e.message))&&attempt<3){await sleep(900*(attempt+1));continue;}throw e;}
  }
  throw Error('REPO_WRITE_RETRY_EXHAUSTED');
}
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
  const result=core.scan(await gather(now,fetcher),now);
  const ok=result.coverage.filter(c=>c.status==='ok').length;
  if(!ok)throw Error('ALL_MARKET_SERIES_UNAVAILABLE');
  const latest={schema_version:1,source:'EAI_SETUP_SCANNER',market:'hyperliquid_mainnet_perpetuals',scanned_at:at,
    timeframes:Object.keys(core.TFS),series_ok:ok,series_total:result.coverage.length,board:result.board,
    disclosure:'CHART_STUDY_FROM_CLOSED_CANDLES_NOT_A_GENESIS_SIGNAL_NOT_ADVICE',execution_authority:'none'};
  // Keep commits low: rewrite only when the board changed or the last write is ~50+ minutes old.
  const prev=await readJson(PREFIX+'LATEST.json',token);
  const changed=!prev||JSON.stringify(prev.board)!==JSON.stringify(latest.board)||now-Date.parse(prev.scanned_at)>50*60000;
  if(changed){
    await storeJson(PREFIX+'LATEST.json',latest,token,'Update EAI setup scanner board');
    const head=await readJson(PREFIX+'LATEST.json',token);
    if(head?.scanned_at!==at)throw Error('BOARD_READBACK_FAIL');
  }
  // Step 1: keep every event permanently (daily files, merged by id, read back).
  let archived=0;
  for(const [day,evs] of core.archiveGroups(result.events,now)){
    const file=PREFIX+'history/'+day+'.json';
    const {archive,added}=core.mergeDay(await readJson(file,token),day,evs,now);
    if(!added.length)continue;
    await storeJson(file,archive,token,'Archive EAI setup events '+day);
    const back=await readJson(file,token);
    if(!back||added.some(a=>!back.events.some(e=>e.id===a.id)))throw Error('HISTORY_READBACK_FAIL');
    archived+=added.length;
  }
  console.log('EAI_SCANNER=PASS '+JSON.stringify({at,series_ok:ok,series_total:result.coverage.length,active:result.board.filter(b=>b.setup).length,events:result.events.length,archived,board_written:changed}));

  if(env.EAI_SETUP_ALERTS_ENABLED!=='true'){console.log('TELEGRAM_ALERTS=DISABLED_NO_SEND');return {latest,telegram:'disabled'};}
  if(!env.EAI_SETUP_TELEGRAM_BOT_TOKEN||!env.EAI_SETUP_TELEGRAM_CHAT_ID)throw Error('ALERTS_ENABLED_BUT_DESTINATION_MISSING');
  const file=PREFIX+'DELIVERY.json';
  let ledger=await readJson(file,token);
  if(!ledger){
    // First enabled run: acknowledge everything that already exists, send nothing.
    ledger=core.acknowledge(core.initialLedger(at),result.events.map(e=>e.id),now);
    await storeJson(file,ledger,token,'Initialize EAI setup alert baseline; no backfill');
    console.log('TELEGRAM_BASELINE=PASS NO_HISTORICAL_ALERTS');return {latest,telegram:'baseline'};
  }
  const stale=core.staleIds(result.events,ledger,now);
  const send=core.planDelivery(result.events,ledger,now);
  if(!send.length){
    if(stale.length)await storeJson(file,core.acknowledge(ledger,stale,now),token,'Acknowledge expired EAI setup events without sending');
    console.log('TELEGRAM_PENDING=0');return {latest,telegram:'no_new_eligible'};
  }
  // One message per event, oldest first; stop at the first failure so nothing is acknowledged unsent.
  const delivered=[];
  for(const e of send){try{await notifyTelegram(core.describe(e),env);delivered.push(e.id);}catch(err){if(!delivered.length)throw err;break;}}
  const acked=core.acknowledge(ledger,[...delivered,...stale],now);
  await storeJson(file,acked,token,'Acknowledge EAI setup alerts');
  const confirmed=await readJson(file,token);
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
    let back=null;
    for(let i=0;i<TIMING.readbackTries&&back?.generated_at!==report.generated_at;i++){if(i)await sleep(TIMING.readbackPauseMs*i);back=await readJson(PREFIX+'scorecard/LATEST.json',token);}
    if(back?.generated_at!==report.generated_at)throw Error('SCORECARD_READBACK_FAIL');
    const path=PREFIX+'scorecard/backtest-trades.json.gz';
    for(let attempt=0;attempt<4;attempt++){
      const cur=await readGithub(path,token);
      if(cur.bytes&&cur.bytes.equals(tradesGz))return;
      const body={message:'Publish EAI setup backtest trades',content:tradesGz.toString('base64'),branch:BRANCH};if(cur.sha)body.sha=cur.sha;
      try{await github('PUT',path,body,token);if(!await readBackMatches(path,token,tradesGz))throw Error('TRADES_READBACK_FAIL');return;}
      catch(e){if(/GITHUB_PUT_(409|422)/.test(String(e.message))&&attempt<3){await sleep(900*(attempt+1));continue;}throw e;}
    }
  }
};
module.exports={run,gather,notifyTelegram,_gh,_store:{assertContext,readJson,storeJson,TIMING}};
