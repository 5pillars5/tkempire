'use strict';
// Fixed public sports discovery, read only. No credentials or order endpoints.
const URL='https://gamma-api.polymarket.com/events?tag_slug=sports&active=true&closed=false&limit=8';
const LIMIT=8, MAX_BYTES=6000000, SLUG=/^[a-z0-9]+(?:-[a-z0-9]+)*$/, ID=/^0x[0-9a-f]{64}$/i;
const txt=(x,n=240)=>typeof x==='string'?x.trim().slice(0,n):'';
function num(x,max=1e14){if(typeof x==='string'&&!/^\d+(?:\.\d+)?$/.test(x))return null;if(typeof x!=='string'&&typeof x!=='number')return null;const n=Number(x);return Number.isFinite(n)&&n>=0&&n<=max?n:null;}
function date(x){return typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toISOString():null;}
function array(x){try{const a=typeof x==='string'?JSON.parse(x):x;return Array.isArray(a)&&a.length<=20?a:null;}catch{return null;}}
function normalizeMarket(m){
  if(!m||m.active!==true||m.closed!==false||m.archived===true||!ID.test(m.conditionId||''))return null;
  const question=txt(m.question), outcomes=array(m.outcomes), prices=array(m.outcomePrices);
  if(!question||!outcomes||outcomes.length<2||!outcomes.every(v=>typeof v==='string'&&v.trim().length>0&&v.length<=120))return null;
  const valid=prices&&prices.length===outcomes.length&&prices.every(v=>num(v,1)!==null);
  return {condition_id:m.conditionId.toLowerCase(),question,outcomes:outcomes.map((name,i)=>({name,price:valid?num(prices[i],1):null})),volume_24h:num(m.volume24hr),record_updated_at:date(m.updatedAt)};
}
function normalizeEvents(raw){
  if(!Array.isArray(raw)||raw.length>LIMIT)throw Error('upstream_schema');
  const seen=new Set();
  return raw.flatMap(e=>{
    if(!e||e.active!==true||e.closed!==false||e.archived===true||typeof e.slug!=='string'||e.slug.length>200||!SLUG.test(e.slug)||seen.has(e.slug)||!txt(e.title)||!Array.isArray(e.tags)||!e.tags.some(t=>t&&t.slug==='sports'))return [];
    seen.add(e.slug);
    const markets=[],ids=new Set();
    for(const m of Array.isArray(e.markets)?e.markets.slice(0,60):[]){
      const n=normalizeMarket(m);if(n&&!ids.has(n.condition_id)){ids.add(n.condition_id);markets.push(n);}
    }
    markets.sort((a,b)=>(b.volume_24h??-1)-(a.volume_24h??-1));
    return [{slug:e.slug,title:txt(e.title),league:txt(e.seriesSlug,100)||null,
      source_status:txt(e.gameStatus,80)||null,reported_score:txt(e.score,80)||null,
      reported_period:txt(e.period,50)||null,reported_elapsed:txt(e.elapsed,50)||null,
      live:e.live===true,ended:e.ended===true,start_at:date(e.startTime),record_updated_at:date(e.updatedAt),
      volume_24h:num(e.volume24hr),market_count:markets.length,markets:markets.slice(0,4)}];
  });
}
async function read(){
  const r=await fetch(URL,{method:'GET',headers:{Accept:'application/json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
  if(!r.ok)throw Error('upstream_http_'+r.status);if(Number(r.headers.get('content-length'))>MAX_BYTES||!r.body)throw Error('upstream_size');
  const reader=r.body.getReader(),chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES)throw Error('upstream_size');chunks.push(Buffer.from(value));}}catch(e){await reader.cancel().catch(()=>{});throw e;}finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function send(res,status,body){res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control',status===200?'public, max-age=0, s-maxage=30':'no-store');return res.status(status).json(body);}
module.exports=async function handler(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  if(Object.keys(req.query||{}).length)return send(res,400,{status:'unexpected_query'});
  try{
    const raw=await read(),events=normalizeEvents(raw);
    return send(res,200,{schema_version:1,status:'ok',source:'Polymarket Gamma public sports events',snapshot_fetched_at:new Date().toISOString(),sampled:true,limit:LIMIT,received:raw.length,excluded:raw.length-events.length,events,execution_enabled:false});
  }catch(e){const msg=String(e?.message||'');const reason=/^upstream_(?:http_[1-5][0-9]{2}|size|schema)$/.test(msg)?msg:e?.name==='TimeoutError'||e?.name==='AbortError'?'upstream_timeout':'upstream_fetch_or_parse';return send(res,503,{schema_version:1,status:'upstream_unavailable',reason,events:[],execution_enabled:false});}
};
module.exports._test={normalizeEvents,normalizeMarket,num};
