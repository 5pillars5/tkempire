'use strict';
// Wires the live trader to Coinbase and to the encrypted ledger in the repo. Called from the scanner heartbeat.
const {client}=require('./client');
const {createLedgerStorage}=require('./ledger-storage');
const trader=require('./trader');
const {_store:{assertContext,session}}=require('../eai-setup-alerts-v1/scan.js');
async function run({env=process.env,board}){
  if(!env.COINBASE_API_KEY_NAME||!env.COINBASE_API_PRIVATE_KEY){console.log('LIVE_TRADER=NOT_CONFIGURED');return null;}
  assertContext(env);
  const token=env.GITHUB_TOKEN,secret=env.COINBASE_API_PRIVATE_KEY;
  const storage=createLedgerStorage({repo:session(token),secret});
  return trader.run({env,board,io:{api:client(env),load:storage.load,save:storage.save}});
}
module.exports={run};
