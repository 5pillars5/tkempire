'use strict';
const DAY=86400000,GRACE=3600000;
const stamp=x=>typeof x==='string'?Date.parse(x):NaN;
const odds=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=1;
function unavailable(reason){return {status:'unavailable',reason};}
function decision(a,started,finished){
  if(a.after24h!=null)return {kind:'keep'};
  const t=stamp(a.seen_at);
  if(!Number.isFinite(t))return {kind:'close',outcome:unavailable('missing_discovery_time')};
  if(!odds(a.yes_at_scan)||typeof a.toward_yes!=='boolean')return {kind:'close',outcome:unavailable('invalid_discovery_baseline')};
  if(!Number.isFinite(started)||!Number.isFinite(finished)||finished<started)return {kind:'defer'};
  if(finished>t+DAY+GRACE)return {kind:'close',outcome:unavailable('missed_24h_window')};
  if(started<t+DAY)return {kind:'defer'};
  return {kind:'sample'};
}
function observed(a,y,started,finished){
  const d=decision(a,started,finished);
  if(d.kind!=='sample')return d;
  if(!odds(y))return finished>=stamp(a.seen_at)+DAY+GRACE?{kind:'close',outcome:unavailable('no_odds_in_24h_window')}:{kind:'defer'};
  const move=(y-a.yes_at_scan)*(a.toward_yes?1:-1);
  return {kind:'close',outcome:{status:'verified_24h',checked_at:new Date(finished).toISOString(),sample_started_at:new Date(started).toISOString(),yes:y,edge_points:+(move*100).toFixed(1),right_way:move>0}};
}
function classification(a){
  const o=a.after24h;
  if(o==null)return 'pending';
  if(o.status==='unavailable')return 'unavailable';
  const t=stamp(a.seen_at),s=stamp(o.sample_started_at),e=stamp(o.checked_at);
  if(!Number.isFinite(t))return 'unverified_legacy';
  if(Number.isFinite(e)&&(e<t+DAY||e>t+DAY+GRACE))return 'out_of_window';
  if(o.status!=='verified_24h'||!Number.isFinite(s)||!Number.isFinite(e)||s<t+DAY||e<s||e>t+DAY+GRACE||!odds(o.yes)||!odds(a.yes_at_scan)||typeof a.toward_yes!=='boolean')return 'unverified';
  const move=(o.yes-a.yes_at_scan)*(a.toward_yes?1:-1);
  return o.edge_points===+(move*100).toFixed(1)&&o.right_way===(move>0)?'verified_24h':'unverified';
}
function summary(rows){
  const counts={},valid=[];
  for(const a of rows){const k=classification(a);counts[k]=(counts[k]||0)+1;if(k==='verified_24h')valid.push(a);}
  const wins=valid.filter(a=>a.after24h.right_way).length;
  return {total:rows.length,counts,verified:valid.length,direction_hits:wins,direction_hit_rate:valid.length?wins/valid.length:null};
}
function migrate(a,asOf){
  const k=classification(a);
  if(k==='pending'){
    const d=decision(a,asOf,asOf);
    if(d.kind==='close')return {...a,after24h:d.outcome};
  }
  if(['unverified_legacy','out_of_window','unverified'].includes(k)&&a.after24h.status!==k)return {...a,after24h:{...a.after24h,status:k}};
  return a;
}
module.exports={DAY,GRACE,odds,decision,observed,classification,summary,migrate};
