'use strict';
/* Research only: are the 15m take-profit targets too far away?
 * Same walk-forward B/S setups and stop rule as the 15m chart study (assets/js/eai-setups.js),
 * scored with the published trade rule (trades.js: thirds, conservative stop-first, fees, time limit).
 * Only the target ladder changes. Data is split in two halves by time; a ladder only "wins" if it
 * beats the current 1R/2R/3R in BOTH halves, so we don't pick a ladder that fit one stretch of luck.
 * Prints a table. Writes nothing. Paper research, not advice.
 * Usage: node ops/eai-setup-alerts-v1/tp15-target-study.js */
const S=require('../../assets/js/eai-setups.js');
const T=require('./trades.js');
const {postInfo}=require('../../lib/eai-market-core.js');

const STEP=900000,COUNT=5000;
const MARKETS={BTC:'BTC',ETH:'ETH',SOL:'SOL',XRP:'XRP',EUR:'xyz:EUR',JPY:'xyz:JPY'};
const LADDERS={'1R/2R/3R (current)':[1,2,3],'1R/1.5R/2R':[1,1.5,2],'0.75R/1.5R/2.25R':[.75,1.5,2.25],
  '0.75R/1.25R/2R':[.75,1.25,2],'0.5R/1R/1.5R':[.5,1,1.5]};
const fx=p=>p==='EUR'||p==='JPY';

async function candles(p,now){
  const rows=await postInfo({type:'candleSnapshot',req:{coin:MARKETS[p],interval:'15m',startTime:now-(COUNT+5)*STEP,endTime:now}},4e6);
  if(!Array.isArray(rows))return [];
  return rows.map(r=>({t:+r.t,o:+r.o,h:+r.h,l:+r.l,c:+r.c,v:+r.v}))
    .filter(k=>k.t+STEP<=now&&[k.o,k.h,k.l,k.c].every(x=>x>0)&&(!fx(p)||!S.fxClosed(k.t)));
}
function score(list){
  const n=list.length,w=list.filter(r=>r>0).length,sum=list.reduce((a,b)=>a+b,0),
    gw=list.filter(r=>r>0).reduce((a,b)=>a+b,0),gl=-list.filter(r=>r<0).reduce((a,b)=>a+b,0);
  return {n,win:n?w/n*100:0,avg:n?sum/n:0,pf:gl?gw/gl:null,tp1:0};
}
(async()=>{
  const now=Math.floor(Date.now()/STEP)*STEP,rows={};
  for(const name of Object.keys(LADDERS))rows[name]={all:[],a:[],b:[],tp1:0};
  let span=[Infinity,-Infinity];
  for(const p of Object.keys(MARKETS)){
    const c=await candles(p,now);if(c.length<300){console.log('skip',p,c.length);continue;}
    span=[Math.min(span[0],c[0].t),Math.max(span[1],c.at(-1).t)];
    const mid=c[Math.floor(c.length/2)].t,series=c.concat([{...c.at(-1),t:c.at(-1).t+STEP}]);
    const setups=S.computeSetups(series,fx(p)?{minTol:.00005}:undefined).map(z=>S.withTargets(z,c)).filter(z=>z.targets);
    for(const z of setups)for(const [name,m] of Object.entries(LADDERS)){
      const d=z.side==='BUY'?1:-1,q={...z,targets:m.map(k=>z.entry+d*z.risk*k)};
      const sim=T.simulate(q,c);if(!sim||!sim.closed)continue;
      // trades.js books TP n as n R; rescale realized R to this ladder's multiples.
      let r=0,open=3;for(const h of sim.hits){r+=m[h.n-1];open--;}
      if(sim.stop)r-=open;else if(sim.expire){const k=c[sim.closed_i];r+=open*(k.c-q.entry)*d/q.risk;}
      r=r/3-sim.fee_r;const R=rows[name];R.all.push(r);(z.t<mid?R.a:R.b).push(r);if(sim.hits.length)R.tp1++;
    }
  }
  const f=(x,d=2)=>x==null?'—':x.toFixed(d);
  console.log(`15m target ladder study · ${Object.keys(MARKETS).join(', ')} · ${new Date(span[0]).toISOString().slice(0,10)} to ${new Date(span[1]).toISOString().slice(0,10)}`);
  console.log('ladder                 trades  win%   TP1%   avgR    PF   | 1st half avgR | 2nd half avgR');
  const base=rows['1R/2R/3R (current)'];
  for(const [name,R] of Object.entries(rows)){const s=score(R.all),a=score(R.a),b=score(R.b);
    console.log(`${name.padEnd(22)} ${String(s.n).padStart(6)} ${f(s.win,1).padStart(5)} ${f(R.tp1/s.n*100,1).padStart(6)} ${f(s.avg,3).padStart(7)} ${f(s.pf).padStart(5)}   |  ${f(a.avg,3).padStart(8)}     |  ${f(b.avg,3).padStart(8)}`+
      (name!=='1R/2R/3R (current)'&&a.avg>score(base.a).avg&&b.avg>score(base.b).avg?'   beats current in both halves':''));}
  console.log('R = multiples of initial risk, after 0.09% round-trip fees. Price touches on closed candles, not fills. Research only.');
})().catch(e=>{console.error(e);process.exit(1);});
