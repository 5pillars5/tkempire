'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function testUrl(input){const u=new URL(input);
 if(process.env.CI!=='true'||!['postgres:','postgresql:'].includes(u.protocol)||
  !['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.port!=='5432'||u.pathname!=='/imperian_journal_test'||u.search||u.hash)
  throw Error('REFUSE_NON_TEST_JOURNAL_DATABASE');return u;
}
async function openJournalDb(){
 const input=process.env.IMPERIAN_JOURNAL_TEST_DATABASE_URL,roles=['journal_writer','journal_reader','imperian_auth_runtime'];
 let admin,clients={},embedded,directory,heldRole=null;
 async function connect(){
  const {Client}=require('pg');admin=new Client({connectionString:testUrl(input).toString()});await admin.connect();
 }
 if(input)await connect();else{
  directory=path.resolve(__dirname,'../../work/journal-test-data',crypto.randomBytes(12).toString('hex'));
  fs.mkdirSync(directory,{recursive:true});embedded=new (require('@electric-sql/pglite').PGlite)(directory);
 }
 const query=(...args)=>embedded?embedded.query(...args):admin.query(...args);
 const exec=sql=>embedded?embedded.exec(sql):admin.query(sql);
 await exec(fs.readFileSync(path.join(__dirname,'../../migrations/imperian-reconciliation-journal-v1.sql'),'utf8'));
 const name=(await query('SELECT current_database() AS name')).rows[0].name;
 if(!/^[a-z0-9_]+$/.test(name))throw Error('UNEXPECTED_JOURNAL_TEST_DATABASE');
 await exec(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`);
 for(const role of roles)await exec(`CREATE ROLE ${role} LOGIN PASSWORD 'journal-ci-only-runtime'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  GRANT CONNECT ON DATABASE "${name}" TO ${role};`);
 await exec(`GRANT USAGE ON SCHEMA imperian_journal TO journal_writer,journal_reader;
  GRANT EXECUTE ON FUNCTION imperian_journal.append_event(uuid,uuid,bigint,text,text) TO journal_writer;
  GRANT EXECUTE ON FUNCTION imperian_journal.read_head(uuid),imperian_journal.read_entries(uuid,bigint,integer) TO journal_reader;`);
 async function runtime(){const {Client}=require('pg');for(const name of [...roles,'journal_writer_second']){
  const u=testUrl(input);u.username=name==='journal_writer_second'?'journal_writer':name;u.password='journal-ci-only-runtime';
  clients[name]=new Client({connectionString:u.toString()});await clients[name].connect();
 }}
 if(input){await runtime();for(const setting of ['fsync','full_page_writes']){
  if((await query('SHOW '+setting)).rows[0][setting]!=='on')throw Error('CI_JOURNAL_WAL_SETTING');
 }}
 const views={};return {real:!!input,query,exec,
  as(role){if(![...roles,'journal_writer_second'].includes(role))throw Error('UNEXPECTED_JOURNAL_TEST_ROLE');
   // Stable wrapper identity lets the library reject overlapping use of a client.
   return views[role]||= {query:async(...args)=>{if(input)return clients[role].query(...args);
    const sql=args[0],as=role==='journal_writer_second'?'journal_writer':role;
    if(heldRole){
     if(heldRole!==role)throw Error('EMBEDDED_JOURNAL_TRANSACTION_BUSY');
     try{return await embedded.query(...args);}finally{if(/^(COMMIT|ROLLBACK)\b/.test(sql)){
      heldRole=null;await embedded.exec('SET SESSION AUTHORIZATION postgres');}}
    }
    await embedded.exec(`SET SESSION AUTHORIZATION ${as}`);
    try{const result=await embedded.query(...args);if(/^BEGIN\b/.test(sql))heldRole=role;return result;}
    finally{if(!heldRole)await embedded.exec('SET SESSION AUTHORIZATION postgres');}
   }};
  },
  async seed(stream,epoch){await query('INSERT INTO imperian_journal.heads(stream_id,epoch) VALUES($1::uuid,$2::uuid)',[stream,epoch]);},
  async reopen(){if(input){await Promise.all(Object.values(clients).map(c=>c.end()));await admin.end();await connect();await runtime();}
   else{await embedded.close();embedded=new (require('@electric-sql/pglite').PGlite)(directory);await embedded.waitReady;}},
  async close(){if(input){await Promise.all(Object.values(clients).map(c=>c.end()));await admin.end();}
   else{await embedded.close();const root=path.resolve(__dirname,'../../work/journal-test-data');
    if(!directory.startsWith(root+path.sep))throw Error('UNSAFE_JOURNAL_TEST_CLEANUP');fs.rmSync(directory,{recursive:true,force:true});}}
 };
}
module.exports={openJournalDb,testUrl};
