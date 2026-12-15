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
  const isPerp=r=>/^(?:Open|Close|Add|Reduce) (?:Long|Short)$|^(?:Long > Short|Short > Long)$|^Liquidated (?:Cross|Isolated) (?:Long|Short)$/.test(r.dir);
  const isNative=r=>isPerp(r)&&/^[A-Za-z0-9_.-]{1,40}$/.test(r.coin);
  const isExcluded=r=>(isPerp(r)&&r.coin.includes(':'))||
    (/^(?:Buy|Sell|Spot Dust Conversion)$/.test(r.dir)&&(/^(?:@|#)\d+$/.test(r.coin)||r.coin.includes('/')));
  const endSize=r=>r.start+(r.side==='B'?1:-1)*r.sz;
  // Exchange trade IDs are not sequence numbers. Within a timestamp and asset,
  // accept only an unambiguous position-continuity chain. An unresolved group
  // cannot supply an entry basis for later fills until the position resets.
  function orderFills(rows){
    const groups=new Map(),ends=new Map(),ordered=[];
    for(const r of rows){
      if(!isPerp(r)){ordered.push({...r,order_ok:true});continue;}
      const k=r.time+'|'+r.coin;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);
    }
    for(const group of groups.values()){
      const coin=group[0].coin,rest=group.slice(),chain=[];
      let expected=ends.has(coin)?ends.get(coin):null;
      while(rest.length){
        let candidates;
        if(expected!==null)candidates=rest.filter(r=>near(r.start,expected));
        else if(rest.length===1)candidates=rest;
        else candidates=rest.filter(r=>!rest.some(s=>s!==r&&near(endSize(s),r.start)));
        if(candidates.length!==1)break;
        const r=candidates[0];rest.splice(rest.indexOf(r),1);chain.push(r);expected=endSize(r);
      }
      if(rest.length){ends.delete(coin);for(const r of group)ordered.push({...r,order_ok:false});}
      else{ends.set(coin,expected);for(const r of chain)ordered.push({...r,order_ok:true});}
    }
    // Stable sort retains the recovered within-asset order.
    return ordered.sort((a,b)=>a.time-b.time);
  }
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
    const earliest=u.rows[0]?.time??null;
    // The recent-fill endpoint is sampled after the rounded asof. Its raw
    // count includes newer fills omitted from anchor_rows. Those fills still
    // consume the venue's retained-history capacity. Count the known newer
    // fills before deciding whether coverage requires a pre-window anchor.
    const newerCount=anchorOK?anchorCount-anchors.length:0;
    const retentionLimited=u.rows.length+newerCount>=RETAINED;
    const coverage=history.complete===true&&u.conflicts===0&&anchorOK&&
      (!retentionLimited||(earliest!==null&&earliest<start));
    const all=unique([...u.rows,...anchors]);
    const totals={fills:0,native_fills:0,excluded_fills:0,unknown_fills:0,closed_fills:0,verified_closed_fills:0,usdc_fees:0,gross:null,net:null,absolute_replay_residual:0,replay_tolerance_sum:0};
    let eligible=coverage&&all.conflicts===0,net=0;
    for(const r of orderFills(all.rows)){
      const inWindow=r.time>=start&&r.time<=asof;
      const perp=isPerp(r),native=isNative(r),excluded=isExcluded(r);
      const before=r.start,delta=(r.side==='B'?1:-1)*r.sz,after=before+delta,old=book.get(r.coin);
      const entry=sign(before)===0?null:old&&near(old.size,before)?old.entry:null;
      const closing=perp&&sign(before)!==0&&sign(before)!==sign(delta)?Math.min(Math.abs(before),r.sz):0;
      const opening=perp?r.sz-closing:0;
      const direction=closing?(before>0?'LONG':'SHORT'):perp?(delta>0?'LONG':'SHORT'):null;
      const openDirection=opening>0?(delta>0?'LONG':'SHORT'):null;
      let verified=false,residual=null,tolerance=null;
      if(perp&&!r.order_ok)book.delete(r.coin);
      if(perp&&r.order_ok){
        const expected=closing===0?0:entry===null?null:(r.px-entry)*closing*sign(before);
        // Raw API closedPnl is reconciled as gross, not the fee-inclusive UI
        // P&L. Allow a bounded 2ppm of closing entry notional + 2 micro-USDC
        // for source entry rounding; reject a fee-inclusive interpretation
        // that is also within that bound. Never use tolerance to manufacture P&L.
        tolerance=0.000002+(entry===null?0:Math.abs(entry*closing)*0.000002);
        residual=expected===null?null:r.pnl-expected;
        const grossUnambiguous=residual!==null&&Math.abs(residual)<=tolerance&&
          (closing===0||r.fee===0||Math.abs(residual+r.fee)>tolerance);
        const dirOK=r.dir.includes(' > ')?closing>0&&opening>0&&r.dir.startsWith(direction==='LONG'?'Long':'Short'):
          r.dir.startsWith('Liquidated')?closing>0&&r.dir.endsWith(direction==='LONG'?'Long':'Short'):
          r.dir.startsWith('Close')||r.dir.startsWith('Reduce')?closing>0&&opening===0&&r.dir.endsWith(direction==='LONG'?'Long':'Short'):
          closing===0&&r.dir.endsWith(openDirection==='LONG'?'Long':'Short');
        verified=grossUnambiguous&&(!old||near(old.size,before))&&dirOK;
        let next=entry;
        if(sign(after)===0||near(after,0))next=null;
        else if(sign(before)===0||sign(after)!==sign(before))next=r.px;
        else if(opening>0&&entry!==null)next=(Math.abs(before)*entry+opening*r.px)/Math.abs(after);
        book.set(r.coin,{size:near(after,0)?0:after,entry:next});
      }
      const feeOK=r.feeToken==='USDC',realizedNet=native&&verified&&feeOK?r.pnl-r.fee:null;
      details.push({...r,direction,open_direction:openDirection,closing_size:closing,opening_size:opening,
        entry:closing&&r.order_ok?entry:perp&&!closing?r.px:null,exit:closing?r.px:null,gross_reconciled:verified,net_fill_pnl:realizedNet,replay_residual:residual,replay_tolerance:tolerance});
      if(!inWindow)continue;
      totals.fills++;
      const token=r.feeToken||'UNKNOWN';tokens.set(token,(tokens.get(token)||0)+r.fee);
      if(excluded){totals.excluded_fills++;continue;}
      if(!native){totals.unknown_fills++;eligible=false;continue;}
      totals.native_fills++;
      if(feeOK)totals.usdc_fees+=r.fee;
      if(closing){totals.closed_fills++;if(verified&&feeOK)totals.verified_closed_fills++;}
      if(realizedNet===null){eligible=false;continue;}
      if(closing){totals.absolute_replay_residual+=Math.abs(residual);totals.replay_tolerance_sum+=tolerance;}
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
    if(eligible){totals.net=net;totals.gross=net+totals.usdc_fees;}
    return {details,totals,fee_tokens:[...tokens].map(([token,value])=>({token,value})),
      groups:eligible?[...groups.values()].sort((a,b)=>b.net-a.net):[],eligible,coverage,anchor_ok:anchorOK,
      retention_limited:retentionLimited,reason:zeroVolume?'ZERO_VOLUME_POSITIVE_LEADERBOARD':
        !anchorOK?'ANCHOR_MISMATCH':!coverage?(history.reason||'WINDOW_COVERAGE_NOT_ESTABLISHED'):
        !eligible?'UNRECONCILED_OR_NO_NATIVE_USDC_CLOSES':null,asof,start,earliest};
  }
  const rank=(profiles,asof)=>profiles.filter(p=>p.analysis?.eligible&&p.analysis.asof===asof&&Number.isFinite(p.analysis.totals.net))
    .sort((a,b)=>b.analysis.totals.net-a.analysis.totals.net||a.address.localeCompare(b.address));
  return {DAY,CAP,ANCHOR_CAP,RETAINED,ADDRESS,COIN,coin,number,fill,key,unique,collect,orderFills,analyze,rank};
});
