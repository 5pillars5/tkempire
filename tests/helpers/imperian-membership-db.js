'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function testUrl(value){
 const u=new URL(value);
 if(process.env.CI!=='true'||!['postgres:','postgresql:'].includes(u.protocol)||
  !['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.port!=='5432'||
  u.pathname!=='/imperian_membership_test'||u.search||u.hash)
  throw Error('REFUSE_NON_TEST_DATABASE');
 return u;
}
const roles=['membership_writer','membership_reader','membership_operator','imperian_auth_runtime'];
async function openMembershipDb(){
 const input=process.env.IMPERIAN_MEMBERSHIP_TEST_DATABASE_URL;
 let admin,pools,embedded,directory;
 if(input){
  const u=testUrl(input),{Pool}=require('pg');
  admin=new Pool({connectionString:u.toString(),max:4});pools={};
 }else{
  const {PGlite}=require('@electric-sql/pglite');
  directory=path.resolve(__dirname,'../../work/membership-test-data',crypto.randomBytes(12).toString('hex'));
  fs.mkdirSync(directory,{recursive:true});embedded=new PGlite(directory);
 }
 const exec=sql=>embedded?embedded.exec(sql):admin.query(sql);
 const query=(...args)=>embedded?embedded.query(...args):admin.query(...args);
 await exec(fs.readFileSync(path.join(__dirname,'../../migrations/imperian-membership-v1.sql'),'utf8'));
 const dbname=(await query('SELECT current_database() AS name')).rows[0].name;
 if(!/^[a-z0-9_]+$/.test(dbname))throw Error('UNEXPECTED_TEST_DATABASE_NAME');
 for(const role of roles)await exec(`CREATE ROLE ${role} LOGIN PASSWORD 'membership-ci-only'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
 await exec(`REVOKE ALL ON DATABASE "${dbname}" FROM PUBLIC;
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
  GRANT CONNECT ON DATABASE "${dbname}" TO ${roles.join(',')};
  GRANT USAGE ON SCHEMA imperian_membership TO membership_writer,membership_reader,membership_operator;
  GRANT EXECUTE ON FUNCTION imperian_membership.apply_credit(uuid) TO membership_writer;
  GRANT EXECUTE ON FUNCTION imperian_membership.has_paid_period(text) TO membership_reader;
  GRANT EXECUTE ON FUNCTION imperian_membership.revoke_member(text,uuid,text) TO membership_operator;`);
 if(input){
  const {Pool}=require('pg');
  for(const role of roles){const u=testUrl(input);u.username=role;u.password='membership-ci-only';
   pools[role]=new Pool({connectionString:u.toString(),max:4});}
 }
 return {real:!!input,query,exec,
  as(role){if(!roles.includes(role))throw Error('UNEXPECTED_ROLE');
   return {query:async(...args)=>{
    if(input)return pools[role].query(...args);
    // Embedded tests are sequential; only the PostgreSQL CI job proves concurrency.
    await embedded.exec(`SET SESSION AUTHORIZATION ${role}`);
    try{return await embedded.query(...args);}finally{await embedded.exec('SET SESSION AUTHORIZATION postgres');}
   }};
  },
  async reopen(){
   if(input){await Promise.all(Object.values(pools).map(p=>p.end()));await admin.end();
    const {Pool}=require('pg');admin=new Pool({connectionString:input,max:4});
    for(const role of roles){const u=testUrl(input);u.username=role;u.password='membership-ci-only';
     pools[role]=new Pool({connectionString:u.toString(),max:4});}
   }else{await embedded.close();embedded=new (require('@electric-sql/pglite').PGlite)(directory);await embedded.waitReady;}
  },
  async close(){if(input){await Promise.all(Object.values(pools).map(p=>p.end()));await admin.end();}
   else{await embedded.close();const root=path.resolve(__dirname,'../../work/membership-test-data');
    if(!directory.startsWith(root+path.sep))throw Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(directory,{recursive:true,force:true});}}
 };
}
module.exports={openMembershipDb,testUrl};
