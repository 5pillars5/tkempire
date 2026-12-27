'use strict';
/* TK Empire live trader — Coinbase SPOT, real money. Approved by Colby 2026-12-09:
 * B+ setups only (spot can't short), $50 per trade, 1x, no leverage.
 * Entry: market buy of LIVE_TRADE_USD when a fresh B+ setup appears on 1H/4H/1D.
 * Exits: three Coinbase-native bracket sells (one third each at TP1/TP2/TP3, all with the setup stop),
 * so stops and targets live on Coinbase even if this job is down. Time exit after 60 candles.
 * Guards against bugs: off unless LIVE_TRADING_ENABLED=true (new entries only; open trades keep being managed),
 * hard cap $100 per trade, max 5 open, max 6 entries per UTC day, one trade per coin, never re-enters a setup. */
const crypto=require('node:crypto');
const TF_MS={'1h':3600000,'4h':14400000,'1d':86400000};
const LIMITS=Object.freeze({hardMaxUsd:100,defaultUsd:50,maxOpen:5,maxPerDay:6,freshMs:15*60000,maxHoldCandles:60});
const TERMINAL=new Set(['FILLED','CANCELLED','EXPIRED','FAILED']);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const decimals=inc=>{const s=String(inc);return s.includes('.')?s.split('.')[1].replace(/0+$/,'').length:0;};
function floorTo(v,inc){const d=decimals(inc),i=Number(inc);if(!(i>0))return null;const n=Math.floor(v/i+1e-9)*i;return n.toFixed(d);}
function roundTo(v,inc){const d=decimals(inc),i=Number(inc);return (Math.round(v/i)*i).toFixed(d);}
const cid=(id,leg)=>'tk-'+crypto.createHash('sha256').update(id+'|'+leg).digest('hex').slice(0,28);
const emptyLedger=()=>({trades:{},day:{date:null,count:0}});

