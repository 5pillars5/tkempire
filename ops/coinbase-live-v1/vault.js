'use strict';
/* The live-trade ledger lives in a public repo, so it is stored encrypted (AES-256-GCM) with a key
 * derived from the Coinbase private key secret. Without that secret the file is unreadable. */
const crypto=require('node:crypto');
const keyFrom=secret=>crypto.createHash('sha256').update('tk-live-ledger-v1|'+String(secret||'')).digest();
function seal(obj,secret){
  const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',keyFrom(secret),iv);
  const data=Buffer.concat([c.update(JSON.stringify(obj),'utf8'),c.final()]);
  return {schema_version:1,source:'TK_LIVE_LEDGER',enc:'aes-256-gcm',iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function open(box,secret){
  if(!box)return null;
  if(box.enc!=='aes-256-gcm')throw Error('LEDGER_FORMAT');
  try{const d=crypto.createDecipheriv('aes-256-gcm',keyFrom(secret),Buffer.from(box.iv,'base64'));d.setAuthTag(Buffer.from(box.tag,'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data,'base64')),d.final()]).toString('utf8'));}
  catch{throw Error('LEDGER_KEY_MISMATCH');}
}
module.exports={seal,open};
