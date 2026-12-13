'use strict';
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.EmpireWalletEvidence=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const DAY=86400000,CAP=500,ANCHOR_CAP=2000,RETAINED=10000,ADDRESS=/^0x[0-9a-f]{40}$/,COIN=/^[A-Za-z0-9@#_.:/-]{1,80}$/;
  const coin=v=>typeof v==='string'&&COIN.test(v);
  function number(v){
    if(typeof v==='string'&&!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v))return null;
    if(typeof v!=='string'&&typeof v!=='number')return null;
    const n=Number(v);return Number.isFinite(n)&&Math.abs(n)<=1e15?n:null;
  }
  function fill(r){
    if(!r||!coin(r.coin)||!Number.isSafeInteger(r.time)||r.time<0||
      !Number.isSafeInteger(r.tid)||r.tid<0||!Number.isSafeInteger(r.oid)||r.oid<0||
      !['A','B'].includes(r.side)||typeof r.dir!=='string'||r.dir.length>80)return null;
    const px=number(r.px),sz=number(r.sz),start=number(r.startPosition),pnl=number(r.closedPnl),fee=number(r.fee);
    if(!(px>0)||!(sz>0)||start===null||pnl===null||fee===null)return null;
    return {coin:r.coin,time:r.time,tid:r.tid,oid:r.oid,side:r.side,dir:r.dir,px,sz,start,pnl,fee,
      feeToken:coin(r.feeToken)?r.feeToken:null,hash:typeof r.hash==='string'&&/^0x[0-9a-f]{64}$/i.test(r.hash)?r.hash:null};
  }
  const key=r=>[r.time,r.coin,r.tid,r.oid,r.side].join('|');
  function unique(rows){
    const m=new Map();let conflicts=0;
    for(const r of rows){const k=key(r),old=m.get(k);
      if(old&&JSON.stringify(old)!==JSON.stringify(r)){conflicts++;continue;}m.set(k,r);}
    return {rows:[...m.values()].sort((a,b)=>a.time-b.time||a.tid-b.tid||a.oid-b.oid||a.coin.localeCompare(b.coin)),conflicts};
  }
  // Split every potentially saturated inclusive time interval. Do not rely on
  // sort order, a timestamp cursor, or the upstream's undocumented cap behavior.
  async function collect(readPage,asof,{maxPages=192,onProgress=()=>{},pause=async()=>{}}={}){
    const stack=[[0,asof]],raw=[];let pages=0,complete=true,reason=null;
    while(stack.length){
      if(pages>=maxPages){complete=false;reason='REQUEST_BUDGET';break;}
      const [start,end]=stack.pop();
      let p;try{p=await readPage(start,end);}catch{complete=false;reason='UPSTREAM_UNAVAILABLE';break;}
      pages++;
      if(!p||p.status!=='ok'||p.start!==start||p.end!==end||!Array.isArray(p.rows)||
        !Number.isInteger(p.raw_count)||p.raw_count<0||p.raw_count>2000||
        !Number.isInteger(p.invalid)||p.invalid<0||p.raw_count!==p.rows.length+p.invalid||
        p.rows.some(r=>!r||!Number.isSafeInteger(r.time)||r.time<start||r.time>end)){
        complete=false;reason='INVALID_PAGE';break;}
      if(p.invalid){raw.push(...p.rows);complete=false;reason='MALFORMED_SOURCE_ROWS';break;}
      if(p.raw_count>=CAP){
        if(start===end){raw.push(...p.rows);complete=false;reason='SAME_TIMESTAMP_CAP';break;}
        const mid=start+Math.floor((end-start)/2);stack.push([start,mid],[mid+1,end]);
      }else raw.push(...p.rows);
      onProgress({pages,fills:raw.length,pending:stack.length});
      if(raw.length>RETAINED){complete=false;reason='RETENTION_CHANGED_OR_CONFLICT';break;}
      if(stack.length)await pause(p.raw_count);
    }
    const u=unique(raw);if(u.conflicts){complete=false;reason='CONFLICTING_FILL_ID';}
    return {rows:u.rows,complete,reason,pages};
  }
  const near=(a,b)=>Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(a),Math.abs(b));
  const sign=n=>Math.abs(n)<1e-12?0:Math.sign(n);
  // Rank only reconciled native USDC fill P&L over one common 30-day window.
  // Opening fees, including fees on positions still open, are counted once.
  // Funding, other quote currencies, spot, portfolio and cash flows are excluded.
  function analyze(history,meta,asof){
    const start=asof-30*DAY,book=new Map(),details=[],tokens=new Map(),groups=new Map();
    const u=unique(history.rows||[]),anchors=Array.isArray(meta.anchor_rows)?meta.anchor_rows:[];
    const observed=new Map(u.rows.map(r=>[key(r),JSON.stringify(r)]));
    const anchorUnique=unique(anchors),anchorCount=meta.anchor_raw_count;
    const anchorOK=meta.anchor_valid===true&&Array.isArray(meta.anchor_rows)&&
      Number.isInteger(anchorCount)&&anchorCount>=0&&anchorCount<=ANCHOR_CAP&&
      anchors.length<=anchorCount&&anchorUnique.conflicts===0&&anchorUnique.rows.length===anchors.length&&
      anchors.every(r=>r.time<=asof&&observed.get(key(r))===JSON.stringify(r))&&
      // An unsaturated recent-fill response is the full available account history.
      // Reject extra, unanchored rows when this endpoint can enumerate all fills.
      (anchorCount===ANCHOR_CAP||u.rows.length===anchors.length);
    const earliest=u.rows[0]?.time??null,retentionLimited=u.rows.length>=RETAINED;
    const coverage=history.complete===true&&u.conflicts===0&&anchorOK&&
      ((!retentionLimited&&Number.isInteger(meta.anchor_raw_count)&&meta.anchor_raw_count<ANCHOR_CAP)||
      (earliest!==null&&earliest<start));
    const all=unique([...u.rows,...anchors]);
    const totals={fills:0,closed_fills:0,verified_closed_fills:0,usdc_fees:0,net:null};
    let eligible=coverage&&all.conflicts===0,net=0;
    for(const r of all.rows){
      const inWindow=r.time>=start&&r.time<=asof;
      const perp=/^(?:Open|Close|Add|Reduce) (?:Long|Short)$|^(?:Long > Short|Short > Long)$|^Liquidated (?:Cross|Isolated) (?:Long|Short)$/.test(r.dir);
      const native=perp&&/^[A-Za-z0-9_.-]{1,40}$/.test(r.coin);
      const before=r.start,delta=(r.side==='B'?1:-1)*r.sz,after=before+delta,old=book.get(r.coin);
      const entry=sign(before)===0?null:old&&near(old.size,before)?old.entry:null;
      const closing=perp&&sign(before)!==0&&sign(before)!==sign(delta)?Math.min(Math.abs(before),r.sz):0;
      const opening=perp?r.sz-closing:0;
      const direction=closing?(before>0?'LONG':'SHORT'):perp?(delta>0?'LONG':'SHORT'):null;
      const openDirection=opening>0?(delta>0?'LONG':'SHORT'):null;
      let verified=false;
      if(perp){
        const expected=closing===0?0:entry===null?null:(r.px-entry)*closing*sign(before);
        const tolerance=0.00001+Math.abs(r.px*closing)*0.00000001;
        const dirOK=r.dir.includes(' > ')?closing>0&&opening>0&&r.dir.startsWith(direction==='LONG'?'Long':'Short'):
          r.dir.startsWith('Liquidated')?closing>0&&r.dir.endsWith(direction==='LONG'?'Long':'Short'):
          r.dir.startsWith('Close')||r.dir.startsWith('Reduce')?closing>0&&opening===0&&r.dir.endsWith(direction==='LONG'?'Long':'Short'):
          closing===0&&r.dir.endsWith(openDirection==='LONG'?'Long':'Short');
        verified=expected!==null&&Math.abs(expected-r.pnl)<=tolerance&&(!old||near(old.size,before))&&dirOK;
        let next=entry;
        if(sign(after)===0||near(after,0))next=null;
        else if(sign(before)===0||sign(after)!==sign(before))next=r.px;
        else if(opening>0&&entry!==null)next=(Math.abs(before)*entry+opening*r.px)/Math.abs(after);
        book.set(r.coin,{size:near(after,0)?0:after,entry:next});
      }
      const feeOK=r.feeToken==='USDC',realizedNet=native&&verified&&feeOK?r.pnl-r.fee:null;
      details.push({...r,direction,open_direction:openDirection,closing_size:closing,opening_size:opening,
        entry:closing?entry:perp?r.px:null,exit:closing?r.px:null,gross_reconciled:verified,net_fill_pnl:realizedNet});
      if(!inWindow)continue;
      totals.fills++;
      const token=r.feeToken||'UNKNOWN';tokens.set(token,(tokens.get(token)||0)+r.fee);
      if(feeOK)totals.usdc_fees+=r.fee;
      if(closing){totals.closed_fills++;if(verified&&native&&feeOK)totals.verified_closed_fills++;}
      if(realizedNet===null){eligible=false;continue;}
      net+=realizedNet;
      function add(side,pnl,fee,n){
        const k=r.coin+' '+side,g=groups.get(k)||{coin:r.coin,side,net:0,closed_fills:0};
        g.net+=pnl-fee;g.closed_fills+=n;groups.set(k,g);
      }
      if(closing)add(direction,r.pnl,r.fee*closing/r.sz,1);
      if(opening)add(openDirection,0,r.fee*opening/r.sz,0);
    }
    const zeroVolume=meta.leaderboard?.volume===0&&meta.leaderboard?.pnl>0;
    eligible=eligible&&!zeroVolume&&totals.verified_closed_fills>=1&&totals.closed_fills===totals.verified_closed_fills;
    if(eligible)totals.net=net;
    return {details,totals,fee_tokens:[...tokens].map(([token,value])=>({token,value})),
      groups:eligible?[...groups.values()].sort((a,b)=>b.net-a.net):[],eligible,coverage,anchor_ok:anchorOK,
      retention_limited:retentionLimited,reason:zeroVolume?'ZERO_VOLUME_POSITIVE_LEADERBOARD':
        !anchorOK?'ANCHOR_MISMATCH':!coverage?(history.reason||'WINDOW_COVERAGE_NOT_ESTABLISHED'):
        !eligible?'UNRECONCILED_OR_NO_NATIVE_USDC_CLOSES':null,asof,start,earliest};
  }
  const rank=(profiles,asof)=>profiles.filter(p=>p.analysis?.eligible&&p.analysis.asof===asof&&Number.isFinite(p.analysis.totals.net))
    .sort((a,b)=>b.analysis.totals.net-a.analysis.totals.net||a.address.localeCompare(b.address));
  return {DAY,CAP,ANCHOR_CAP,RETAINED,ADDRESS,COIN,coin,number,fill,key,unique,collect,analyze,rank};
});