function tradeUsd(env){const v=Number(env.LIVE_TRADE_USD||LIMITS.defaultUsd);if(!Number.isFinite(v)||v<5)return LIMITS.defaultUsd;return Math.min(v,LIMITS.hardMaxUsd);}
// Fresh B+ buys from the scanner board that we haven't touched yet.
function candidates(board,ledger,now){
  const out=[];
  for(const b of board||[]){
    const z=b?.setup;if(!z||!TF_MS[b.tf])continue;
    if(z.side!=='BUY'||z.grade!=='plus'||z.tp_hits)continue;
    const at=Date.parse(z.confirmed_at);if(!Number.isFinite(at)||now-at>LIMITS.freshMs||now<at)continue;
    if(!Array.isArray(z.targets)||z.targets.length!==3||!(z.stop<z.entry&&z.entry<z.targets[0]))continue;
    const id=b.pair+'|'+b.tf+'|'+z.confirmed_at;if(ledger.trades[id])continue;
    out.push({id,pair:b.pair,tf:b.tf,setup:z,at});
  }
  return out.sort((a,b)=>a.at-b.at);
}
async function orderStatus(api,id){const r=await api('GET','/orders/historical/'+encodeURIComponent(id));return r?.order||null;}
async function waitFilled(api,id,wait,tries=10){
  for(let i=0;i<tries;i++){const o=await orderStatus(api,id);if(o&&TERMINAL.has(o.status))return o;await wait(1500);}
  return null;
}
async function place(api,body){
  const r=await api('POST','/orders',body);
  if(!r?.success||!r.success_response?.order_id)throw Error('ORDER_REJECTED_'+String(r?.error_response?.error||r?.failure_reason||'UNKNOWN').replace(/[^A-Z_]/gi,'').slice(0,40));
  return r.success_response.order_id;
}
// Keep open trades in sync with Coinbase; close out ones past their time limit.
async function manage(api,ledger,now,log,wait){
  for(const t of Object.values(ledger.trades)){
    if(t.status!=='open'&&t.status!=='open_unprotected')continue;
    let done=0;
    for(const x of t.exits){
      if(TERMINAL.has(x.status)){done++;continue;}
      const o=await orderStatus(api,x.order_id).catch(()=>null);if(!o)continue;
      x.status=o.status;x.filled=Number(o.filled_size)||0;x.avg=Number(o.average_filled_price)||null;x.fees=Number(o.total_fees)||0;
      if(TERMINAL.has(x.status))done++;
    }
    if(done===t.exits.length&&t.exits.length){t.status='closed';t.closed_at=new Date(now).toISOString();t.reason='exits_done';}
    else if(now>Date.parse(t.expires_at)){
      const live=t.exits.filter(x=>!TERMINAL.has(x.status));
      if(live.length)await api('POST','/orders/batch_cancel',{order_ids:live.map(x=>x.order_id)});
      let left=0;
      for(const x of live){const o=await orderStatus(api,x.order_id).catch(()=>null);x.status=o?.status||'CANCELLED';x.filled=Number(o?.filled_size)||0;x.avg=Number(o?.average_filled_price)||x.avg||null;x.fees=Number(o?.total_fees)||x.fees||0;left+=Number(x.base_size)-x.filled;}
      if(left>0){
        const size=floorTo(left,t.base_increment);
        if(Number(size)>0){const id=await place(api,{client_order_id:cid(t.id,'time'),product_id:t.product_id,side:'SELL',order_configuration:{market_market_ioc:{base_size:size}}});
          const o=await waitFilled(api,id,wait);t.time_exit={order_id:id,base_size:size,status:o?.status||'UNCONFIRMED',avg:Number(o?.average_filled_price)||null,fees:Number(o?.total_fees)||0};}
      }
      t.status='closed';t.closed_at=new Date(now).toISOString();t.reason='time_limit';log('LIVE_TIME_EXIT '+t.pair+' '+t.tf);
    }
    if(t.status==='closed'){
      const got=t.exits.reduce((s,x)=>s+(x.filled||0)*(x.avg||0)-(x.fees||0),0)+(t.time_exit?.avg?Number(t.time_exit.base_size)*t.time_exit.avg-(t.time_exit.fees||0):0);
      t.pnl_usd=+(got-t.cost_usd).toFixed(2);
    }
  }
}
async function enter(api,c,ledger,usd,now,save,log,wait){
  const product_id=c.pair+'-USD';
  const p=await api('GET','/products/'+product_id).catch(()=>null);
  const skip=r=>{ledger.trades[c.id]={id:c.id,status:'skipped',reason:r,at:new Date(now).toISOString()};log('LIVE_SKIP '+c.pair+' '+c.tf+' '+r);};
  if(!p||p.status!=='online'||p.trading_disabled||p.is_disabled||p.cancel_only||p.limit_only)return skip('no_coinbase_market');
  const price=Number(p.price),z=c.setup;
  if(!(price>z.stop))return skip('below_stop');
  if(price>=z.entry+(z.targets[0]-z.entry)*0.5)return skip('already_ran');   // don't chase
  if(Number(p.quote_min_size)>usd)return skip('below_min_size');
  // Record intent before money moves; if this save fails nothing is bought.
  const t={id:c.id,pair:c.pair,tf:c.tf,product_id,status:'entering',opened_at:new Date(now).toISOString(),setup:{entry:z.entry,stop:z.stop,targets:z.targets,kind:z.kind},
    base_increment:p.base_increment,quote_increment:p.quote_increment,exits:[],
    expires_at:new Date(Date.parse(z.confirmed_at)+LIMITS.maxHoldCandles*TF_MS[c.tf]).toISOString()};
  ledger.trades[c.id]=t;ledger.day.count++;await save();
  let buyId;
  try{buyId=await place(api,{client_order_id:cid(c.id,'entry'),product_id,side:'BUY',order_configuration:{market_market_ioc:{quote_size:usd.toFixed(2)}}});}
  catch(e){t.status='rejected';t.reason=String(e.message).slice(0,80);await save();log('LIVE_REJECTED '+c.pair+' '+t.reason);return;}
  t.entry_order_id=buyId;
  const o=await waitFilled(api,buyId,wait);
  if(!o||o.status!=='FILLED'){t.status='needs_review';t.reason='entry_not_confirmed';await save();log('LIVE_NEEDS_REVIEW '+c.pair);return;}
  const filled=Number(o.filled_size),avg=Number(o.average_filled_price);
  t.filled_base=filled;t.avg_entry=avg;t.cost_usd=+(filled*avg+Number(o.total_fees||0)).toFixed(2);
  const third=Number(floorTo(filled/3,p.base_increment)),sizes=[third,third,Number(floorTo(filled-2*third,p.base_increment))];
  const stop=roundTo(z.stop,p.quote_increment);
  for(let i=0;i<3;i++){
    if(!(sizes[i]>0))continue;
    const base_size=sizes[i].toFixed(decimals(p.base_increment)),limit_price=roundTo(z.targets[i],p.quote_increment);
    try{const id=await place(api,{client_order_id:cid(c.id,'tp'+(i+1)),product_id,side:'SELL',order_configuration:{trigger_bracket_gtc:{base_size,limit_price,stop_trigger_price:stop}}});
      t.exits.push({leg:'TP'+(i+1),order_id:id,base_size,limit_price,stop,status:'OPEN'});}
    catch(e){t.exit_error=String(e.message).slice(0,80);}
  }
  t.status=t.exits.length===3?'open':'open_unprotected';
  await save();log((t.status==='open'?'LIVE_OPEN ':'LIVE_OPEN_UNPROTECTED ')+c.pair+' '+c.tf+' $'+usd.toFixed(2));
}
async function run({env,board,now=Date.now(),io}){
  const log=io.log||console.log,wait=io.wait||sleep;
  const ledger=(await io.load())||emptyLedger();
  const save=()=>io.save(ledger);
  const before=JSON.stringify(ledger);
  await manage(io.api,ledger,now,log,wait);
  const today=new Date(now).toISOString().slice(0,10);
  if(ledger.day.date!==today)ledger.day={date:today,count:0};
  if(env.LIVE_TRADING_ENABLED==='true'){
    const usd=tradeUsd(env);
    for(const c of candidates(board,ledger,now)){
      const open=Object.values(ledger.trades).filter(t=>['entering','open','open_unprotected','needs_review'].includes(t.status));
      if(open.length>=LIMITS.maxOpen||ledger.day.count>=LIMITS.maxPerDay){log('LIVE_LIMIT_REACHED');break;}
      if(open.some(t=>t.pair===c.pair)){ledger.trades[c.id]={id:c.id,status:'skipped',reason:'coin_already_open',at:new Date(now).toISOString()};continue;}
      await enter(io.api,c,ledger,usd,now,save,log,wait);
    }
  }else log('LIVE_TRADING=OFF (managing open trades only)');
  if(JSON.stringify(ledger)!==before)await save();
  const open=Object.values(ledger.trades).filter(t=>t.status.startsWith('open')).length;
  log('LIVE_TRADER=PASS open='+open+' today='+ledger.day.count);
  return ledger;
}
module.exports={run,candidates,floorTo,roundTo,tradeUsd,cid,LIMITS};
