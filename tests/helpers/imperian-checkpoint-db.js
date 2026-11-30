'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const roles=['checkpoint_requester','checkpoint_issuer','checkpoint_reader','imperian_auth_runtime'];
function testUrl(input){const u=new URL(input);if(process.env.CI!=='true'||!['postgres:','postgresql:'].includes(u.protocol)||
 !['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.port!=='5433'||u.pathname!=='/imperian_checkpoint_custody_test'||u.search||u.hash)
 throw Error('REFUSE_NON_TEST_CHECKPOINT_DATABASE');return u;}
async function openCheckpointDb(){
 const input=process.env.IMPERIAN_CHECKPOINT_TEST_DATABASE_URL;let db,admin,directory,held=null;const clients={},views={};
 async function connect(){if(input){const {Client}=require('pg');admin=new Client({connectionString:testUrl(input).toString()});await admin.connect();}
  else{if(!directory){directory=path.resolve(__dirname,'../../work/checkpoint-test-data',crypto.randomBytes(12).toString('hex'));fs.mkdirSync(directory,{recursive:true});}
   db=new (require('@electric-sql/pglite').PGlite)(directory);await db.waitReady;}}
 await connect();const query=(...args)=>input?admin.query(...args):db.query(...args),exec=sql=>input?admin.query(sql):db.exec(sql);
 await exec(fs.readFileSync(path.join(__dirname,'../../migrations/imperian-checkpoint-custody-v1.sql'),'utf8'));
 const name=(await query('SELECT current_database() AS name')).rows[0].name;if(!/^[a-z0-9_]+$/.test(name))throw Error('UNEXPECTED_CHECKPOINT_TEST_DB');
 await exec(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`);
 for(const role of roles)await exec(`CREATE ROLE ${role} LOGIN PASSWORD 'checkpoint-ci-only-runtime' NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS; GRANT CONNECT ON DATABASE "${name}" TO ${role};`);
 await exec(`GRANT USAGE ON SCHEMA imperian_checkpoint TO checkpoint_requester,checkpoint_issuer,checkpoint_reader;
  GRANT EXECUTE ON FUNCTION imperian_checkpoint.mint_request(uuid,uuid,bigint,text,text) TO checkpoint_requester;
  GRANT EXECUTE ON FUNCTION imperian_checkpoint.commit_issue(uuid,uuid,bigint,text,text) TO checkpoint_issuer;
  GRANT EXECUTE ON FUNCTION imperian_checkpoint.read_head(uuid),imperian_checkpoint.read_records(uuid,bigint,integer),imperian_checkpoint.read_request(uuid,text) TO checkpoint_reader;`);
 if(input)for(const s of ['fsync','full_page_writes'])if((await query('SHOW '+s)).rows[0][s]!=='on')throw Error('CHECKPOINT_CI_WAL_SETTING');
 return {real:!!input,query,exec,
  async seed(stream,epoch){await query('INSERT INTO imperian_checkpoint.streams(stream_id,epoch) VALUES($1,$2)',[stream,epoch]);},
  as(role,label=''){if(!roles.includes(role)||!/^[a-z0-9_]*$/.test(label))throw Error('UNEXPECTED_CHECKPOINT_ROLE');const key=role+':'+label;
   return views[key]||={query:async(...args)=>{
    if(input){if(!clients[key]){const {Client}=require('pg'),u=testUrl(input);u.username=role;u.password='checkpoint-ci-only-runtime';clients[key]=new Client({connectionString:u.toString()});await clients[key].connect();}return clients[key].query(...args);}
    const sql=args[0];if(held){if(held!==key)throw Error('EMBEDDED_CHECKPOINT_CLIENT_BUSY');
     try{return await db.query(...args);}finally{if(/^(COMMIT|ROLLBACK)\b/.test(sql)){held=null;await db.exec('SET SESSION AUTHORIZATION postgres');}}}
    await db.exec(`SET SESSION AUTHORIZATION ${role}`);try{const r=await db.query(...args);if(/^BEGIN\b/.test(sql))held=key;return r;}
    finally{if(!held)await db.exec('SET SESSION AUTHORIZATION postgres');}
   }};},
  async reopen(){await Promise.all(Object.values(clients).map(c=>c.end()));for(const k of Object.keys(clients))delete clients[k];if(input)await admin.end();else await db.close();await connect();},
  async close(){await Promise.all(Object.values(clients).map(c=>c.end()));if(input)await admin.end();else{await db.close();const root=path.resolve(__dirname,'../../work/checkpoint-test-data');
   if(!directory.startsWith(root+path.sep))throw Error('UNSAFE_CHECKPOINT_TEST_CLEANUP');fs.rmSync(directory,{recursive:true,force:true});}}
 };
}
module.exports={openCheckpointDb,testUrl};
