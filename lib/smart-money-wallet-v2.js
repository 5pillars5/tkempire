'use strict';
const C=require('../assets/js/smart-money-wallet-v2-core.js');
const {postInfo,send}=require('./eai-market-core.js');
const SOURCE='HYPERLIQUID_PUBLIC_WALLET_EVIDENCE_V2';
const RAW='https://raw.githubusercontent.com/5pillars5/tkempire/main/data/smart-money-v1/WATCHLIST.json';
let cached=null;
async function watchlist(){
  if(cached&&Date.now()-cached.at<60000)return cached.data;
  const r=await fetch(RAW,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500)});
  if(!r.ok)return null;
  const t=await r.text();if(Buffer.byteLength(t)>150000)return null;
  const data=JSON.parse(t);
  if(!Array.isArray(data.wallets))return null;
  cached={at:Date.now(),data};return data;
}
const info=(body,io)=>Promise.resolve().then(()=>(io.info||postInfo)(body,2000000)).catch(()=>null);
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
  const ds=await info({type:'perpDexs'},io),names=[''];let complete=Array.isArray(ds);
  if(complete)for(const d of ds){
    if(d===null)continue;
    if(!d||typeof d.name!=='string'||!/^[a-zA-Z0-9_-]{1,40}$/.test(d.name)){complete=false;continue;}
    if(!names.includes(d.name))names.push(d.name);
  }
  const queried=names.slice(0,12),rows=[],missing=[];let next=0;
  async function worker(){while(next<queried.length){
    const dex=queried[next++];
    const p=positionList(await info({type:'clearinghouseState',user,...(dex?{dex}:{})},io),dex);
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
  const [anchor,active,portfolio,ledger,spot,funding]=await Promise.all([
    info({type:'userFills',user,aggregateByTime:false},io),positions(user,io),
    suspect?info({type:'portfolio',user},io):null,
    suspect?info({type:'userNonFundingLedgerUpdates',user,startTime:start,endTime:asof},io):null,
    suspect?info({type:'spotClearinghouseState',user},io):null,
    suspect?info({type:'userFunding',user,startTime:start,endTime:asof},io):null
  ]);
  let anchorValid=Array.isArray(anchor)&&anchor.length<=2000,anchorRows=[];
  if(anchorValid)for(const raw of anchor){const f=C.fill(raw);if(!f){anchorValid=false;continue;}if(f.time<=asof)anchorRows.push(f);}
  if(Array.isArray(anchor)&&anchor.length>=C.CAP&&!anchorRows.length)anchorValid=false;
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
async function route(req,res,q,io={}){
  try{
    const user=q.get('wallet'),mode=q.get('view'),asof=intParam(q,'asof'),now=Date.now();
    if(!C.ADDRESS.test(user||'')||!['meta','fills'].includes(mode)||asof===null||asof>now||asof<now-C.DAY)
      return send(res,400,{status:'invalid_request',source:SOURCE});
    const W=await (io.watchlist||watchlist)();
    if(!Array.isArray(W?.wallets))return send(res,503,{status:'watchlist_unavailable',source:SOURCE});
    const w=W.wallets.find(x=>x.address===user);
    if(!w)return send(res,404,{status:'wallet_not_tracked',source:SOURCE});
    if(mode==='meta')return send(res,200,await metadata(user,w,asof,io));
    const start=intParam(q,'start'),end=intParam(q,'end');
    if(start===null||end===null||start>end||end>asof)return send(res,400,{status:'invalid_range',source:SOURCE});
    const p=fillPage(await info({type:'userFillsByTime',user,startTime:start,endTime:end,aggregateByTime:false},io),start,end);
    return p?send(res,200,p):send(res,502,{status:'fills_unavailable',source:SOURCE});
  }catch{return send(res,502,{status:'profile_unavailable',source:SOURCE});}
}
module.exports={route,metadata,fillPage,positionList,positions,portfolioSummary,ledgerSummary,SOURCE};
