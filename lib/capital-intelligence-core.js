'use strict';
// Genesis Capital Intelligence v1: official aggregate observations only, never orders.
const {createHash}=require('node:crypto');
const DAY=86400000;
const H8='https://www.federalreserve.gov/releases/h8/current/default.htm';
const DTS='https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance?sort=-record_date,src_line_nbr&page%5Bsize%5D=120';
const DOC='https://fiscaldata.treasury.gov/datasets/daily-treasury-statement/';
const dtsLink=d=>DTS.split('?')[0]+'?filter=record_date:eq:'+d+'&sort=src_line_nbr';
const SOURCES=Object.freeze({
 h8:{url:H8,label:'Federal Reserve H.8',maxAgeDays:17,fetchDays:9,kind:'weekly'},
 dts:{url:DTS,label:'U.S. Treasury DTS',maxAgeDays:7,fetchDays:5,kind:'daily'}
});
const SERIES=Object.freeze({
 bank_all:{source:'h8',label:'All commercial banks',overlap:'bank_deposits',kind:'balance_change'},
 bank_large:{source:'h8',label:'Large domestic banks (subset)',overlap:'bank_deposits',kind:'balance_change'},
 bank_small:{source:'h8',label:'Small domestic banks (subset)',overlap:'bank_deposits',kind:'balance_change'},
 tga:{source:'dts',label:'Treasury General Account',overlap:'treasury_cash',kind:'reported_net_flow'}
});
const sha=x=>createHash('sha256').update(x).digest('hex');
const insist=(v,m)=>{if(!v)throw Error(m);};
function date(s){
 insist(typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s),'DATE_FORMAT');
 const n=Date.parse(s+'T00:00:00Z');insist(Number.isFinite(n)&&new Date(n).toISOString().slice(0,10)===s,'DATE_INVALID');return n;
}
function stamp(s){insist(typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s),'STAMP_FORMAT');const n=Date.parse(s);insist(Number.isFinite(n)&&new Date(n).toISOString()===s,'STAMP_INVALID');return n;}
function num(s,scale){
 insist(typeof s==='string'&&/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s.trim()),'VALUE_INVALID');
 const n=Number(s.replace(/,/g,''))*scale;insist(Number.isSafeInteger(Math.round(n))&&n>=0&&Math.abs(n-Math.round(n))<.01,'VALUE_RANGE');return Math.round(n);
}
function text(s){return s.replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi,' ').replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();}
function iso(n){return new Date(n).toISOString().slice(0,10);}
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function weekDates(tokens,release){
 let bound=date(release);const out=[];
 for(const token of [...tokens].reverse()){
  const m=/^([A-Z][a-z]{2})\s+(\d{1,2})$/.exec(token);insist(m&&MONTHS.includes(m[1]),'WEEK_HEADER');
  let yr=new Date(bound).getUTCFullYear(),mo=MONTHS.indexOf(m[1]);
  let d=Date.UTC(yr,mo,+m[2]);if(d>=bound)d=Date.UTC(--yr,mo,+m[2]);
  insist(new Date(d).getUTCMonth()===mo&&new Date(d).getUTCDate()===+m[2]&&new Date(d).getUTCDay()===3,'WEEK_DATE');
  if(out.length)insist(bound-d===7*DAY,'WEEK_GAP');
  out.unshift(iso(d));bound=d;
 }
 insist(date(release)-date(out.at(-1))<=17*DAY,'WEEK_RELEASE_GAP');return out;
}
function rows(t){return [...t.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(r=>[...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c=>text(c[1])));}
function obs(series,start,end,value,level,prior,url,release,native){
 const cfg=SERIES[series];insist(cfg&&Number.isSafeInteger(value)&&Number.isSafeInteger(level)&&Number.isSafeInteger(prior),'OBS_VALUE');
 insist(date(start)<=date(end),'OBS_INTERVAL');
 return {series,source:cfg.source,sector:cfg.overlap,label:cfg.label,source_native_id:native,source_url:url,observation_start:start,observation_end:end,source_release_date:release,source_published_at:null,currency:'USD',units:'USD',value_type:cfg.kind,value_usd:value,level_usd:level,prior_level_usd:prior,direction:value>0?'increase':value<0?'decrease':'unchanged',destination:'unknown',quality:'official_report_not_transfer',overlap_group:cfg.overlap};
}
function parseH8(raw,received){
 const rt=stamp(received),releaseText=/Release Date:\s*([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(text(raw));
 insist(releaseText,'H8_RELEASE_MISSING');const rd=Date.parse(releaseText[1]+' UTC');insist(Number.isFinite(rd)&&rd<=rt,'H8_RELEASE_FUTURE');
 const release=iso(rd),url='https://www.federalreserve.gov/releases/h8/'+release.replace(/-/g,'')+'/default.htm';
 const target={2:['bank_all','Assets and Liabilities of Commercial Banks'],6:['bank_large','Assets and Liabilities of Large Domestically Chartered Commercial Banks'],8:['bank_small','Assets and Liabilities of Small Domestically Chartered Commercial Banks']};
 const result=[],seen=new Set();let prevEnd=0;
 for(const m of raw.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)){
  const body=m[0],prefix=text(raw.slice(prevEnd,m.index)),whole=text(body);prevEnd=m.index+body.length;
  const header=prefix+' '+whole.slice(0,800);
  const hits=[...header.matchAll(/Table\s+(\d+)\.\s+Assets and Liabilities of /gi)];
  if(!hits.length)continue;
  const number=+hits.at(-1)[1];if(!target[number])continue;
  const [series,label]=target[number];
  insist(!seen.has(number)&&header.includes(label)&&/Seasonally adjusted,\s*billions of dollars/i.test(header)&&!/Not seasonally adjusted,\s*billions of dollars/i.test(header),'H8_TABLE_CONTRACT');
  const rr=rows(body),weekly=rr.filter(r=>r.slice(-4).length===4&&r.slice(-4).every(c=>/^[A-Z][a-z]{2}\s+\d{1,2}$/.test(c)));
  insist(weekly.length===1&&/Week ending/i.test(whole),'H8_WEEK_HEADER');
  const dates=weekDates(weekly[0].slice(-4),release);
  const dep=rr.filter(r=>r[0]==='34'&&r[1]==='Deposits');insist(dep.length===1&&dep[0].length===14,'H8_DEPOSIT_ROW');
  const vs=dep[0].slice(-4).map(v=>num(v,1e9));
  for(let i=1;i<4;i++)result.push(obs(series,dates[i-1],dates[i],vs[i]-vs[i-1],vs[i],vs[i-1],url,release,'H8:table'+number+':line34:'+dates[i]));
  seen.add(number);
 }
 insist(seen.size===3,'H8_REQUIRED_TABLES');
 // All three groups must have identical observation intervals.
 const keys=s=>result.filter(x=>x.series===s).map(x=>x.observation_end).join(',');
 insist(keys('bank_all')===keys('bank_large')&&keys('bank_all')===keys('bank_small'),'H8_INTERVAL_MISMATCH');
 return result;
}
const ACC=['Treasury General Account (TGA) Opening Balance','Total TGA Deposits (Table II)','Total TGA Withdrawals (Table II) (-)','Treasury General Account (TGA) Closing Balance'];
function parseDts(raw,received){
 const rt=stamp(received),j=JSON.parse(raw);insist(Array.isArray(j.data)&&j.data.length>0&&j.data.length<=120&&j.meta?.count===j.data.length,'DTS_SCHEMA');
 insist(j.meta?.dataTypes?.open_today_bal==='CURRENCY0'&&j.meta?.dataTypes?.record_date==='DATE'&&j.meta?.dataFormats?.open_today_bal==='$1,000,000'&&j.meta?.dataFormats?.record_date==='YYYY-MM-DD','DTS_UNITS_SCHEMA');
 const days=new Map();
 for(const r of j.data){
  insist(date(r.record_date)<=rt&&r.record_date>='2022-04-18','DTS_DATE');
  const i=ACC.indexOf(r.account_type);insist(i>=0&&r.table_nbr==='I'&&r.close_today_bal==='null'&&r.src_line_nbr===String(i+1),'DTS_ROW_CONTRACT');
  if(!days.has(r.record_date))days.set(r.record_date,new Map());
  const d=days.get(r.record_date);insist(!d.has(i),'DTS_DUPLICATE');d.set(i,num(r.open_today_bal,1e6));
 }
 const result=[];
 for(const [d,m] of [...days].sort(([a],[b])=>a.localeCompare(b))){
  insist(m.size===4,'DTS_INCOMPLETE_DAY');const [opening,deposits,withdrawals,closing]=[0,1,2,3].map(i=>m.get(i));
  const net=deposits-withdrawals;insist(Math.abs(closing-opening-net)<=2e6,'DTS_BALANCE_RECONCILIATION');
  result.push({...obs('tga',d,d,net,closing,opening,dtsLink(d),null,'DTS:tableI:'+d),gross_deposits_usd:deposits,gross_withdrawals_usd:withdrawals,reconciliation_difference_usd:closing-opening-net});
 }
 return result;
}
function parse(source,raw,received){insist(Object.hasOwn(SOURCES,source)&&typeof raw==='string'&&raw.length<=4000000,'SOURCE_CONTRACT');return source==='h8'?parseH8(raw,received):parseDts(raw,received);}
function latest(captures,asOf){
 const cutoff=stamp(asOf),out={};
 for(const c of captures){const t=stamp(c.ingested_at);if(t>cutoff)continue;
  insist(Object.hasOwn(SOURCES,c.source),'UNKNOWN_SOURCE');
  if(!out[c.source]||t>stamp(out[c.source].ingested_at))out[c.source]=c;
  else if(t===stamp(out[c.source].ingested_at)&&(c.evidence_sha256!==out[c.source].evidence_sha256||c.status!==out[c.source].status))throw Error('CONFLICTING_CAPTURE_TIME');
 }
 return out;
}
function project(captures,asOf){
 const now=stamp(asOf),by=latest(captures,asOf),sources=[],observations=[];
 for(const [id,cfg] of Object.entries(SOURCES)){
  const c=by[id];let status='missing';
  if(c){status=c.status==='ok'?'ok':'unavailable';
   if(status==='ok'&&(!c.observations.length||now-stamp(c.ingested_at)>cfg.fetchDays*DAY||now-Math.max(...c.observations.map(o=>date(o.observation_end)))>cfg.maxAgeDays*DAY))status='stale';
  }
  sources.push({id,label:cfg.label,cadence:cfg.kind,status,ingested_at:c?.ingested_at??null,evidence_sha256:c?.evidence_sha256??null,source_url:id==='h8'?H8:DOC});
  if(status==='ok')for(const o of c.observations)observations.push({...o,ingested_at:c.ingested_at,evidence_sha256:c.evidence_sha256,revision_id:sha(JSON.stringify(o)),available_at:c.ingested_at});
 }
 return {schema_version:1,source:'GENESIS_CAPITAL_INTELLIGENCE',mode:'RESEARCH_ONLY',as_of:asOf,status:sources.every(s=>s.status==='ok')?'ok':sources.some(s=>s.status==='ok')?'partial':'unavailable',sources,observations,attribution:'unknown',execution_authority:'NONE'};
}
function shadow(captures,asOf){
 const p=project(captures,asOf),features={};
 for(const [id,cfg] of Object.entries(SERIES)){
  const xs=p.observations.filter(o=>o.series===id).sort((a,b)=>b.observation_end.localeCompare(a.observation_end));
  const o=xs[0];features[id]=o?{delta_usd:o.value_usd,level_usd:o.level_usd,relative_change:o.prior_level_usd>0?o.value_usd/o.prior_level_usd:null,available_at:o.available_at,period_end:o.observation_end,evidence_sha256:o.evidence_sha256,value_type:cfg.kind}:null;
 }
 return {schema_version:1,mode:'SHADOW_RESEARCH_ONLY',as_of:asOf,features,execution_authority:'NONE',rotation_claim:'NONE',source_status:p.sources.map(({id,status})=>({id,status}))};
}
module.exports={DAY,H8,DTS,DOC,SOURCES,SERIES,ACC,sha,stamp,date,parse,parseH8,parseDts,project,shadow};