'use strict';
const C=require('../assets/js/smart-money-wallet-v2-core.js');
const {postInfo,send}=require('./eai-market-core.js');
const {createBudget,redisFromEnv,protectedInfo,BudgetError,visitorFromRequest}=require('./smart-money-wallet-budget.js');
const SOURCE='HYPERLIQUID_PUBLIC_WALLET_EVIDENCE_V2';
const RAW='https://raw.githubusercontent.com/5pillars5/tkempire/main/data/smart-money-v1/WATCHLIST.json';
const WATCHLIST_MAX_AGE=48*3600000,ASOF_STEP=300000,SESSION_AGE=3600000;
function freshWatchlist(w,now=Date.now()){
  const at=typeof w?.updated_at==='string'?Date.parse(w.updated_at):NaN;
  return Array.isArray(w?.wallets)&&w.wallets.length>0&&Number.isFinite(at)&&at<=now+60000&&now-at<=WATCHLIST_MAX_AGE;
}
async function watchlist(){
  const r=await fetch(RAW,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500)});
  if(!r.ok)return null;
  const t=await r.text();if(Buffer.byteLength(t)>150000)return null;
  const data=JSON.parse(t);
  if(!Array.isArray(data.wallets))return null;
  return data;
}
const info=(body,io)=>Promise.resolve().then(()=>(io.info||postInfo)(body,2000000));
const optionalInfo=(body,io)=>info(body,io).catch(()=>null);
function fillPage(rows,start,end){
  if(!Array.isArray(rows)||rows.length>2000)return null;
  const valid=[];let invalid=0;
  for(const row of rows){
    const r=C.fill(row);
    if(!r||r.time<start||r.time>end){invalid++;continue;}valid.push(r);
  }
  return {status:'ok',source:SOURCE,start,end,rows:valid,raw_count:rows.length,invalid};
}
function positionList(state,dex){
  if(!state||!Array.isArray(state.assetPositions))return null;
  const rows=[];let invalid=0;
  for(const item of state.assetPositions){
    const p=item?.position,sz=C.number(p?.szi);
    if(sz===0)continue;
    const entry=C.number(p?.entryPx),value=C.number(p?.positionValue),upnl=C.number(p?.unrealizedPnl);
    if(!p||!C.coin(p.coin)||sz===null||entry===null||entry<=0||value===null||upnl===null){invalid++;continue;}
    rows.push({dex:dex||'native',coin:p.coin,side:sz>0?'LONG':'SHORT',size:Math.abs(sz),entry,value:Math.abs(value),upnl,
      leverage:C.number(p.leverage?.value)});
  }
  return {rows,invalid};
}
async function positions(user,io){
  const ds=await optionalInfo({type:'perpDexs'},io),names=[''];let complete=Array.isArray(ds);
  if(complete)for(const d of ds){
    if(d===null)continue;
    if(!d||typeof d.name!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(d.name)){complete=false;continue;}
    if(!names.includes(d.name))names.push(d.name);
  }
  const queried=names.slice(0,12),rows=[],missing=[];let next=0;
  async function worker(){while(next<queried.length){
    const dex=queried[next++];
    const p=positionList(await optionalInfo({type:'clearinghouseState',user,...(dex?{dex}:{})},io),dex);
    if(!p||p.invalid)missing.push(dex||'native');
    if(p)rows.push(...p.rows);
  }}
  await Promise.all(Array.from({length:4},worker));
  return {rows:rows.sort((a,b)=>b.value-a.value),complete:complete&&names.length===queried.length&&!missing.length,
    missing:[...missing,...names.slice(12)],observed_at:new Date().toISOString()};
}
function portfolioSummary(p){
  if(!Array.isArray(p))return null;
  const out={};
  for(const [name,v] of p.filter(x=>Array.isArray(x)&&x.length===2)){
    if(!['month','perpMonth'].includes(name)||!v||!Array.isArray(v.pnlHistory))continue;
    const first=v.pnlHistory[0],last=v.pnlHistory.at(-1),a=C.number(first?.[1]),b=C.number(last?.[1]);
    out[name]={volume:C.number(v.vlm),pnl_change:a!==null&&b!==null?b-a:null,
      first_sample:Number.isSafeInteger(first?.[0])?first[0]:null,last_sample:Number.isSafeInteger(last?.[0])?last[0]:null};
  }
  return out;
}
function ledgerSummary(rows){
  if(!Array.isArray(rows))return null;
  const types=new Map();let invalid=0;
  for(const r of rows){const type=r?.delta?.type;
    if(typeof type!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(type)){invalid++;continue;}
    types.set(type,(types.get(type)||0)+1);
  }
  return {count:rows.length,types:[...types].map(([type,count])=>({type,count})),incomplete:rows.length>=C.CAP||invalid>0};
}
async function metadata(user,w,asof,io={}){
  const start=asof-30*C.DAY,volume=C.number(w.month?.vlm),pnl=C.number(w.month?.pnl),suspect=volume===0&&pnl>0;
  // Reserve the required history anchor before optional investigations.
  const anchor=await info({type:'userFills',user,aggregateByTime:false},io);
  if(!Array.isArray(anchor))throw new BudgetError('ANCHOR_UNAVAILABLE');
  const active=await positions(user,io);
  const portfolio=suspect?await optionalInfo({type:'portfolio',user},io):null;
  const spot=suspect?await optionalInfo({type:'spotClearinghouseState',user},io):null;
  const ledger=suspect?await optionalInfo({type:'userNonFundingLedgerUpdates',user,startTime:start,endTime:asof},io):null;
  const funding=suspect?await optionalInfo({type:'userFunding',user,startTime:start,endTime:asof},io):null;
  let anchorValid=Array.isArray(anchor)&&anchor.length<=2000,anchorRows=[];
  if(anchorValid)for(const raw of anchor){const f=C.fill(raw);if(!f){anchorValid=false;continue;}if(f.time<=asof)anchorRows.push(f);}
  if(anchor.length>=C.ANCHOR_CAP&&!anchorRows.length)anchorValid=false;
  const balances=Array.isArray(spot?.balances)?spot.balances.filter(b=>C.coin(b?.coin)&&C.number(b?.total)!==null&&C.number(b.total)!==0)
    .map(b=>({coin:b.coin,total:C.number(b.total)})).slice(0,100):null;
  return {status:'ok',source:SOURCE,address:user,asof,leaderboard:{rank:w.rank,volume,pnl},
    positions:active,anchor_valid:anchorValid,anchor_raw_count:Array.isArray(anchor)?anchor.length:null,anchor_rows:anchorRows,
    investigation:suspect?{status:'ZERO_VOLUME_POSITIVE_LEADERBOARD_UNEXPLAINED',portfolio:portfolioSummary(portfolio),
      non_funding_ledger:ledgerSummary(ledger),spot_balances:balances,
      funding_count:Array.isArray(funding)?funding.length:null,
      note:'Evidence categories only; these snapshots do not establish the source of leaderboard gains.'}:null,
    source_url:'https://app.hyperliquid.xyz/explorer/address/'+user,execution_authority:'none'};
}
function intParam(q,k){const v=q.get(k);if(v===null||!/^\d{1,16}$/.test(v))return null;const n=Number(v);return Number.isSafeInteger(n)?n:null;}
// Only intervals reachable by the canonical binary splitter are accepted.
function canonicalRange(start,end,asof){
  if(start<0||end>asof||start>end)return false;
  let lo=0,hi=asof;
  for(let depth=0;depth<64;depth++){
    if(start===lo&&end===hi)return true;
    if(lo===hi)return false;
    const mid=lo+Math.floor((hi-lo)/2);
    if(end<=mid)hi=mid;
    else if(start>mid)lo=mid+1;
    else return false;
  }
  return false;
}
async function route(req,res,q,io={}){
  try{
    const user=q.get('wallet'),mode=q.get('view'),asof=intParam(q,'asof'),now=Date.now();
    if(!C.ADDRESS.test(user||'')||!['meta','fills'].includes(mode)||asof===null||asof%ASOF_STEP!==0||asof>now||asof<now-SESSION_AGE)
      return send(res,400,{status:'invalid_request',source:SOURCE});
    if([...q.keys()].some(k=>!['wallet','view','asof',...(mode==='fills'?['start','end']:[])].includes(k)||q.getAll(k).length!==1))
      return send(res,400,{status:'invalid_request',source:SOURCE});
    const start=intParam(q,'start'),end=intParam(q,'end');
    if(mode==='fills'&&(start===null||end===null||!canonicalRange(start,end,asof)))
      return send(res,400,{status:'invalid_range',source:SOURCE});
    // Injection exists only for offline tests; public query values cannot select it.
    // No process-local or unrestricted fallback if Redis is not configured.
    const budget=io.budget||createBudget(redisFromEnv());
    const visitor=io.budget?'offline-test':visitorFromRequest(req);
    await budget.admit(visitor);
    const W=await budget.read(['watchlist',Math.floor(now/60000)],1,60000,io.watchlist||watchlist,undefined,visitor);
    if(!freshWatchlist(W,now))return send(res,503,{status:'watchlist_stale_or_unavailable',source:SOURCE});
    const w=W.wallets.slice(0,30).find(x=>x.address===user);
    if(!w)return send(res,404,{status:'wallet_not_tracked',source:SOURCE});
    const guarded={info:protectedInfo(budget,io.info||postInfo,asof,visitor)};
    if(mode==='meta'){
      const m=await metadata(user,w,asof,guarded);
      return send(res,200,{...m,watchlist_at:W.updated_at});
    }
    const p=fillPage(await info({type:'userFillsByTime',user,startTime:start,endTime:end,aggregateByTime:false},guarded),start,end);
    return p?send(res,200,p):send(res,502,{status:'fills_unavailable',source:SOURCE});
  }catch(e){
    if(e instanceof BudgetError){
      const limited=['REQUEST_LIMIT','UPSTREAM_BUDGET','REQUEST_IN_FLIGHT','VISITOR_REQUEST_LIMIT','VISITOR_UPSTREAM_BUDGET'].includes(e.code);
      if(limited)res.setHeader('Retry-After',e.code==='REQUEST_IN_FLIGHT'?'3':'15');
      return send(res,limited?429:503,{status:limited?'wallet_budget_busy':'wallet_evidence_unavailable',reason:e.code,source:SOURCE});
    }
    return send(res,502,{status:'profile_unavailable',source:SOURCE});
  }
}
module.exports={route,metadata,fillPage,positionList,positions,portfolioSummary,ledgerSummary,freshWatchlist,canonicalRange,WATCHLIST_MAX_AGE,ASOF_STEP,SESSION_AGE,SOURCE};
