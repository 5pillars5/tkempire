'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {sides,schemas,admin,runtime,requireContext}=require('./imperian-four-store-recovery-control');
const definitions={
 membership:{migration:['imperian-membership-v1.sql','imperian-membership-outbox-v1.sql'],roles:{membership_writer:['apply_credit(uuid)'],membership_reader:['has_paid_period(text)'],membership_operator:['revoke_member(text,uuid,text)'],outbox_reader:['read_pending_outbox(integer)'],journal_ack:['acknowledge_journal(uuid,uuid,uuid,bigint,text,text,text,text)']}},
 journal:{migration:'imperian-reconciliation-journal-v1.sql',roles:{journal_writer:['append_event(uuid,uuid,bigint,text,text)'],journal_reader:['read_head(uuid)','read_entries(uuid,bigint,integer)']}},
 custody:{migration:'imperian-checkpoint-custody-v1.sql',roles:{checkpoint_requester:['mint_request(uuid,uuid,bigint,text,text)'],checkpoint_issuer:['commit_issue(uuid,uuid,bigint,text,text)'],checkpoint_reader:['read_head(uuid)','read_records(uuid,bigint,integer)','read_request(uuid,text)']}},
 anchor:{migration:'imperian-consumer-anchor-v1.sql',roles:{consumer_anchor_reader:['read_anchor(uuid)'],consumer_anchor_writer:['advance_anchor(uuid,uuid,uuid,bigint,bigint,text,bigint,text)']}}
};
async function openFourStoreDb(){
 const real=sides.some(s=>process.env['IMPERIAN_FOUR_STORE_RECOVERY_'+s.toUpperCase()+'_URL']);if(real)requireContext();
 const databases={},clients={},views={},held={};const directory=real?null:path.resolve(__dirname,'../../work/four-store-recovery-data',crypto.randomBytes(12).toString('hex'));
 if(directory)fs.mkdirSync(directory,{recursive:true});
 async function resume(){for(const side of sides){if(real){const {Client}=require('pg');databases[side]=new Client({connectionString:admin(side)});databases[side].on('error',()=>{});await databases[side].connect();}
  else{const {PGlite}=require('@electric-sql/pglite');databases[side]=new PGlite(path.join(directory,side));await databases[side].waitReady;}}}
 async function disconnect(){await Promise.all(Object.values(clients).map(c=>c.end()));for(const k of Object.keys(clients))delete clients[k];
  for(const side of sides)if(databases[side]){if(real)await databases[side].end();else await databases[side].close();delete databases[side];}}
 await resume();const query=(side,...args)=>databases[side].query(...args),exec=(side,sql)=>real?query(side,sql):databases[side].exec(sql);
 async function grants(side){const schema=schemas[side];await exec(side,`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC; REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${schema} FROM PUBLIC;`);
  for(const [role,functions] of Object.entries(definitions[side].roles)){
   await exec(side,`GRANT USAGE ON SCHEMA ${schema} TO ${role};`);
   for(const fn of functions)await exec(side,`GRANT EXECUTE ON FUNCTION ${schema}.${fn} TO ${role};`);
  }
 }
 try{for(const side of sides){for(const migration of [].concat(definitions[side].migration))await exec(side,fs.readFileSync(path.join(__dirname,'../../migrations',migration),'utf8'));
  const name=(await query(side,'SELECT current_database() AS name')).rows[0].name;if(!/^[a-z0-9_]+$/.test(name))throw Error('FOUR_STORE_RECOVERY_DATABASE_NAME');
  await exec(side,`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`);
  for(const role of [...Object.keys(definitions[side].roles),'imperian_auth_runtime'])await exec(side,`CREATE ROLE ${role} LOGIN PASSWORD 'four-store-recovery-ci-only-runtime'
   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; GRANT CONNECT ON DATABASE "${name}" TO ${role};`);
  await grants(side);if(real)for(const setting of ['fsync','full_page_writes'])if((await query(side,'SHOW '+setting)).rows[0][setting]!=='on')throw Error('FOUR_STORE_RECOVERY_WAL_SETTING');
 }}catch(e){await disconnect();throw e;}
 return {real:!!real,query,exec,disconnect,resume,grants,
  as(side,role,label=''){if(!sides.includes(side)||!Object.hasOwn(definitions[side].roles,role)&&role!=='imperian_auth_runtime'||!/^[a-z0-9_]*$/.test(label))throw Error('FOUR_STORE_RECOVERY_ROLE');
   const key=side+':'+role+':'+label;return views[key]||={query:async(...args)=>{
    if(real){if(!clients[key]){const {Client}=require('pg');const c=new Client({connectionString:runtime(side,role),connectionTimeoutMillis:1000,query_timeout:3000});c.on('error',()=>{});
      await c.connect();clients[key]=c;}return clients[key].query(...args);}
    const db=databases[side],sql=args[0];if(held[side]){if(held[side]!==key)throw Error('FOUR_STORE_RECOVERY_EMBEDDED_BUSY');
     try{return await db.query(...args);}finally{if(/^(COMMIT|ROLLBACK)\b/.test(sql)){delete held[side];await db.exec('SET SESSION AUTHORIZATION postgres');}}}
    await db.exec(`SET SESSION AUTHORIZATION ${role}`);try{const r=await db.query(...args);if(/^BEGIN\b/.test(sql))held[side]=key;return r;}
    finally{if(!held[side])await db.exec('SET SESSION AUTHORIZATION postgres');}
   }};},
  async reopen(){await disconnect();await resume();},
  async close(){await disconnect();if(directory){const base=path.resolve(__dirname,'../../work/four-store-recovery-data')+path.sep;
   if(!directory.startsWith(base))throw Error('FOUR_STORE_RECOVERY_UNSAFE_CLEANUP');fs.rmSync(directory,{recursive:true,force:true});}}
 };
}
module.exports={openFourStoreDb,definitions};
