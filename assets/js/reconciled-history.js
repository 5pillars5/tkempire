(function(){'use strict';
  const fields=['total_closed_count','reconciled_count','excluded_count','wins','losses','breakeven'];
  const keys=['schema_version','source','execution_authority','historical_execution_mode','pnl_unit','generated_at','status',...fields];
  function verify(d,now){
    if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).length!==keys.length||!keys.every(k=>Object.hasOwn(d,k)))return null;
    const t=typeof d.generated_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(d.generated_at)?Date.parse(d.generated_at):NaN;
    if(d.status!=='ok'||d.schema_version!==1||d.source!=='GENESIS_RECONCILED_HISTORY_V1'||d.execution_authority!=='none'||d.historical_execution_mode!=='UNVERIFIED'||d.pnl_unit!=='LEDGER_UNIT_UNVERIFIED'||!Number.isFinite(t)||now-t< -30000||now-t>120000||!fields.every(k=>Number.isSafeInteger(d[k])&&d[k]>=0&&d[k]<=20000)||d.reconciled_count+d.excluded_count!==d.total_closed_count||d.wins+d.losses+d.breakeven!==d.reconciled_count)return null;
    return {rate:d.reconciled_count?(100*d.wins/d.reconciled_count).toFixed(2)+'%':'—',...Object.fromEntries(fields.map(k=>[k,d[k]])),at:t};
  }
  if(typeof module==='object'&&module.exports){module.exports={verify};return;}
  const card=document.getElementById('reconciled-history');if(!card)return;
  const value=k=>card.querySelector('[data-reconciled="'+k+'"]');
  const now=()=>typeof window.tkNow==='function'?window.tkNow():Date.now();
  let busy=false,last=null;
  function unavailable(message){last=null;for(const k of ['rate',...fields])value(k).textContent='—';value('status').textContent=message;}
  function render(r){last=r;for(const k of ['rate',...fields])value(k).textContent=String(r[k]);value('status').textContent='Reconciled ledger snapshot · '+new Date(r.at).toLocaleString();}
  async function refresh(){if(busy||document.hidden||card.closest('[hidden]'))return;busy=true;
    try{const response=await fetch('/api/genesis/reconciled-history',{cache:'no-store',signal:AbortSignal.timeout(8000)});const data=await response.json();const r=response.ok?verify(data,now()):null;if(r)render(r);else unavailable(data.status==='publication_disabled'?'Historical summary not yet approved for publication.':'Fresh reconciled history unavailable.');}catch{unavailable('Fresh reconciled history unavailable.');}finally{busy=false;}}
  function tick(){if(last&&now()-last.at>120000)unavailable('Fresh reconciled history unavailable.');}
  document.addEventListener('visibilitychange',()=>{tick();refresh();});window.addEventListener('hashchange',()=>{tick();refresh();});document.querySelectorAll('[data-refresh],#refresh-results').forEach(b=>b.addEventListener('click',refresh));
  tick();refresh();setInterval(tick,1000);setInterval(refresh,30000);
})();
