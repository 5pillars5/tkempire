'use strict';
// Explicit preview acquisition; production stays locked by default.
// Future approved publication must be a replay-verified archive bundle, not unchecked JSON.
const C=require('../lib/capital-intelligence-core'),P=require('../lib/capital-publication');
const fs=require('node:fs'),path=require('node:path');
function createHandler({env=process.env,fetcher=fetch,clock=()=>new Date().toISOString(),readBundle=()=>JSON.parse(fs.readFileSync(path.join(process.cwd(),'data/capital-intelligence-v1/publication.json'),'utf8'))}={}){
 let memo=null,pending=null;
 return async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='GET'){res.setHeader('Allow','GET');return res.status(405).json({status:'method_not_allowed'});}
  const closed=(reason)=>res.status(200).json({...C.project([],clock()),publication_mode:reason});
  try{
   if(env.VERCEL_ENV==='preview'){
    if(!memo||C.stamp(clock())-C.stamp(memo.created_at)>=120000){
     if(!pending)pending=P.captureSources(fetcher,clock).then(cs=>P.seal(cs,clock())).then(b=>{memo=b;return b;}).finally(()=>{pending=null;});
     await pending;
    }
    return res.status(200).json({...P.verify(memo,clock()),publication_mode:'preview_live_not_archived'});
   }
   if(env.CAPITAL_PUBLICATION_ENABLED!=='true')return closed('publication_locked');
   return res.status(200).json({...P.verify(readBundle(),clock()),publication_mode:'archive_replay'});
  }catch{return closed('publication_unavailable');}
 };
}
module.exports=createHandler();module.exports.createHandler=createHandler;
