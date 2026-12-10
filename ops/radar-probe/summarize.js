'use strict';
// Print a compact, readable summary of each probed response to the job log.
const fs=require('fs');
const short=(v,d=0)=>{if(Array.isArray(v))return v.length?[short(v[0],d+1),'…len '+v.length]:[];if(v&&typeof v==='object'){if(d>3)return '{…}';const o={};for(const [k,x] of Object.entries(v))o[k]=short(x,d+1);return o;}if(typeof v==='string'&&v.length>90)return v.slice(0,90)+'…';return v;};
const api=JSON.parse(fs.readFileSync('out/openapi.json','utf8'));
const want=['/v2/trades','/v2/activity','/v2/user-stats','/v2/positions','/v2/holders','/v2/prices-history','/v2/leaderboard','/v2/biggest-winners','/v2/oi'];
for(const p of want){const g=api.paths?.[p]?.get;if(!g)continue;console.log('### '+p+' params: '+(g.parameters||[]).map(x=>{const r=x.$ref?x.$ref.split('/').pop():x.name;const P=x.$ref?api.components.parameters[r]:x;return P.name+(P.required?'*':'')+':'+(P.schema?.enum?P.schema.enum.join('|'):P.schema?.type||'')}).join(', '));}
for(const f of fs.readdirSync('out').filter(f=>f!=='openapi.json'&&f.endsWith('.json')).sort()){
  let d;try{d=JSON.parse(fs.readFileSync('out/'+f,'utf8'));}catch{console.log('=== '+f+' (unparseable/trimmed) '+fs.readFileSync('out/'+f,'utf8').slice(0,600));continue;}
  console.log('=== '+f+' '+JSON.stringify(short(d)).slice(0,3500));
}
const tags=JSON.parse(fs.readFileSync('out/gamma_tags.json','utf8'));
console.log('=== TAG SLUGS '+(Array.isArray(tags)?tags:tags.data||[]).map(t=>t.slug).join(' '));
