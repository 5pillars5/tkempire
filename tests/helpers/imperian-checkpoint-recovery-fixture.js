'use strict';
// CI-only source authorities, owner restore/qualification and consumer hold. Never a production runbook/service.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const j=require('../../lib/imperian-reconciliation-journal'),c=require('../../lib/imperian-checkpoint-authority'),a=require('../../lib/imperian-consumer-anchor');
const {sides,schemas}=require('./imperian-checkpoint-recovery-control'),{definitions}=require('./imperian-checkpoint-recovery-db');
const tables={journal:['heads','entries'],custody:['streams','requests','records'],anchor:['anchors','advancements']};
const equal=(x,y)=>assert.equal(j.canonical(x),j.canonical(y));
async function snapshot(db,side){const result={};for(const table of tables[side]){
 const rows=await db.query(side,`SELECT row_to_json(t)::text AS row FROM ${schemas[side]}.${table} t`);
 result[table]=rows.rows.map(r=>r.row).sort(); // Preserve SQL numeric precision in text, not JS numbers.
 }return result;}
async function replaceEmbedded(ctx,side,saved){const {db}=ctx;assert.equal(db.real,false);assert.equal(ctx.open,false);
 await db.exec(side,'BEGIN');try{await db.exec(side,'TRUNCATE '+tables[side].map(t=>schemas[side]+'.'+t).join(',')+' CASCADE');
  for(const table of tables[side])for(const row of saved[table])await db.query(side,`INSERT INTO ${schemas[side]}.${table} SELECT * FROM json_populate_record(NULL::${schemas[side]}.${table},$1::json)`,[row]);
  await db.exec(side,'COMMIT');}catch(e){await db.exec(side,'ROLLBACK');throw e;}}
async function functionDefinitions(db,side){return (await db.query(side,`SELECT p.proname,pg_get_functiondef(p.oid) AS definition FROM pg_proc p
 JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 ORDER BY p.proname`,[schemas[side]])).rows;}
async function create(db){const ctx={db,stream:crypto.randomUUID(),epoch:crypto.randomUUID(),consumer:crypto.randomUUID(),events:[],keys:{},open:false,expected:null,functions:{}};
 function ring(name){const key=crypto.generateKeyPairSync('ed25519');ctx.keys[name]=key;return {active_key_id:'ci-key',keys:{'ci-key':{issuer_id:'recovery-fixture-'+name,
  public_key:key.publicKey.export({type:'spki',format:'pem'}),status:'ACTIVE',valid_from:new Date(Date.now()-86400000).toISOString(),valid_until:new Date(Date.now()+86400000).toISOString()}}};}
 ctx.trust={stream_id:ctx.stream,epoch:ctx.epoch,issuer:ring('issuer'),sources:Object.fromEntries(j.SOURCES.map(s=>[s,ring(s)]))};
 await db.query('journal','INSERT INTO imperian_journal.heads(stream_id,epoch) VALUES($1,$2)',[ctx.stream,ctx.epoch]);
 await db.query('custody','INSERT INTO imperian_checkpoint.streams(stream_id,epoch) VALUES($1,$2)',[ctx.stream,ctx.epoch]);
 // Explicit owner-approved CI bootstrap, not migration seeding or runtime fallback.
 await db.query('anchor','INSERT INTO imperian_consumer_anchor.anchors(consumer_id,stream_id,epoch,revision,receipt_hash) VALUES($1,$2,$3,0,$4)',[ctx.consumer,ctx.stream,ctx.epoch,j.ZERO]);
 for(const side of sides)ctx.functions[side]=await functionDefinitions(db,side);
 ctx.bind=(qualification=false)=>{const client=(side,role,label='')=>qualification?{query:(...args)=>db.query(side,...args)}:db.as(side,role,label);
  ctx.journalReader=new j.PgReconciliationJournal(client('journal','journal_reader'),ctx.stream,ctx.epoch);
  ctx.journalWriter=new j.PgReconciliationJournal(client('journal','journal_writer'),ctx.stream,ctx.epoch);
  ctx.custody=new c.PgCheckpointCustody({reader:client('custody','checkpoint_reader'),requester:client('custody','checkpoint_requester'),issuer:client('custody','checkpoint_issuer')},ctx.stream,ctx.epoch);
  ctx.anchorStore=new a.PgConsumerAnchor({reader:client('anchor','consumer_anchor_reader'),writer:client('anchor','consumer_anchor_writer')},ctx.consumer,ctx.stream,ctx.epoch);
 };
 ctx.bind();ctx.options=extra=>({custody:ctx.custody,journalReader:ctx.journalReader,anchorStore:ctx.anchorStore,trust:ctx.trust,request_nonce:ctx.nonce,...extra});
 ctx.consume=async()=>{if(!ctx.open)throw Error('CI_CONSUMER_HELD');return a.resolveAndAnchorCheckpoint(ctx.options());};
 ctx.verify=extra=>a.resolveAndAnchorCheckpoint(ctx.options(extra));
 ctx.open=true;return ctx;
}
async function append(ctx,source='MEMBERSHIP'){const event={schema_version:'1',event_id:crypto.randomUUID(),source,source_event_id:crypto.randomUUID(),
 kind:source==='PRICING'?'PRICE_APPROVED':source==='MEMBERSHIP'?'CREDIT_COMMITTED':'SETTLEMENT_AUTHORIZED',occurred_at:new Date().toISOString(),payload:{atomic:'900719925474099300001'}};
 if(source==='MEMBERSHIP')event.source_event_id=event.event_id; // Match the existing audit/outbox identity contract.
 await ctx.journalWriter.append((await ctx.journalReader.read()).head,event);ctx.events.push(event);return event;}
