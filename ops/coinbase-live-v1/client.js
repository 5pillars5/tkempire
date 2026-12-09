'use strict';
/* Minimal Coinbase Advanced Trade REST client (spot). Signs a short-lived CDP JWT per request,
 * exactly like Coinbase's official SDK: ES256 for EC PEM keys, EdDSA for Ed25519 keys.
 * Never logs or returns key material. */
const crypto=require('node:crypto');
const HOST='api.coinbase.com',PREFIX='/api/v3/brokerage';
const b64u=b=>Buffer.from(b).toString('base64').replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_');
function loadKey(secret){
  const s=String(secret||'').replace(/\\n/g,'\n').trim();
  if(!s)throw Error('COINBASE_KEY_MISSING');
  if(s.startsWith('-----BEGIN')){
    const key=crypto.createPrivateKey(s);
    if(key.asymmetricKeyType==='ec')return {key,alg:'ES256'};
    if(key.asymmetricKeyType==='ed25519')return {key,alg:'EdDSA'};
    throw Error('COINBASE_KEY_TYPE');
  }
  const raw=Buffer.from(s.replace(/\s/g,''),'base64');
  if(raw.length!==32&&raw.length!==64)throw Error('COINBASE_KEY_FORMAT');
  const der=Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),raw.subarray(0,32)]);
  return {key:crypto.createPrivateKey({key:der,format:'der',type:'pkcs8'}),alg:'EdDSA'};
}
function jwt(name,{key,alg},uri,now=Date.now()){
  const t=Math.floor(now/1000);
  const input=b64u(JSON.stringify({alg,kid:name,nonce:crypto.randomBytes(16).toString('hex'),typ:'JWT'}))+'.'+
    b64u(JSON.stringify({sub:name,iss:'cdp',nbf:t,exp:t+120,uri}));
  const sig=alg==='ES256'?crypto.sign('sha256',Buffer.from(input),{key,dsaEncoding:'ieee-p1363'}):crypto.sign(null,Buffer.from(input),key);
  return input+'.'+b64u(sig);
}
function client(env,fetchImpl=fetch){
  const name=env.COINBASE_API_KEY_NAME;if(!name)throw Error('COINBASE_KEY_NAME_MISSING');
  const k=loadKey(env.COINBASE_API_PRIVATE_KEY);
  return async function api(method,path,body){
    const r=await fetchImpl('https://'+HOST+PREFIX+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+jwt(name,k,method+' '+HOST+PREFIX+path.split('?')[0]),'Content-Type':'application/json',Accept:'application/json'},
      body:body?JSON.stringify(body):undefined});
    const text=await r.text();let data=null;try{data=JSON.parse(text);}catch{}
    if(!r.ok)throw Error('COINBASE_'+method+'_'+r.status+(data?.error?'_'+String(data.error).replace(/[^A-Z_]/gi,'').slice(0,40):''));
    return data;
  };
}
module.exports={client,jwt,loadKey,HOST,PREFIX};
