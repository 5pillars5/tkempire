'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const roles={membership:['membership_writer','membership_reader','membership_operator','outbox_reader','journal_ack','imperian_auth_runtime'],
 journal:['journal_writer','journal_reader']};
function testUrl(input,side){const u=new URL(input),port=side==='membership'?'5432':'5433';
 if(process.env.CI!=='true'||!['postgres:','postgresql:'].includes(u.protocol)||!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||
  u.port!==port||u.pathname!==`/imperian_outbox_${side}_test`||u.search||u.hash)throw Error('REFUSE_NON_TEST_OUTBOX_DATABASE');return u;
}
async function openOutboxDb(){
 const urls={membership:process.env.IMPERIAN_OUTBOX_MEMBERSHIP_TEST_DATABASE_URL,journal:process.env.IMPERIAN_OUTBOX_JOURNAL_TEST_DATABASE_URL};
 if(!!urls.membership!==!!urls.journal)throw Error('OUTBOX_REQUIRES_BOTH_TEST_DATABASES');
 const real=!!urls.membership,roots={},admins={},engines={},held={},clients={},views={};
 const root=path.resolve(__dirname,'../../work/outbox-test-data',crypto.randomBytes(12).toString('hex'));
 let disconnected=false;
 async function connect(side){if(real){const {Client}=require('pg');admins[side]=new Client({connectionString:testUrl(urls[side],side).toString()});await admins[side].connect();}
  else{roots[side]=path.join(root,side);fs.mkdirSync(roots[side],{recursive:true});engines[side]=new (require('@electric-sql/pglite').PGlite)(roots[side]);}}
 const query=(side,...args)=>real?admins[side].query(...args):engines[side].query(...args);
 const exec=(side,sql)=>real?admins[side].query(sql):engines[side].exec(sql);
 const migration=name=>fs.readFileSync(path.join(__dirname,'../../migrations',name),'utf8');
 for(const side of ['membership','journal']){
  await connect(side);await exec(side,migration(side==='membership'?'imperian-membership-v1.sql':'imperian-reconciliation-journal-v1.sql'));
  const name=(await query(side,'SELECT current_database() AS name')).rows[0].name;
  if(!/^[a-z0-9_]+$/.test(name))throw Error('UNEXPECTED_OUTBOX_TEST_DATABASE');
  await exec(side,`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;`);
  for(const r of roles[side])await exec(side,`CREATE ROLE ${r} LOGIN PASSWORD 'outbox-ci-only-runtime'
   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; GRANT CONNECT ON DATABASE "${name}" TO ${r};`);
 }
 await exec('membership',`GRANT USAGE ON SCHEMA imperian_membership TO membership_writer,membership_reader,membership_operator,outbox_reader,journal_ack;
  GRANT EXECUTE ON FUNCTION imperian_membership.apply_credit(uuid) TO membership_writer;
  GRANT EXECUTE ON FUNCTION imperian_membership.has_paid_period(text) TO membership_reader;
  GRANT EXECUTE ON FUNCTION imperian_membership.revoke_member(text,uuid,text) TO membership_operator;`);
 await exec('journal',`GRANT USAGE ON SCHEMA imperian_journal TO journal_writer,journal_reader;
  GRANT EXECUTE ON FUNCTION imperian_journal.append_event(uuid,uuid,bigint,text,text) TO journal_writer;
  GRANT EXECUTE ON FUNCTION imperian_journal.read_head(uuid),imperian_journal.read_entries(uuid,bigint,integer) TO journal_reader;`);
 return {real,query,exec,
  async installOutbox(){await exec('membership',migration('imperian-membership-outbox-v1.sql'));
   await exec('membership',`GRANT EXECUTE ON FUNCTION imperian_membership.read_pending_outbox(integer) TO outbox_reader;
    GRANT EXECUTE ON FUNCTION imperian_membership.acknowledge_journal(uuid,uuid,uuid,bigint,text,text,text,text) TO journal_ack;`);},
  async bind(stream,epoch){await query('membership','INSERT INTO imperian_membership.journal_binding(stream_id,epoch) VALUES($1,$2)',[stream,epoch]);
   await query('journal','INSERT INTO imperian_journal.heads(stream_id,epoch) VALUES($1,$2)',[stream,epoch]);},
  as(side,role,label=''){
   if(!roles[side]?.includes(role)||!/^[a-z0-9_]*$/.test(label))throw Error('UNEXPECTED_OUTBOX_ROLE');const key=side+':'+role+':'+label;
   return views[key]||={query:async(...args)=>{
    if(real){if(!clients[key]){const {Client}=require('pg'),u=testUrl(urls[side],side);u.username=role;u.password='outbox-ci-only-runtime';
     clients[key]=new Client({connectionString:u.toString()});await clients[key].connect();}return clients[key].query(...args);}
    const engine=engines[side],sql=args[0];if(held[side]){
     if(held[side]!==key)throw Error('EMBEDDED_OUTBOX_TRANSACTION_BUSY');
     try{return await engine.query(...args);}finally{if(/^(COMMIT|ROLLBACK)\b/.test(sql)){held[side]=null;await engine.exec('SET SESSION AUTHORIZATION postgres');}}
    }
    await engine.exec(`SET SESSION AUTHORIZATION ${role}`);
    try{const r=await engine.query(...args);if(/^BEGIN\b/.test(sql))held[side]=key;return r;}
    finally{if(!held[side])await engine.exec('SET SESSION AUTHORIZATION postgres');}
   }};
  },
  async disconnect(){if(disconnected)return;await Promise.all(Object.values(clients).map(c=>c.end()));for(const k of Object.keys(clients))delete clients[k];
   for(const side of ['membership','journal']){if(real)await admins[side].end();else await engines[side].close();}disconnected=true;},
  async resume(){if(!disconnected)throw Error('OUTBOX_TEST_DATABASE_ALREADY_CONNECTED');
   for(const side of ['membership','journal']){await connect(side);if(!real)await engines[side].waitReady;}disconnected=false;},
  async reopen(){await this.disconnect();await this.resume();},
  async close(){await this.disconnect();
   if(!real){const base=path.resolve(__dirname,'../../work/outbox-test-data');if(!root.startsWith(base+path.sep))throw Error('UNSAFE_OUTBOX_TEST_CLEANUP');fs.rmSync(root,{recursive:true,force:true});}}
 };
}
module.exports={openOutboxDb,testUrl};