async function issue(ctx){const request=await a.beginAnchoredCheckpoint(ctx.options()),now=Date.now(),summary=c.journalCommitments(ctx.events);
 const reports=j.SOURCES.map(source=>{const count=ctx.events.filter(e=>e.source===source).length;const attestation={schema_version:'1',stream_id:ctx.stream,epoch:ctx.epoch,source,
  authority_id:ctx.trust.sources[source].keys['ci-key'].issuer_id,key_id:'ci-key',request_nonce:request.request_nonce,revision:String(count),cursor:'fixture-cut:'+count,...summary[source],
  issued_at:new Date(now).toISOString(),expires_at:new Date(now+120000).toISOString()};
  return {attestation,signature:crypto.sign(null,Buffer.from('IMPERIAN_SOURCE_CUT_V1\n'+j.canonical(attestation)),ctx.keys[source].privateKey).toString('base64url')};});
 const saved=await ctx.anchorStore.read();const result=await c.issueCheckpoint({...ctx.options(),anchor:saved.receipt,request_nonce:request.request_nonce,source_reports:reports,
  sign:async bytes=>crypto.sign(null,bytes,ctx.keys.issuer.privateKey).toString('base64url')});ctx.nonce=request.request_nonce;return result;
}
async function accept(ctx){const r=await ctx.verify();ctx.expected={...r.receipt};return r;}
async function assertExpected(ctx){equal((await ctx.anchorStore.read()).receipt,ctx.expected);}
async function freeze(ctx){ctx.open=false;await ctx.db.reopen();for(const side of sides)for(const role of [...Object.keys(definitions[side].roles),'imperian_auth_runtime']){
 await ctx.db.exec(side,`ALTER ROLE ${role} NOLOGIN`);
 if(ctx.db.real)await ctx.db.query(side,'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1 AND pid<>pg_backend_pid()',[role]);
 }ctx.bind(true);}
