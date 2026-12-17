'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const C=require('../../lib/capital-intelligence-core');
const P=require('../../lib/capital-publication');
function put(dir,obj){
 const bytes=JSON.stringify(obj),hash=C.sha(bytes),file=path.join(dir,hash+'.json');
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const tmp=fs.mkdtempSync(path.join(dir,'.stage-'));
 try{const p=path.join(tmp,'record');const fd=fs.openSync(p,'wx',0o600);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}try{fs.linkSync(p,file);}catch(e){if(e.code!=='EEXIST')throw e;if(fs.readFileSync(file,'utf8')!==bytes)throw Error('ARCHIVE_COLLISION');}const dfd=fs.openSync(dir,'r');try{fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);}}finally{fs.rmSync(tmp,{recursive:true,force:true});}return hash;
}
function read(dir){
 if(!fs.existsSync(dir))return [];
 return fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)).map(n=>{
 const raw=fs.readFileSync(path.join(dir,n),'utf8');if(C.sha(raw)+'.json'!==n)throw Error('ARCHIVE_TAMPER');
 return P.verifyCapture(JSON.parse(raw)); });
}
async function collect(dir,fetcher=fetch,clock=()=>new Date().toISOString()){
 for(const c of await P.captureSources(fetcher,clock))put(dir,c);
 return C.project(read(dir),clock());
}
function atomic(file,body){const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(body,null,2)+'\n',{flag:'wx'});fs.renameSync(tmp,file);}
async function main(){
 const [cmd,root,out]=process.argv.slice(2);if(!['collect','project','shadow','publish'].includes(cmd)||!root||!out)throw Error('usage: collector.js collect|project|shadow|publish ARCHIVE OUTPUT');
 const dir=path.resolve(root);if(dir===path.resolve('.')||dir.startsWith(path.resolve('.')+path.sep))throw Error('ARCHIVE_MUST_BE_OUTSIDE_REPO');
 const asOf=new Date().toISOString();const p=cmd==='collect'?await collect(dir):cmd==='shadow'?C.shadow(read(dir),asOf):cmd==='publish'?P.seal(read(dir),asOf):C.project(read(dir),asOf);atomic(path.resolve(out),p);console.log(JSON.stringify({mode:p.mode,status:p.status,execution_authority:p.execution_authority}));
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={put,read,collect};
