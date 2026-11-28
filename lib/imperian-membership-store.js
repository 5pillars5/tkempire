'use strict';
// Injected storage primitive only. No pool factory, environment gate or API wiring.
// The injected connection must have only the separately approved function grants.
const WALLET=/^0x[0-9a-fA-F]{40}$/;
function wallet(value){
 if(typeof value!=='string'||!WALLET.test(value))throw Error('INVALID_WALLET');
 return value.toLowerCase();
}
class PgMembershipStore {
 constructor(db){this.db=db;}
 async applyCredit(authorizationId){
  const r=await this.db.query('SELECT imperian_membership.apply_credit($1::uuid) AS result',[authorizationId]);
  return r.rows[0].result;
 }
 async hasPaidPeriod(address){
  const r=await this.db.query('SELECT imperian_membership.has_paid_period($1) AS eligible',[wallet(address)]);
  // A database failure rejects the promise. Never cache or default to allowed.
  return r.rows[0]?.eligible===true;
 }
 async revoke(address,revocationId,reasonSha256){
  await this.db.query('SELECT imperian_membership.revoke_member($1,$2::uuid,$3)',[wallet(address),revocationId,reasonSha256]);
 }
}
module.exports={PgMembershipStore};
