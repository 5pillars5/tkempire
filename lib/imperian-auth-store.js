'use strict';
const crypto=require('node:crypto');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
class PgAuthStore {
 constructor(db){this.db=db;}
 async issue(d){
  const r=await this.db.query(`INSERT INTO imperian_auth.login_nonces (nonce_hash,domain,expires_at)
   SELECT $1,$2,$3::timestamptz WHERE $3::timestamptz > clock_timestamp()
   AND $3::timestamptz <= clock_timestamp() + interval '5 minutes 30 seconds'
   RETURNING nonce_hash`,[hash(d.nonce),d.domain,d.expirationTime]);
  if(r.rows.length!==1)throw Error('AUTH_CLOCK_OR_STORE_UNAVAILABLE');
 }
 async exchange(d,address,id){
  // One atomic statement. Failed session insertion also rolls back nonce deletion.
  const r=await this.db.query(`WITH consumed AS (
   DELETE FROM imperian_auth.login_nonces
   WHERE nonce_hash=$1 AND domain=$2 AND expires_at=$3::timestamptz
    AND expires_at > clock_timestamp() RETURNING nonce_hash
  ) INSERT INTO imperian_auth.sessions (session_hash,wallet_address,domain,expires_at)
   SELECT $4,$5,$2,clock_timestamp() + interval '24 hours' FROM consumed
   RETURNING session_hash`,[hash(d.nonce),d.domain,d.expirationTime,hash(id),address]);
  return r.rows.length===1;
 }
 async lookup(id,domain){
  const r=await this.db.query(`SELECT wallet_address FROM imperian_auth.sessions
   WHERE session_hash=$1 AND domain=$2 AND revoked_at IS NULL
    AND expires_at > clock_timestamp()`,[hash(id),domain]);
  return r.rows[0]?.wallet_address||null;
 }
 async revoke(id,domain){
  await this.db.query(`UPDATE imperian_auth.sessions SET revoked_at=clock_timestamp()
   WHERE session_hash=$1 AND domain=$2 AND revoked_at IS NULL`,[hash(id),domain]);
 }
}
let cached;
function databaseStore(){
 if(process.env.IMPERIAN_DURABLE_AUTH_ENABLED!=='1')throw Error('AUTH_DISABLED');
 const connectionString=process.env.IMPERIAN_AUTH_DATABASE_URL;
 if(!connectionString)throw Error('AUTH_DATABASE_NOT_CONFIGURED');
 if(cached&&cached.url===connectionString)return cached.store;
 const url=new URL(connectionString);
 if(!['postgres:','postgresql:'].includes(url.protocol))throw Error('AUTH_DATABASE_CONFIG');
 // Connection-string options override driver settings. Accept only a plain
 // network URL, never SSL downgrades, arbitrary query options or Unix sockets.
 if(url.search||url.hash||!url.hostname||url.hostname.includes('%'))
  throw Error('USE_PLAIN_NETWORK_DATABASE_URL');
 const {Pool}=require('pg');
 const pool=new Pool({connectionString:url.toString(),max:2,ssl:{rejectUnauthorized:true},
  connectionTimeoutMillis:3000,idleTimeoutMillis:10000,statement_timeout:5000,
  query_timeout:6000,allowExitOnIdle:true,application_name:'imperian-wallet-auth'});
 pool.on('error',()=>{}); // No connection strings or token-bearing errors in logs.
 cached={url:connectionString,store:new PgAuthStore(pool)};
 return cached.store;
}
module.exports={PgAuthStore,databaseStore,hash};
