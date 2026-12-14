'use strict';
// Storage-only adapter. No exchange client, order or trading-policy logic.
const vault=require('./vault');
const {verifiedJson}=require('../eai-setup-alerts-v1/repository-store.js');
const FILE='data/coinbase-live-v1/LEDGER.json';
function createLedgerStorage({repo,secret}){
 if(!repo||typeof repo.read!=='function'||typeof repo.store!=='function'||typeof secret!=='string'||!secret)throw Error('LEDGER_STORAGE_CONFIG');
 let loaded=false,failed=false,busy=false;
 const guard=()=>{if(failed||busy)throw Error('LEDGER_STORAGE_LATCHED')};
 return {
  async load(){
   guard();if(loaded)throw Error('LEDGER_ALREADY_LOADED');
   busy=true;
   try{const l=vault.open(await repo.read(FILE),secret);loaded=true;return l}
   catch(e){failed=true;throw e}finally{busy=false}
  },
  async save(l){
   guard();if(!loaded)throw Error('LEDGER_BASE_NOT_LOADED');busy=true;
   try{
    const intended=JSON.stringify(l),box=vault.seal(JSON.parse(intended),secret);
    const confirmed=verifiedJson(await repo.store(FILE,box,'Update live trade ledger (encrypted)'));
    const back=vault.open(confirmed,secret);
    if(JSON.stringify(back)!==intended)throw Error('LEDGER_READBACK_FAIL');
   }catch(e){failed=true;throw e}finally{busy=false}
  }
 };
}
module.exports={createLedgerStorage,FILE};
