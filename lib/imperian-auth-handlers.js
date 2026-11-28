'use strict';
const a=require('./imperian-auth.js'),crypto=require('node:crypto');
const {databaseStore}=require('./imperian-auth-store.js');
const SESSION=/^[0-9a-f]{64}$/;
function createHandlers({storeFactory=databaseStore}={}){
 function context(req){
  const host=a.headers(req),secret=a.key();
  return process.env.IMPERIAN_DURABLE_AUTH_ENABLED==='1'&&host&&secret?{host,secret}:null;
 }
 const unavailable=res=>a.send(res,503,{status:'wallet_auth_unavailable'});
 async function challenge(req,res){
  if(req.method!=='POST'){res.setHeader('Allow','POST');return a.send(res,405,{status:'method_not_allowed'});}
  const c=context(req);if(!c)return unavailable(res);
  if(!a.originOk(req,c.host))return a.send(res,403,{status:'origin_rejected'});
  const d=a.challengeData(c.host);
  try{await storeFactory().issue(d);}catch{return unavailable(res);}
  // Persist before returning a signable challenge or setting its cookie.
  a.putCookie(res,'imperian_challenge',a.sign({...d,exp:Date.parse(d.expirationTime)},c.secret),300);
  return a.send(res,200,{status:'challenge',challenge:d});
 }
 async function session(req,res){
  if(!['GET','POST','DELETE'].includes(req.method)){
   res.setHeader('Allow','GET, POST, DELETE');return a.send(res,405,{status:'method_not_allowed'});
  }
  const c=context(req);if(!c)return unavailable(res);
  const cookies=a.cookies(req),id=cookies.imperian_session;
  if(req.method!=='GET'&&!a.originOk(req,c.host))return a.send(res,403,{status:'origin_rejected'});
  if(req.method==='GET'){
   // Reject all old stateless session cookies, with no legacy fallback.
   if(!SESSION.test(id||''))return a.send(res,200,{status:'not_authenticated'});
   try{
    const address=await storeFactory().lookup(id,c.host);
    return a.send(res,200,address?{status:'wallet_authenticated',address,entitlement:'NOT_ENABLED'}:
     {status:'not_authenticated'});
   }catch{return unavailable(res);}
  }
  if(req.method==='DELETE'){
   try{if(SESSION.test(id||''))await storeFactory().revoke(id,c.host);}
   catch{return unavailable(res);}
   // Clear cookies only after committed revocation (or an already-invalid cookie).
   res.setHeader('Set-Cookie',[
    'imperian_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
    'imperian_challenge=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'
   ]);
   return a.send(res,200,{status:'signed_out'});
  }
  const d=a.read(cookies.imperian_challenge,c.secret);
  if(!d||d.domain!==c.host||typeof d.nonce!=='string'||!/^[0-9a-f]{32}$/.test(d.nonce)||
    d.chainId!==137||!Number.isFinite(Date.parse(d.expirationTime))||Date.parse(d.expirationTime)<=Date.now())
   return a.send(res,403,{status:'challenge_expired'});
  const b=req.body;
  if(!b||typeof b!=='object'||Array.isArray(b)||!a.verifyMessageFields(b.message,d,b.address)||
    typeof b.signature!=='string'||!/^0x[0-9a-f]{130}$/i.test(b.signature))
   return a.send(res,400,{status:'invalid_signature_payload'});
  let recovered;
  try{recovered=require('ethers').verifyMessage(b.message,b.signature);}
  catch{return a.send(res,403,{status:'invalid_signature'});}
  if(recovered.toLowerCase()!==b.address.toLowerCase())return a.send(res,403,{status:'wallet_mismatch'});
  const freshId=crypto.randomBytes(32).toString('hex');
  try{
   if(!await storeFactory().exchange(d,b.address.toLowerCase(),freshId))
    return a.send(res,403,{status:'challenge_used_or_expired'});
  }catch{return unavailable(res);}
  res.setHeader('Set-Cookie',[
   'imperian_challenge=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
   'imperian_session='+freshId+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400'
  ]);
  return a.send(res,200,{status:'wallet_authenticated',address:b.address.toLowerCase(),entitlement:'NOT_ENABLED'});
 }
 return {challenge,session};
}
module.exports={createHandlers};
