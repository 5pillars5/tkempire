'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const migration=()=>fs.readFileSync(path.join(__dirname,'../../migrations/imperian-auth-v1.sql'),'utf8');
async function openTestDb({durable=false,real=false}={}){
 const connectionString=real&&process.env.IMPERIAN_AUTH_TEST_DATABASE_URL;
 if(connectionString){
  const u=new URL(connectionString);
  if(process.env.CI!=='true'||!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||
    u.pathname!=='/imperian_auth_test')throw Error('REFUSE_NON_TEST_DATABASE');
  const {Pool}=require('pg');
  let pool=new Pool({connectionString,max:4});
  await pool.query(migration());
  return {query:(...args)=>pool.query(...args),close:()=>pool.end(),
   async restart(){await pool.end();pool=new Pool({connectionString,max:4});}};
 }
 const {PGlite}=require('@electric-sql/pglite');
 const root=path.resolve(__dirname,'../../work/auth-test-data');
 const directory=durable?path.join(root,crypto.randomBytes(12).toString('hex')):undefined;
 if(directory)fs.mkdirSync(directory,{recursive:true});
 let db=new PGlite(directory);await db.exec(migration());
 return {query:(...args)=>db.query(...args),
  async restart(){if(!directory)throw Error('PERSISTENT_TEST_DB_REQUIRED');await db.close();db=new PGlite(directory);await db.waitReady;},
  async close(){await db.close();if(directory){
   if(!directory.startsWith(root+path.sep))throw Error('UNSAFE_TEST_CLEANUP');
   fs.rmSync(directory,{recursive:true,force:true});
  }}};
}
module.exports={openTestDb};