async function blocked(ctx){assert.equal(ctx.open,false);await assert.rejects(ctx.consume(),/CI_CONSUMER_HELD/);
 for(const side of sides)for(const role of [...Object.keys(definitions[side].roles),'imperian_auth_runtime']){
  assert.equal((await ctx.db.query(side,'SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[role])).rows[0].rolcanlogin,false);
  if(ctx.db.real){const {Client}=require('pg'),{runtime}=require('./imperian-checkpoint-recovery-control');const client=new Client({connectionString:runtime(side,role),connectionTimeoutMillis:1000});
   client.on('error',()=>{});try{await assert.rejects(client.connect(),e=>e.code==='28000');}finally{await client.end();}}
 }}
async function privileges(ctx){for(const side of sides){const schema=schemas[side],all=[...Object.keys(definitions[side].roles),'imperian_auth_runtime'];
 equal(await functionDefinitions(ctx.db,side),ctx.functions[side]);
 assert.equal((await ctx.db.query(side,`SELECT 1 FROM information_schema.role_table_grants WHERE table_schema=$1 AND grantee=ANY($2::text[])`,[schema,['PUBLIC',...all]])).rows.length,0);
 assert.equal((await ctx.db.query(side,`SELECT 1 FROM information_schema.routine_privileges WHERE specific_schema=$1 AND grantee='PUBLIC'`,[schema])).rows.length,0);
 for(const role of all){const flags=(await ctx.db.query(side,'SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',[role])).rows[0];
  for(const v of Object.values(flags))assert.equal(v,false);
  assert.equal((await ctx.db.query(side,'SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)',[role])).rows.length,0);
  const grants=(await ctx.db.query(side,`SELECT routine_name FROM information_schema.role_routine_grants WHERE specific_schema=$1 AND grantee=$2 ORDER BY routine_name`,[schema,role])).rows.map(r=>r.routine_name);
  equal(grants,(definitions[side].roles[role]||[]).map(f=>f.split('(')[0]).sort());
 }
 }}
async function reopenQualified(ctx){await assertExpected(ctx);await privileges(ctx);await issue(ctx);await accept(ctx);
 for(const side of sides)for(const role of [...Object.keys(definitions[side].roles),'imperian_auth_runtime'])await ctx.db.exec(side,`ALTER ROLE ${role} LOGIN`);
 ctx.bind();ctx.open=true;await ctx.consume();}
async function runMatrix(ctx,io){
 for(const source of j.SOURCES)await append(ctx,source);await issue(ctx);await accept(ctx);for(const side of sides)await io.save(side,'old');
 await append(ctx);await issue(ctx);await accept(ctx);let current={};
 async function saveCurrent(){for(const side of sides){current[side]=await snapshot(ctx.db,side);await io.save(side,'current');}}
 await saveCurrent();io.passed('explicit consumer bootstrap and two signed checkpoint cuts persist external anchors and append-only advancements');
 if(io.restart){await io.restart();await issue(ctx);await accept(ctx);await saveCurrent();io.passed('restart preserves issued checkpoints, requests, custody floors, consumer anchors and advancement audits');}
 async function restore(side,slot){await freeze(ctx);await blocked(ctx);await io.restore(side,slot);await ctx.db.grants(side);await blocked(ctx);}
 async function recover(changed){for(const side of changed)await restore(side,'current');
  for(const side of sides)equal(await snapshot(ctx.db,side),current[side]);await reopenQualified(ctx);await saveCurrent();}
 await restore('journal','old');await assert.rejects(ctx.verify(),/JOURNAL_INCOMPLETE|JOURNAL_/);await blocked(ctx);
 await recover(['journal']);io.passed('journal-only old restore cannot consume below the separately retained custody and consumer floors');
 await restore('custody','old');await assert.rejects(issue(ctx),/CP_CUSTODY_ROLLBACK/);await assert.rejects(ctx.verify(),/CP_CUSTODY_ROLLBACK/);await blocked(ctx);
 await recover(['custody']);io.passed('custody-only old restore is rejected by the retained consumer anchor');
 await restore('journal','old');await restore('custody','old');await assert.rejects(ctx.verify(),/CP_CUSTODY_ROLLBACK/);await blocked(ctx);
 await recover(['journal','custody']);io.passed('mutually consistent old journal and custody cannot bypass the independent consumer database');
 await restore('anchor','old');await assert.rejects(assertExpected(ctx));await blocked(ctx);
 await recover(['anchor']);io.passed('anchor-store restore stays operator-held until comparison with the independently retained CI recovery witness succeeds');
 await freeze(ctx);const anchorRows=await snapshot(ctx.db,'anchor');await ctx.db.exec('anchor','TRUNCATE imperian_consumer_anchor.anchors CASCADE');
 await assert.rejects(a.beginAnchoredCheckpoint(ctx.options()),/ANCHOR_MISSING_NO_BOOTSTRAP/);await assert.rejects(ctx.verify(),/ANCHOR_MISSING_NO_BOOTSTRAP/);await blocked(ctx);
 await io.restore('anchor','current');await ctx.db.grants('anchor');equal(await snapshot(ctx.db,'anchor'),anchorRows);await reopenQualified(ctx);await saveCurrent();
 io.passed('missing consumer binding never auto-bootstraps or resets to zero; exact trusted recovery is required');
 // Lost response after anchor COMMIT must withhold proof. Retrying reads the committed root and does not duplicate audit history.
 await issue(ctx);const real=ctx.anchorStore,unknown=Object.assign(Object.create(real),{advance:async(...args)=>{await real.advance(...args);throw Error('ANCHOR_COMMIT_UNKNOWN');}});
 await assert.rejects(ctx.verify({anchorStore:unknown}),/ANCHOR_COMMIT_UNKNOWN/);const after=await snapshot(ctx.db,'anchor');
 await accept(ctx);equal(await snapshot(ctx.db,'anchor'),after);io.passed('unknown anchor COMMIT withholds proof; retry resolves durable root without duplicate advancement');
 await issue(ctx);const saved=await snapshot(ctx.db,'anchor'),down=Object.assign(Object.create(real),{advance:async()=>{throw Error('ANCHOR_UNAVAILABLE');}});
 await assert.rejects(ctx.verify({anchorStore:down}),/ANCHOR_UNAVAILABLE/);equal(await snapshot(ctx.db,'anchor'),saved);await accept(ctx);
 io.passed('anchor write failure returns no usable proof and leaves the durable anchor unchanged');
 await issue(ctx);let now=Date.now();const slow=Object.assign(Object.create(real),{advance:async(...args)=>{const result=await real.advance(...args);now+=180000;return result;}});
 await assert.rejects(ctx.verify({anchorStore:slow,clock:()=>now}),/CP_CHECKPOINT_STALE/);await accept(ctx);
 io.passed('checkpoint expiry during anchor COMMIT blocks proof release even though the anchor was committed');
 await privileges(ctx);await freeze(ctx);await blocked(ctx);io.passed('function definitions and exact restricted grants survive recovery; final consumer gate and runtime logins remain closed');
}
module.exports={tables,equal,snapshot,replaceEmbedded,create,append,issue,accept,assertExpected,freeze,blocked,privileges,reopenQualified,runMatrix};
