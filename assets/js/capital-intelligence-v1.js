'use strict';
(()=>{const $=id=>document.getElementById(id),node=(tag,text,cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n;};
let data=null,busy=false;
function link(url){const a=node('a','Original source');try{const u=new URL(url);if(u.protocol==='https:'&&['www.federalreserve.gov','fiscaldata.treasury.gov','api.fiscaldata.treasury.gov'].includes(u.hostname)){a.href=u.href;a.target='_blank';a.rel='noopener noreferrer';}}catch{}return a;}
function tile(parent,label){const el=node('article','','tile');el.append(node('h3',label));parent.append(el);return el;}
function render(){
 const target=$('observations');target.replaceChildren();if(!data)return;
 const filter=$('filter').value;const recent=new Map();
 for(const o of data.observations){if(filter&&o.series!==filter)continue;if(!recent.has(o.series)||recent.get(o.series).observation_end<o.observation_end)recent.set(o.series,o);}
 for(const o of recent.values()){const t=tile(target,o.label);const amount=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',notation:'compact',maximumFractionDigits:2,signDisplay:'exceptZero'}).format(o.value_usd);t.append(node('div',amount,'value '+(o.value_usd>0?'positive':o.value_usd<0?'negative':'')),node('p',o.value_type.replaceAll('_',' ')+' · '+o.observation_start+' to '+o.observation_end,'meta'),node('p','Destination: unknown · received '+o.ingested_at,'meta'),node('p','SHA-256: '+o.evidence_sha256,'meta'),link(o.source_url));}
 if(!recent.size)target.append(node('p','No qualified observations available.'));
}
async function load(){if(busy)return;busy=true;$('refresh').disabled=true;try{
 const r=await fetch('/api/capital-flow',{cache:'no-store'});if(!r.ok)throw Error();const p=await r.json();
 if(p.schema_version!==1||p.mode!=='RESEARCH_ONLY'||p.execution_authority!=='NONE'||!Array.isArray(p.sources)||!Array.isArray(p.observations))throw Error();
 data=p;$('status').textContent='Evidence: '+p.status+' · as of '+p.as_of;
 $('publication').textContent=p.publication_mode==='preview_live_not_archived'?'Live official-source preview · not a persistent archive':p.publication_mode==='archive_replay'?'Verified archive replay · research only':'Publication locked or unavailable · research only';
 $('sources').replaceChildren();for(const s of p.sources){const t=tile($('sources'),s.label);t.append(node('p',s.status+' · '+s.cadence,'tag'),node('p',s.ingested_at||'No capture','meta'),link(s.source_url));}render();
 }catch{data=null;$('publication').textContent='Evidence unavailable · research only';$('status').textContent='Evidence unavailable. No values shown.';$('sources').replaceChildren();render();}finally{busy=false;$('refresh').disabled=false;}}
 $('refresh').addEventListener('click',load);$('filter').addEventListener('change',render);load();
})();