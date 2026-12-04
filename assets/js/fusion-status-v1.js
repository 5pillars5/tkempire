(()=> {
  "use strict";
  const status=document.getElementById("fusionStatus"), detail=document.getElementById("fusionDetail");
  if(!status||!detail) return;
  let busy=false;
  const labels={WAITING:"Awaiting first completed research day",COLLECTING:"Collecting research evidence",COMPLETE:"Research window completed"};
  async function refresh(){
    if(busy) return;
    busy=true;
    try {
      const r=await fetch("/api/fusion/status",{cache:"no-store",signal:AbortSignal.timeout(8000)});
      const d=await r.json();
      if(d.schema_version!==1||d.component!=="FUSION"||d.research_only!==true||d.trading_authorized!==false||d.strategy_promotion!==false) throw Error();
      if(!r.ok||!["AVAILABLE","PENDING"].includes(d.status)||!Object.hasOwn(labels,d.phase)) {
        status.textContent=["STALE","DEGRADED"].includes(d.status)?d.status:"UNAVAILABLE";
        detail.textContent="Current research status is not verified. No trading authority.";
        return;
      }
      status.textContent=d.status==="AVAILABLE"?"RESEARCH ONLINE":"UPDATE PENDING";
      detail.textContent=labels[d.phase]+" • Research only • No trading authority";
    }catch{
      status.textContent="UNAVAILABLE";
      detail.textContent="Current research status is not verified. No trading authority.";
    }finally{busy=false;}
  }
  refresh();
  setInterval(refresh,60000);
})();
