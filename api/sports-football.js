'use strict';
// Community-maintained public-domain football.json fixture/result data. Fixed league and season paths.
const ORIGIN='https://raw.githubusercontent.com/openfootball/football.json/master/';
const MAX=524288, LEAGUES={epl:{file:'en.1.json',name:'English Premier League'},bundesliga:{file:'de.1.json',name:'Bundesliga'},laliga:{file:'es.1.json',name:'La Liga'},seriea:{file:'it.1.json',name:'Serie A'},ligue1:{file:'fr.1.json',name:'Ligue 1'}};
const name=x=>typeof x==='string'&&x.trim().length>0&&x.length<=120?x.trim():null;
function isoDate(x){if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x))return null;const d=new Date(x+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===x?x:null;}
function scorePair(x){return Array.isArray(x)&&x.length===2&&x.every(n=>Number.isInteger(n)&&n>=0&&n<=99)?x.slice():null;}
function season(now,prev=false){const year=now.getUTCFullYear()-(now.getUTCMonth()<6?1:0)-(prev?1:0);return year+'-'+String(year+1).slice(-2);}
function normalize(raw,today){
  if(!raw||!name(raw.name)||!Array.isArray(raw.matches)||raw.matches.length>1000)throw Error('schema');
  const rows=[],seen=new Set();
  for(const m of raw.matches){
    if(!m)continue;const date=isoDate(m.date),home=name(m.team1),away=name(m.team2);
    if(!date||!home||!away||home===away)continue;
    const id=[date,home,away].join('|');if(seen.has(id))continue;seen.add(id);
    // A recorded full-time pair may be represented as score.ft or a bare score pair.
    const ft=date<=today?scorePair(m.score?.ft??m.score):null;
    const status=ft?'reported_result':date<today?'past_result_missing':date===today?'today_result_missing':'scheduled';
    rows.push({date,home,away,score:ft,status,round:name(m.round)});
  }
  rows.sort((a,b)=>a.date.localeCompare(b.date)||a.home.localeCompare(b.home)||a.away.localeCompare(b.away));
  if(!rows.length)throw Error('empty');
  const results=rows.filter(r=>r.status==='reported_result'),upcoming=rows.filter(r=>r.status==='scheduled'||r.status==='today_result_missing');
  return {competition:raw.name,fixture_count:rows.length,result_count:results.length,past_result_missing:rows.filter(r=>r.status==='past_result_missing').length,latest_result_date:results.length?results[results.length-1].date:null,rows};
}
async function read(path){
  const r=await fetch(ORIGIN+path,{method:'GET',headers:{Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7000)});
  if(!r.ok||!r.body||Number(r.headers.get('content-length'))>MAX)throw Error('fetch');
  const reader=r.body.getReader(),chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX)throw Error('size');chunks.push(Buffer.from(value));}}catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function send(res,code,body){res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control',code===200?'public, max-age=0, s-maxage=900':'no-store');return res.status(code).json(body);}
module.exports=async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  const q=req.query||{},league=q.league??'epl',year=q.season??'current';
  if(Object.keys(q).some(k=>!['league','season'].includes(k))||typeof league!=='string'||!Object.hasOwn(LEAGUES,league)||!['current','previous'].includes(year))return send(res,400,{status:'invalid_query'});
  try{
    const now=new Date(),s=season(now,year==='previous'),path=s+'/'+LEAGUES[league].file,raw=await read(path),data=normalize(raw,now.toISOString().slice(0,10));
    return send(res,200,{schema_version:1,status:'ok',source:'OpenFootball (public-domain community dataset)',source_url:'https://github.com/openfootball/football.json/blob/master/'+path,league,season:s,snapshot_fetched_at:new Date().toISOString(),not_live:true,...data});
  }catch{return send(res,503,{schema_version:1,status:'source_unavailable',rows:[]});}
};
module.exports._test={normalize,season,scorePair,isoDate};
