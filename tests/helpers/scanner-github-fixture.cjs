'use strict';
const crypto=require('node:crypto');
const {blob}=require('../../ops/eai-setup-alerts-v1/repository-store.js');
const sha=s=>crypto.createHash('sha1').update(s).digest('hex');
function fixture(files=new Map()){
 const commits=new Map(),calls=[],puts=[];let seq=0,branchRead=null,commitRead=null,onPut=null,afterPut=null;
 const response=(status,value)=>({ok:status>=200&&status<300,status,json:async()=>value});
 const read=(p,b)=>b?{path:p,encoding:'base64',content:b.toString('base64'),sha:blob(b)}:null;
 const api=async(url,opts={})=>{
  const u=new URL(url),p=u.pathname.split('/contents/')[1]?.split('/').map(decodeURIComponent).join('/'),method=opts.method||'GET',ref=u.searchParams.get('ref');
  if(!p)throw Error('UNEXPECTED_FIXTURE_ENDPOINT');
  calls.push({method,path:p,ref});
  if(method==='GET'){
   const source=ref==='main'?files:commits.get(ref);
   let value=read(p,source?.get(p));
   if(ref==='main'&&branchRead)value=await branchRead({p,value,puts,files,read});
   if(ref!=='main'&&commitRead)value=await commitRead({p,ref,value,puts,read});
   return response(value?200:404,value);
  }
  if(method!=='PUT')throw Error('UNEXPECTED_FIXTURE_METHOD');
  const b=JSON.parse(opts.body);puts.push({p,b});
  if(onPut){const out=await onPut({p,b,files,puts,response});if(out)return out}
  const old=files.get(p);
  if((old?blob(old):undefined)!==b.sha)return response(409,{message:'conflict'});
  const bytes=Buffer.from(b.content,'base64');files.set(p,bytes);
  const commit=sha('commit '+(++seq));commits.set(commit,new Map(files));
  const ack={commit:{sha:commit},content:{path:p,sha:blob(bytes)}};
  if(afterPut)return afterPut({p,b,ack,files,commits,response});
  return response(200,ack);
 };
 return {files,commits,calls,puts,api,onBranchRead:f=>branchRead=f,onCommitRead:f=>commitRead=f,onPut:f=>onPut=f,afterPut:f=>afterPut=f};
}
module.exports={fixture};
