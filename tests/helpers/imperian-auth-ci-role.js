'use strict';
// Fixtures for disposable test databases only. No application handler imports this.
const assert=require('node:assert/strict');
const ROLE='imperian_auth_runtime';
const ddl=(db,sql)=>typeof db.exec==='function'?db.exec(sql):db.query(sql);
async function grantRuntime(db){
 await ddl(db,`REVOKE ALL ON SCHEMA imperian_auth FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA imperian_auth FROM PUBLIC;
  GRANT USAGE ON SCHEMA imperian_auth TO ${ROLE};
  GRANT SELECT,INSERT,DELETE ON imperian_auth.login_nonces TO ${ROLE};
  GRANT SELECT,INSERT,UPDATE ON imperian_auth.sessions TO ${ROLE};`);
}
async function prepareRuntime(db){
 const name=(await db.query('SELECT current_database() AS name')).rows[0].name;
 if(!/^[a-z0-9_]+$/.test(name))throw Error('UNEXPECTED_TEST_DATABASE_NAME');
 await ddl(db,`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS;
  REVOKE ALL ON DATABASE "${name}" FROM PUBLIC;
  GRANT CONNECT ON DATABASE "${name}" TO ${ROLE};
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
  CREATE SCHEMA auth_ci_private;
  REVOKE ALL ON SCHEMA auth_ci_private FROM PUBLIC;
  CREATE TABLE auth_ci_private.sentinel (value integer);
  INSERT INTO auth_ci_private.sentinel VALUES (1);`);
 await grantRuntime(db);
}
async function assertRestricted(db){
 const role=(await db.query(`SELECT current_user AS name,rolsuper,rolcreatedb,
  rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0];
 assert.equal(role.name,ROLE);
 for(const key of ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls'])assert.equal(role[key],false,key);
 const inherited=await db.query('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)');
 assert.equal(inherited.rows.length,0);
 const grants=await db.query(`SELECT table_name,privilege_type,is_grantable
  FROM information_schema.role_table_grants WHERE grantee=current_user AND table_schema='imperian_auth'`);
 assert.deepEqual(grants.rows.map(r=>r.table_name+':'+r.privilege_type+':'+r.is_grantable).sort(),[
  'login_nonces:DELETE:NO','login_nonces:INSERT:NO','login_nonces:SELECT:NO',
  'sessions:INSERT:NO','sessions:SELECT:NO','sessions:UPDATE:NO'
 ].sort());
 for(const sql of [
  'CREATE TABLE imperian_auth.forbidden_ci (x integer)',
  'CREATE TABLE public.forbidden_ci (x integer)',
  'CREATE TEMP TABLE forbidden_ci (x integer)',
  'ALTER TABLE imperian_auth.sessions ADD COLUMN forbidden_ci integer',
  'DROP SCHEMA imperian_auth CASCADE',
  'TRUNCATE imperian_auth.login_nonces',
  'UPDATE imperian_auth.login_nonces SET expires_at=clock_timestamp()',
  'DELETE FROM imperian_auth.sessions',
  'CREATE ROLE forbidden_ci',
  'SET ROLE postgres',
  'SELECT * FROM auth_ci_private.sentinel'
 ])await assert.rejects(db.query(sql),e=>e.code==='42501','Expected insufficient_privilege: '+sql);
}
module.exports={ROLE,prepareRuntime,grantRuntime,assertRestricted};
