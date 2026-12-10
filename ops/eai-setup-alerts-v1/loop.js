'use strict';
/* Reliable heartbeat for the scanner, alerts and permanent history.
 * GitHub's cron is best-effort and in this repo fires only a few times a day. This job scans every
 * 5 minutes for ~50 minutes, then dispatches the next run of the same workflow, so scanning continues
 * without depending on the schedule (which stays as a backup trigger to restart the chain).
 * The singlewriter concurrency group guarantees only one loop runs at a time. */
const {run}=require('./scan.js');
const smart=require('../smart-money-v1/watch.js');
// Scanner first; Smart Money is independent, so its failures are logged but never stop the scanner.
const live=require('../coinbase-live-v1/index.js');
const radarWatch=require('../radar-v1/watch.js');
const clean=e=>String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190);
async function both({env}){
  const r=await run({env});
  try{await smart.run({env});}catch(e){console.error('SMART_MONEY=FAIL '+clean(e));}
  try{await radarWatch.run({env});}catch(e){console.error('RADAR=FAIL '+clean(e));}
  // Live Coinbase spot trader (real money, B+ only). Off unless LIVE_TRADING_ENABLED=true; open trades are managed regardless.
  try{await live.run({env,board:r?.latest?.board});}catch(e){console.error('LIVE_TRADER=FAIL '+clean(e));}
}
const ROUNDS=10,GAP_MS=5*60000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function dispatchNext(env,fetchImpl=fetch){
  if(env.GITHUB_REF!=='refs/heads/main'||!env.GITHUB_TOKEN)return 'skipped';
  const r=await fetchImpl('https://api.github.com/repos/5pillars5/tkempire/actions/workflows/eai-setup-alerts.yml/dispatches',{
    method:'POST',redirect:'error',headers:{Authorization:'Bearer '+env.GITHUB_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},
    body:JSON.stringify({ref:'main'}),signal:AbortSignal.timeout(20000)});
  if(r.status!==204)throw Error('DISPATCH_HTTP_'+r.status);
  return 'dispatched';
}
async function loop({env=process.env,rounds=ROUNDS,gap=GAP_MS,runner=both,dispatcher=dispatchNext,wait=sleep}={}){
  let fails=0;
  for(let i=0;i<rounds;i++){
    try{await runner({env});fails=0;}catch(e){fails++;console.error('EAI_SCANNER_ROUND=FAIL '+String(e.message||e).replace(/https?:\/\/\S+/g,'[URL]').slice(0,190));}
    if(fails>=3)break;                       // persistent failure: stop and let the next trigger retry
    if(i<rounds-1)await wait(gap);
  }
  const d=await dispatcher(env);
  console.log('EAI_SCANNER_LOOP=DONE next='+d+' consecutive_failures='+fails);
  if(fails>=3)process.exitCode=1;
}
module.exports={loop,dispatchNext};
if(require.main===module)loop().catch(e=>{console.error('EAI_SCANNER_LOOP=FAIL '+String(e.message||e).slice(0,190));process.exitCode=1;});
