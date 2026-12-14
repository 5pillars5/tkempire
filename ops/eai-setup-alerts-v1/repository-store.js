'use strict';
// Shared protected-main publication helper. No order, strategy, risk or dispatch logic.
// Acknowledged writes are never repeated. Verification is exact-commit AND branch-bound.
const crypto=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const BASE='https://api.github.com/repos/5pillars5/tkempire/contents/',BRANCH='main',MAX_BYTES=400000;
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const blob=b=>crypto.createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const validSha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const pathUri=p=>p.split('/').map(encodeURIComponent).join('/');
const same=(a,b)=>a.sha===b.sha&&(a.bytes===null?b.bytes===null:Buffer.isBuffer(b.bytes)&&a.bytes.equals(b.bytes));
const cleanPath=p=>typeof p==='string'&&p.startsWith('data/')&&!p.split('/').some(s=>!s||s==='.'||s==='..');
function preserveArchive(path,before,after){
 if(!before)return;
 const eai=/^data\/eai-setups-v1\/history\/\d{4}-\d{2}-\d{2}\.json$/.test(path);
 const radar=/^data\/radar-v1\/history\/\d{4}-\d{2}-\d{2}\.json$/.test(path);
 const snap=/^data\/radar-v1\/snapshots\/\d{4}-\d{2}-\d{2}\.json$/.test(path);
 if(!eai&&!radar&&!snap)return;
 const fail=()=>{throw Error('ARCHIVE_PRESERVATION_DENIED')};
 let a,b;try{a=JSON.parse(before.toString('utf8'));b=JSON.parse(after.toString('utf8'))}catch{fail()}
 if(!a||!b||a.schema_version!==b.schema_version||a.source!==b.source||a.day!==b.day)fail();
 const field=eai?'events':radar?'alerts':'snapshots',id=eai?'id':radar?'tx':'at';
 if(!Array.isArray(a[field])||!Array.isArray(b[field]))fail();
 const map=new Map();
 for(const item of b[field]){if(!item||typeof item[id]!=='string'||!item[id]||map.has(item[id]))fail();map.set(item[id],item)}
 const seen=new Set();
 for(const old of a[field]){
  if(!old||typeof old[id]!=='string'||seen.has(old[id])||!map.has(old[id]))fail();seen.add(old[id]);
  const next=map.get(old[id]);
  if(radar){
   const {after24h:oldOutcome,...oldFields}=old,{after24h:nextOutcome,...nextFields}=next;
   if(!isDeepStrictEqual(oldFields,nextFields))fail();
   if(oldOutcome!=null&&!isDeepStrictEqual(oldOutcome,nextOutcome))fail();
  }else if(!isDeepStrictEqual(old,next))fail();
 }
 if(radar&&(!Array.isArray(a.sent)||!Array.isArray(b.sent)||a.sent.some(x=>!b.sent.includes(x))))fail();
}
function createRepositoryStore({fetchImpl=(...args)=>fetch(...args),wait=sleep}={}){
 async function github(method,path,body,token,ref=BRANCH){
  if(!cleanPath(path))throw Error('INVALID_REPOSITORY_PATH');
  let r;try{r=await fetchImpl(BASE+pathUri(path)+(method==='GET'?'?ref='+encodeURIComponent(ref):''),{method,redirect:'error',
   headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json','Cache-Control':'no-cache'},
   body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
  }catch{throw Error('GITHUB_'+method+'_TRANSPORT')}
  if(method==='GET'&&r.status===404)return null;
  if(!r.ok)throw Error('GITHUB_'+method+'_'+r.status);
  try{return await r.json()}catch{throw Error('GITHUB_'+method+'_INVALID_JSON')}
 }
 async function readGithub(path,token,ref=BRANCH){
  const r=await github('GET',path,null,token,ref);
  if(!r)return {sha:null,bytes:null};
  if(r.encoding!=='base64'||typeof r.content!=='string'||!validSha(r.sha)||(r.path!==undefined&&r.path!==path))throw Error('UNEXPECTED_GITHUB_SCHEMA');
  const encoded=r.content.replace(/\s/g,''),bytes=Buffer.from(encoded,'base64');
  if(bytes.toString('base64')!==encoded||blob(bytes)!==r.sha)throw Error('REPO_BLOB_INTEGRITY_FAIL');
  if(bytes.length>MAX_BYTES)throw Error('REPO_OBJECT_OVERSIZE');
  return {sha:r.sha,bytes};
 }
 async function readJson(path,token){const d=await readGithub(path,token);return d.bytes?JSON.parse(d.bytes.toString('utf8')):null}
 // Only reads are retried after the single write. Unexpected bytes are a
 // conflict, not a reason to rewrite. A stale preimage is the only retryable
 // branch-content mismatch (including absence when creating a new file).
 async function verify(path,token,ref,expected,preimage){
  const delays=[0,200,500,1000,2000,4000];let last='WRITE_READBACK_NOT_VISIBLE';
  for(const ms of delays){
   if(ms)await wait(ms);
   let found;try{found=await readGithub(path,token,ref)}catch(e){
    if(/^GITHUB_GET_(TRANSPORT|429|5\d\d)$/.test(String(e.message))){last='WRITE_READBACK_UNAVAILABLE';continue}throw e;
   }
   if(same(found,expected))return found;
   if(ref!==BRANCH){if(found.bytes!==null)throw Error('WRITE_COMMIT_CONTENT_MISMATCH');}
   else if(!same(found,preimage))throw Error('WRITE_READBACK_CONFLICT');
   last='WRITE_READBACK_NOT_VISIBLE';
  }
  throw Error(last);
 }
 async function storeBytes(path,bytes,token,message,expectedBase){
  if(!Buffer.isBuffer(bytes)||bytes.length>MAX_BYTES)throw Error('WRITE_SIZE_CAP');
  const expected={sha:blob(bytes),bytes},cur=await readGithub(path,token);
  if(same(cur,expected))return {sha256:hash(bytes),blob:expected.sha,unchanged:true};
  if(expectedBase!==undefined&&!same(cur,expectedBase))throw Error('WRITE_BASE_CHANGED_RECOMPUTE_REQUIRED');
  preserveArchive(path,cur.bytes,bytes);
  const body={message,content:bytes.toString('base64'),branch:BRANCH};if(cur.sha)body.sha=cur.sha;
  let ack;
  try{ack=await github('PUT',path,body,token)}
  catch(e){if(/^GITHUB_PUT_(409|422)$/.test(String(e.message)))throw Error('WRITE_CONFLICT_RECOMPUTE_REQUIRED');throw Error('WRITE_RESULT_UNKNOWN_NO_RETRY')}
  if(!validSha(ack?.commit?.sha)||ack?.content?.path!==path||ack?.content?.sha!==expected.sha)throw Error('WRITE_ACK_BINDING_INVALID');
  await verify(path,token,ack.commit.sha,expected,cur);
  await verify(path,token,BRANCH,expected,cur);
  return {sha256:hash(bytes),blob:expected.sha,commit:ack.commit.sha,unchanged:false};
 }
 async function storeJson(path,obj,token,message,expectedBase){return storeBytes(path,Buffer.from(JSON.stringify(obj,null,2)+'\n'),token,message,expectedBase)}
 // Each recorder run owns its observations. The snapshot contains original
 // bytes, so mutating a parsed object cannot change the precondition.
 function session(token){
  const observed=new Map();
  return {
   async read(path){const d=await readGithub(path,token);observed.set(path,d);return d.bytes?JSON.parse(d.bytes.toString('utf8')):null},
   async store(path,obj,message){
    if(!observed.has(path))throw Error('WRITE_BASE_NOT_OBSERVED');
    const bytes=Buffer.from(JSON.stringify(obj,null,2)+'\n');
    const r=await storeBytes(path,bytes,token,message,observed.get(path));
    observed.set(path,{sha:r.blob,bytes});return r;
   }
  };
 }
 return {readGithub,readJson,storeJson,storeBytes,session};
}
module.exports={createRepositoryStore,blob,hash,preserveArchive};
