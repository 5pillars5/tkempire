(() => {
'use strict';
const $=id=>document.getElementById(id), status=$('footballStatus'), rows=$('footballRows');let run=0, data=null;
const n=(tag,text,cls)=>{const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e;};
function render(){
  rows.replaceChildren();if(!data)return;
  const q=$('footballSearch').value.trim().toLowerCase(),view=$('footballView').value;
  const matching=data.rows.filter(r=>(!q||(r.home+' '+r.away).toLowerCase().includes(q))&&(view==='results'?r.status==='reported_result':view==='missing'?r.status==='past_result_missing':['scheduled','today_result_missing'].includes(r.status)));
  const ordered=view==='results'||view==='missing'?matching.slice().reverse():matching;
  $('footballSummary').textContent=data.competition+' · '+data.result_count+' reported results / '+data.fixture_count+' fixtures · '+data.past_result_missing+' past dates without scores · Latest reported result date: '+(data.latest_result_date||'unknown')+'.';
  $('footballCount').textContent='Showing '+Math.min(12,ordered.length)+' of '+ordered.length+' matches in this view.';
  for(const r of ordered.slice(0,12)){const card=n('article','','sport-card');card.append(n('h3',r.home+' vs '+r.away),n('p',r.date+(r.round?' · '+r.round:''),'sport-meta'),n('p',r.status==='reported_result'&&Array.isArray(r.score)?'Reported final: '+r.score.join(' – '):r.status==='past_result_missing'?'Past date; result unavailable':r.status==='today_result_missing'?'Today; result unavailable':'Scheduled in dataset','sport-score'));rows.append(card);}
  if(!ordered.length)rows.append(n('p','No matching records in this view.','sport-note'));
}
async function load(){
  const token=++run, ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),11000);data=null;render();$('footballSummary').textContent='';$('footballCount').textContent='';status.textContent='Loading community dataset…';rows.setAttribute('aria-busy','true');
  try{
    const r=await fetch('/api/sports-football?league='+encodeURIComponent($('footballLeague').value)+'&season='+encodeURIComponent($('footballSeason').value),{signal:ctl.signal});if(!r.ok)throw Error('fetch');
    const d=await r.json();if(d.status!=='ok'||d.not_live!==true||!Array.isArray(d.rows)||d.rows.length>1000)throw Error('schema');
    if(token!==run)return;data=d;status.textContent='Dataset retrieved '+new Date(d.snapshot_fetched_at).toLocaleString()+'. Community-reported results, not a live scoreboard.';render();
  }catch{if(token===run){status.textContent='Dataset unavailable; no scores inferred.';data=null;render();}}finally{clearTimeout(timer);if(token===run)rows.setAttribute('aria-busy','false');}
}
for(const id of ['footballLeague','footballSeason'])$(id).addEventListener('change',load);
for(const id of ['footballSearch','footballView'])$(id).addEventListener(id==='footballSearch'?'input':'change',render);
$('footballRefresh').addEventListener('click',load);load();
})();
