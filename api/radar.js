'use strict';
// Public, read-only Empire Radar feed (Polymarket public data), computed on request and cached ~2 minutes.
const {send}=require('../lib/eai-market-core.js');
const radar=require('../lib/radar-core.js');
let memo=null,inflight=null;
async function current(now){
  if(memo&&now-memo.at<110000)return memo.body;
  if(!inflight)inflight=radar.scan(module.exports._get||radar.getter(),now).finally(()=>{inflight=null;});
  const body=await inflight;if(body)memo={at:now,body};
  return body||(memo&&now-memo.at<15*60000?{...memo.body,stale:true}:null);
}
module.exports=async function radarApi(req,res){
  if(req.method!=='GET'){res.setHeader('Allow','GET');return send(res,405,{status:'method_not_allowed'});}
  try{
    const b=await current(Date.now());
    if(!b)return send(res,502,{status:'unavailable',source:'TK_EMPIRE_RADAR'});
    res.setHeader('Cache-Control','public, s-maxage=120, stale-while-revalidate=300');res.setHeader('X-Content-Type-Options','nosniff');
    return res.status(200).json({schema_version:1,...b});
  }catch{return send(res,502,{status:'unavailable',source:'TK_EMPIRE_RADAR'});}
};
module.exports._get=undefined;
module.exports._reset=()=>{memo=null;inflight=null;};
