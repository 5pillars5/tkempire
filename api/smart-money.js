'use strict';
// Public, read-only Smart Money board: the winning wallets the watcher selected, their live public
// positions (fetched on request), what they hold in aggregate, recent moves, and the paper-copy record.
const {send,postInfo}=require('../lib/eai-market-core.js');
const core=require('../ops/smart-money-v1/core.js');
const RAW='https://raw.githubusercontent.com/5pillars5/tkempire/main/data/smart-money-v1/';
const SOURCE='TK_SMART_MONEY';
const fin=v=>typeof v==='number'&&Number.isFinite(v);
async function raw(name,getter){
  if(getter)return getter(name);
  const r=await fetch(RAW+name,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500)});
  if(r.status===404)return null;if(!r.ok)throw Error('RAW_'+r.status);
  const t=await r.text();if(Buffer.byteLength(t)>450000)throw Error('RAW_SIZE');return JSON.parse(t);
}
async function snapshot(addr){const s=await postInfo({type:'clearinghouseState',user:addr},400000).catch(()=>null);return s&&Array.isArray(s.assetPositions)?core.positions(s):null;}
const cleanEvent=e=>e&&typeof e.coin==='string'&&/^[A-Za-z0-9]{1,20}$/.test(e.coin)&&(e.type==='open'||e.type==='close')&&(e.side==='LONG'||e.side==='SHORT')?
  {at:e.at,type:e.type,coin:e.coin,side:e.side,rank:e.rank,wallet:e.name||core.short(e.address),value:fin(e.value)?Math.round(e.value):null,
   copy:e.copy&&fin(e.copy.entry)?{entry:e.copy.entry,exit:fin(e.copy.exit)?e.copy.exit:null,ret:fin(e.copy.ret)?e.copy.ret:null}:null}:null;
let memo=null;
async function board(now,io={}){
  if(memo&&now-memo.at<55000)return memo.body;
  const watch=await raw('WATCHLIST.json',io.raw);
  if(!watch||!Array.isArray(watch.wallets)||!watch.wallets.length)return {notStarted:true};
  const live=await raw('LIVE.json',io.raw).catch(()=>null);
  const W=watch.wallets.filter(w=>/^0x[0-9a-f]{40}$/.test(w.address)).slice(0,core.WATCH_SIZE);
  const snaps={};let next=0;const snap=io.snapshot||snapshot;
  async function worker(){while(next<W.length){const w=W[next++];const s=await snap(w.address);if(s)snaps[w.address]=s;}}
  await Promise.all(Array.from({length:8},worker));
  const ok=Object.keys(snaps).length;if(ok<Math.ceil(W.length/3))return null;
  const st=live?.stats?.wallets||{};
  const wallets=W.map(w=>{const s=snaps[w.address]||{};const ps=Object.entries(s).map(([coin,p])=>({coin,side:p.side,value:Math.round(p.value),upnl:Math.round(p.upnl)})).sort((a,b)=>b.value-a.value);
    return {rank:w.rank,wallet:w.name||core.short(w.address),address:w.address,account:Math.round(w.account),month:w.month,all_time:w.all_time,
      live:!!snaps[w.address],positions:ps.slice(0,4),n_positions:ps.length,copy:st[w.address]||null};});
  const body={status:'ok',source:SOURCE,updated_at:new Date(now).toISOString(),watchlist_at:watch.updated_at,ranked_from:watch.ranked_from||null,
    snapshots_ok:ok,wallets,consensus:core.consensus(W,snaps).slice(0,16),
    events:(live?.events||[]).map(cleanEvent).filter(Boolean).slice(0,25),
    paper:{overall:live?.stats?.overall||null,open:(live?.open||[]).length,min_copies_for_verdict:core.MIN_SCORED,since:live?Object.values(live.baseline_done||{}).sort()[0]||null:null},
    disclosure:'PUBLIC_WALLET_STUDY_PAPER_COPY_ONLY_NOT_ADVICE'};
  memo={at:now,body};return body;
}
module.exports=async function smartMoney(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed',source:SOURCE});}
  try{
    const q=new URL(req.url||'/api/smart-money','http://local').searchParams;
    if(q.has('wallet'))return require('../lib/smart-money-wallet-v2.js').route(req,res,q,module.exports._walletIO||{});
    const b=await board(Date.now(),module.exports._io||{});
    if(b?.notStarted)return send(res,503,{status:'not_started',source:SOURCE});
    if(!b)return send(res,502,{status:'unavailable',source:SOURCE});
    res.setHeader('Cache-Control','public, s-maxage=60, stale-while-revalidate=240');res.setHeader('X-Content-Type-Options','nosniff');
    return res.status(200).json({schema_version:1,...b});
  }catch{return send(res,502,{status:'unavailable',source:SOURCE});}
};
module.exports._io=undefined;
module.exports._reset=()=>{memo=null;};
