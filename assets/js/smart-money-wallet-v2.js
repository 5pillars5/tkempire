'use strict';
(function(){
 const C=window.EmpireWalletEvidence;if(!C)return;
 const cards=new Map(),results=new Map();
 let asof=Math.floor(Date.now()/300000)*300000,active=new Set(),queue=Promise.resolve(),ranking,rankStatus,rankRows,scan,stale=false,busy=false;
 const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
 const set=(n,t)=>{if(n.textContent!==t)n.textContent=t;};
 const num=v=>Number.isFinite(v)?new Intl.NumberFormat('en-US',{maximumFractionDigits:8}).format(v):'—';
 const usd=v=>Number.isFinite(v)?new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(v):'—';
 const date=v=>Number.isFinite(v)?new Date(v).toLocaleString():'—';
 const line=(k,v)=>el('p',k+': '+v,'wv2-line');
 function source(a){const n=el('a','Original wallet on Hyperliquid ↗');n.href='https://app.hyperliquid.xyz/explorer/address/'+a;n.target='_blank';n.rel='noopener noreferrer';return n;}
 async function get(a,view,extra={}){
   const q=new URLSearchParams({wallet:a,view,asof:String(asof),...extra});
   let r,d;
   for(let attempt=0;attempt<=4;attempt++){
     r=await fetch('/api/smart-money?'+q,{cache:'no-store',signal:AbortSignal.timeout(35000)});
     d=await r.json();
     if(r.status!==429||!['VISITOR_REQUEST_LIMIT','VISITOR_UPSTREAM_BUDGET'].includes(d.reason)||attempt===4||Date.now()-asof>=3540000)break;
     await new Promise(resolve=>setTimeout(resolve,15000));
   }
   if(!r.ok)throw Error(r.status===429?'Shared request budget busy; retry shortly':'HTTP '+r.status);
   if(d.status!=='ok'||d.source!=='HYPERLIQUID_PUBLIC_WALLET_EVIDENCE_V2')throw Error('source');
   return d;
 }
 function updateRank(){
   if(!ranking)return;
   const inspected=[...results.values()].filter(p=>active.has(p.address));
   const ranked=stale?[]:C.rank(inspected,asof);
   set(rankStatus,(stale?'Watchlist unavailable · ':'')+inspected.length+'/'+active.size+' inspected · '+ranked.length+' qualified · '+date(asof));
   const signature=JSON.stringify([stale,ranked.map(p=>[p.address,p.analysis.totals.net])]);
   if(rankRows.dataset.signature===signature)return;
   rankRows.dataset.signature=signature;rankRows.replaceChildren();
   for(const p of ranked)rankRows.append(el('li',p.address.slice(0,8)+'…'+p.address.slice(-4)+' · '+usd(p.analysis.totals.net)));
   if(!ranked.length)rankRows.append(el('li',stale?'Ranking unavailable during source outage.':'No qualified evidence yet.'));
 }
 function init(root){
   if(ranking)return;
   ranking=el('details',null,'wv2-ranking');rankStatus=el('p',null,'wv2-rank-status');rankStatus.setAttribute('aria-live','polite');rankRows=el('ol');
   scan=el('button','Inspect next wallet');scan.type='button';
   ranking.append(el('summary','Verified fill profitability ranking'),el('p','Common 30-day window; native USDC perpetual fill P&L minus signed trading fees. Excludes funding, spot, unrealized gains and transfers. Only reconciled, coverage-qualified wallets are ranked. Not account ROI.'),rankStatus,scan,rankRows);
   root.before(ranking);
   scan.addEventListener('click',async()=>{
     if(busy||stale)return;busy=true;scan.disabled=true;
     try{for(const a of active){if(stale)break;if(!results.has(a)){await load(cards.get(a));break;}}}
     finally{busy=false;scan.disabled=stale;updateRank();}
   });
 }
 function paint(c,p){
   const a=p.analysis,m=p.meta,b=c.body;b.replaceChildren(source(c.address));
   b.append(el('h4','Active perpetual longs and shorts'),line('Snapshot',m.positions.observed_at+(m.positions.complete?' · queried venues complete':' · partial coverage')));
   if(!m.positions.rows.length)b.append(el('p',m.positions.complete?'No active perpetual positions reported':'No positions returned; completeness unknown'));
   for(const r of m.positions.rows)b.append(el('strong',r.side+' '+r.coin,r.side==='LONG'?'up':'dn'),line('Entry / size',num(r.entry)+' / '+num(r.size)),line('Position value / unrealized P&L (source units)',num(r.value)+' / '+num(r.upnl)));
   b.append(el('h4','30-day evidence'),line('Qualification',a.eligible?'Qualified fill evidence':(a.reason||'Unverified').replaceAll('_',' ')),
     line('Available fills',a.details.length+' · oldest '+date(a.earliest)),line('Coverage',p.history.complete&&a.anchor_ok?'Retained ranges scanned':'Partial or unverified'),
     line('Retention','Exchange history limited to recent retained fills'),line('Closing fills',a.totals.closed_fills+' · '+a.totals.verified_closed_fills+' reconciled'),
     line('Net fill P&L',usd(a.totals.net)),line('Signed native USDC fees',usd(a.totals.usdc_fees)),line('Excluded fills',String(a.totals.excluded_fills||0)));
   for(const f of a.fee_tokens)if(f.token!=='USDC')b.append(line('Fees '+f.token,num(f.value)));
   if(m.investigation){
     const i=m.investigation;b.append(el('h4','Zero-volume profit investigation'),line('Reported gain / volume',usd(m.leaderboard.pnl)+' / '+usd(m.leaderboard.volume)),el('p',i.note));
     for(const [k,v] of Object.entries(i.portfolio||{}))b.append(line(k,'volume '+num(v.volume)+' · P&L change '+num(v.pnl_change)));
     b.append(line('Non-funding ledger',i.non_funding_ledger?i.non_funding_ledger.count+' events'+(i.non_funding_ledger.incomplete?' (partial)':''):'Unavailable'));
     for(const t of i.non_funding_ledger?.types||[])b.append(line(t.type,String(t.count)));
     b.append(line('Funding records',i.funding_count===null?'Unavailable':String(i.funding_count)),line('Spot balances',i.spot_balances===null?'Unavailable':i.spot_balances.map(x=>x.coin+' '+num(x.total)).join(' · ')||'None reported'));
   }
   if(a.groups.length){b.append(el('h4','Qualified asset and direction contribution'));for(const g of a.groups)b.append(line(g.side+' '+g.coin,usd(g.net)));}
   b.append(el('h4','Available trade history'),el('p','Raw exchange fills, not inferred round trips. Entry may be unknown if older evidence is missing.'));
   const filter=el('select');filter.setAttribute('aria-label','Filter wallet fills');
   for(const [k,v] of [['ALL','All fills'],['LONG','Longs'],['SHORT','Shorts'],['CLOSE','Closing fills']]){const n=el('option',v);n.value=k;filter.append(n);}
   const list=el('div'),more=el('button','More fills');more.type='button';let count=0,rows=[];
   function page(reset){
     if(reset){count=0;list.replaceChildren();rows=a.details.slice().reverse().filter(r=>filter.value==='ALL'||filter.value==='CLOSE'&&r.closing_size>0||filter.value===r.direction||filter.value===r.open_direction);}
     for(const r of rows.slice(count,count+25)){
       const n=el('div',null,'wv2-fill');n.append(el('strong',r.coin+' · '+r.dir),line('Time',date(r.time)),line('Fill price / quantity',num(r.px)+' / '+num(r.sz)),
         line('Entry / exit',num(r.entry)+' / '+num(r.exit)),line('Raw closed P&L',num(r.pnl)),line('Fee',num(r.fee)+' '+(r.feeToken||'unknown')),line('Reconciled net fill P&L',usd(r.net_fill_pnl)));
       if(r.hash&&!/^0x0{64}$/.test(r.hash)){const l=el('a','Source transaction ↗');l.href='https://app.hyperliquid.xyz/explorer/tx/'+r.hash;l.target='_blank';l.rel='noopener noreferrer';n.append(l);}
       list.append(n);
     }
     count=Math.min(count+25,rows.length);more.hidden=count>=rows.length;set(more,'More fills ('+count+'/'+rows.length+')');
     if(!rows.length)list.append(el('p','No matching available fills.'));
   }
   filter.addEventListener('change',()=>page(true));more.addEventListener('click',()=>page(false));b.append(filter,list,more);page(true);
 }
 function load(c){
   if(!c||stale||!active.has(c.address))return Promise.resolve();
   if(c.pending)return c.pending;
   if(results.has(c.address))return Promise.resolve();
   if(Date.now()-asof>3600000){c.body.replaceChildren(source(c.address),el('p','Evidence session expired. Refresh the page to start a new session.'));return Promise.resolve();}
   c.body.replaceChildren(source(c.address),el('p','Loading exchange evidence…'));const progress=c.body.lastChild;
   c.pending=queue.then(async()=>{
     if(stale||!active.has(c.address))throw Error('watchlist');
     const m=await get(c.address,'meta');
     if(m.address!==c.address||m.asof!==asof||!Array.isArray(m.positions?.rows))throw Error('invalid profile');
     const history=await C.collect((s,e)=>get(c.address,'fills',{start:String(s),end:String(e)}),asof,{
       onProgress:z=>set(progress,z.pages+' requests · '+z.fills+' fills'),
       pause:n=>new Promise(r=>setTimeout(r,Math.ceil((20+Math.ceil(n/20))/15)*1000))
     });
     const p={address:c.address,meta:m,history,analysis:C.analyze(history,m,asof)};
     paint(c,p);
     if(history.reason==='UPSTREAM_UNAVAILABLE'){
       c.body.append(el('p','Fill evidence temporarily unavailable. Partial inspection is not ranked.'));
       const retry=el('button','Retry');retry.type='button';retry.onclick=()=>load(c);c.body.append(retry);
       updateRank();return;
     }
     results.set(c.address,p);updateRank();
   }).catch(()=>{c.body.replaceChildren(source(c.address),el('p','Evidence unavailable. Not ranked.'));const retry=el('button','Retry');retry.type='button';retry.onclick=()=>load(c);c.body.append(retry);}).finally(()=>{c.pending=null;});
   queue=c.pending;return c.pending;
 }
 function card(a){
   const node=el('details',null,'wl wv2-card'),summary=el('summary'),who=el('strong'),stats=el('span'),positions=el('span'),body=el('div',null,'wv2-body');
   summary.append(who,stats,positions);node.append(summary,body);body.append(source(a),el('p','Expand for source evidence.'));
   const c={address:a,node,who,stats,positions,body,pending:null};
   node.addEventListener('toggle',()=>{if(node.open)load(c);});return c;
 }
 function render(d){
   const root=document.getElementById('smWallets');if(!root||!Array.isArray(d.wallets))return;
   init(root);
   const at=Date.parse(d.watchlist_at);
   if(!Number.isFinite(at)||at>Date.now()+60000||Date.now()-at>48*3600000){unavailable();const meta=document.getElementById('smMeta');if(meta)set(meta,'Wallet rankings stale. Last snapshot only.');return;}
   stale=false;scan.disabled=busy;
   active=new Set(d.wallets.filter(w=>C.ADDRESS.test(w.address||'')).map(w=>w.address));
   for(const w of d.wallets){
     if(!active.has(w.address))continue;
     let c=cards.get(w.address);if(!c){c=card(w.address);cards.set(w.address,c);root.append(c.node);}
     set(c.who,'#'+w.rank+' '+String(w.wallet||w.address.slice(0,8)));
     const suspect=w.month?.vlm===0&&w.month?.pnl>0;
     set(c.stats,usd(w.month?.pnl)+' reported month · '+(suspect?'ZERO VOLUME · UNVERIFIED':'tap to inspect'));
     const ps=Array.isArray(w.positions)?w.positions:[];
     set(c.positions,w.live?(ps.map(p=>p.side+' '+p.coin+' '+usd(p.value)).join(' · ')+(w.n_positions>ps.length?' · +'+(w.n_positions-ps.length):'')||'Flat (native snapshot)'):'Positions unavailable');
     c.node.classList.toggle('wv2-suspect',suspect);delete c.node.dataset.stale;c.node.removeAttribute('aria-label');
   }
   for(const [a,c] of cards)if(!active.has(a)){
     if(c.node.open||c.node.contains(document.activeElement))set(c.stats,'No longer tracked · historical evidence only');
     else{c.node.remove();cards.delete(a);results.delete(a);}
   }
   updateRank();
 }
 function unavailable(){stale=true;if(scan)scan.disabled=true;for(const c of cards.values()){c.node.dataset.stale='true';c.node.setAttribute('aria-label','Wallet snapshot stale; previously displayed evidence retained');}updateRank();}
 window.EmpireWalletV2={render,unavailable};
})();
