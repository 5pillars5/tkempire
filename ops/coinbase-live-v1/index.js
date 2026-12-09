'use strict';
// Wires the live trader to Coinbase and to the encrypted ledger in the repo. Called from the scanner heartbeat.
const {client}=require('./client');
const vault=require('./vault');
const trader=require('./trader');
const {_store:{assertContext,readJson,storeJson}}=require('../eai-setup-alerts-v1/scan.js');
const FILE='data/coinbase-live-v1/LEDGER.json';
async function run({env=process.env,board}){
  if(!env.COINBASE_API_KEY_NAME||!env.COINBASE_API_PRIVATE_KEY){console.log('LIVE_TRADER=NOT_CONFIGURED');return null;}
  assertContext(env);
  const token=env.GITHUB_TOKEN,secret=env.COINBASE_API_PRIVATE_KEY;
  return trader.run({env,board,io:{api:client(env),
    load:async()=>vault.open(await readJson(FILE,token),secret),
    save:async l=>{await storeJson(FILE,vault.seal(l,secret),token,'Update live trade ledger (encrypted)');const back=vault.open(await readJson(FILE,token),secret);
      if(JSON.stringify(back)!==JSON.stringify(l))throw Error('LEDGER_READBACK_FAIL');}}});
}
module.exports={run};
