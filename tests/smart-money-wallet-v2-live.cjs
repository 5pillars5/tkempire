'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const C=require('../assets/js/smart-money-wallet-v2-core.js'),L=require('../lib/smart-money-wallet-v2.js');
const W=require('../data/smart-money-v1/WATCHLIST.json');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function main(){
 const asof=Date.now(),evidence={asof,watchlist_at:W.updated_at,execution_authority:'none',wallets:[]};
 const selected=[W.wallets.find(w=>w.address==='0x8cfac7c6f03e00db2f298699df96933a9694b6ab'),W.wallets.find(w=>w.month?.vlm>0)].filter(Boolean);
 assert.ok(selected.length>=2,'expected zero-volume and active comparison wallets');
 try{
  for(const w of selected){
   const meta=await L.metadata(w.address,w,asof);
   const history=await C.collect(async(start,end)=>{
    const r=await fetch('https://api.hyperliquid.xyz/info',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'userFillsByTime',user:w.address,startTime:start,endTime:end,aggregateByTime:false}),signal:AbortSignal.timeout(10000)});
    assert.ok(r.ok,'upstream HTTP '+r.status);
    return L.fillPage(await r.json(),start,end);
   },asof,{maxPages:192,pause:n=>sleep(Math.ceil((20+Math.ceil(n/20))/15)*1000)});
   const a=C.analyze(history,meta,asof);
   const result={address:w.address,meta,history:{...history,rows:history.rows},analysis:a};
   evidence.wallets.push(result);console.log(JSON.stringify({address:w.address,positions:meta.positions.rows.length,positions_complete:meta.positions.complete,anchor_valid:meta.anchor_valid,coverage:a.coverage,reason:a.reason,fills:a.details.length,net:a.totals.net,investigation:meta.investigation}));
   assert.equal(meta.anchor_valid,true,'recent source fill anchor failed');
   assert.equal(history.complete,true,'retained history incomplete: '+history.reason);
   assert.equal(a.anchor_ok,true,'history does not match recent fill anchor');
   if(w.month.vlm===0&&w.month.pnl>0){assert.equal(a.eligible,false);assert.ok(meta.investigation.portfolio!==null,'portfolio evidence unavailable');assert.ok(meta.investigation.non_funding_ledger!==null,'ledger evidence unavailable');assert.ok(meta.investigation.spot_balances!==null,'spot evidence unavailable');}
  }
 }finally{fs.writeFileSync('wallet-v2-live-evidence.json',JSON.stringify(evidence,null,2));}
}
main().catch(e=>{console.error(e);process.exitCode=1});
