'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const a=require('../lib/imperian-checkpoint-authority'),j=require('../lib/imperian-reconciliation-journal');
const {openCheckpointDb,testUrl}=require('./helpers/imperian-checkpoint-db'),{openJournalDb}=require('./helpers/imperian-journal-db');
const uuid=()=>crypto.randomUUID(),copy=x=>structuredClone(x);let db,jdb,stream,epoch,custody,jr,jw,trust,anchor={...a.EMPTY},signs=0;
const pairs={},events=[],revisions=Object.fromEntries(j.SOURCES.map(s=>[s,'0']));
function ring(name){pairs[name]={k1:crypto.generateKeyPairSync('ed25519')};const now=Date.now();return {active_key_id:'k1',keys:{k1:{issuer_id:'ci-'+name,
 public_key:pairs[name].k1.publicKey.export({type:'spki',format:'pem'}),status:'ACTIVE',valid_from:new Date(now-86400000).toISOString(),valid_until:new Date(now+86400000).toISOString()}}};}
function makeCustody(label=''){return new a.PgCheckpointCustody({reader:db.as('checkpoint_reader',label),requester:db.as('checkpoint_requester',label),issuer:db.as('checkpoint_issuer',label)},stream,epoch);}
function context(extra={}){return {custody,journalReader:jr,trust,anchor,...extra};}
const sign=async bytes=>{signs++;return crypto.sign(null,bytes,pairs.issuer[trust.issuer.active_key_id].privateKey).toString('base64url');};
async function append(source='MEMBERSHIP'){const e={schema_version:'1',event_id:uuid(),source,source_event_id:uuid(),kind:source==='PRICING'?'PRICE_APPROVED':source==='MEMBERSHIP'?'CREDIT_COMMITTED':'SETTLEMENT_AUTHORIZED',
 occurred_at:new Date(Date.now()-1000).toISOString(),payload:{atomic:'900719925474099300001'}};
 await jw.append((await jr.read()).head,e);events.push(e);revisions[source]=String(BigInt(revisions[source])+1n);return e;}
function reports(request,change){const summary=jEvents();return j.SOURCES.map(source=>{
 const now=Date.now(),r=trust.sources[source],attestation={schema_version:'1',stream_id:stream,epoch,source,authority_id:r.keys[r.active_key_id].issuer_id,key_id:r.active_key_id,
  request_nonce:request.request_nonce,revision:revisions[source],cursor:'ci-cut:'+revisions[source],...summary[source],issued_at:new Date(now-1000).toISOString(),expires_at:new Date(now+60000).toISOString()};
 if(change)change(attestation);return {attestation,signature:crypto.sign(null,Buffer.from('IMPERIAN_SOURCE_CUT_V1\n'+j.canonical(attestation)),pairs[source][r.active_key_id].privateKey).toString('base64url')};
 });}
const jEvents=()=>a.journalCommitments(events); // Synthetic authorities derive from fixture producer records, not DB reads.
async function begin(extra={}){return a.beginCheckpoint(context(extra));}
async function finish(request,source_reports=reports(request),extra={}){const r=await a.issueCheckpoint(context({request_nonce:request.request_nonce,source_reports,sign,...extra}));anchor=r.receipt;return r;}
async function issue(){return finish(await begin());}
before(async()=>{jdb=await openJournalDb();db=await openCheckpointDb();stream=uuid();epoch=uuid();await jdb.seed(stream,epoch);await db.seed(stream,epoch);
 jr=new j.PgReconciliationJournal(jdb.as('journal_reader'),stream,epoch);jw=new j.PgReconciliationJournal(jdb.as('journal_writer'),stream,epoch);
 trust={stream_id:stream,epoch,issuer:ring('issuer'),sources:Object.fromEntries(j.SOURCES.map(s=>[s,ring(s)]))};custody=makeCustody();});
after(async()=>{if(db)await db.close();if(jdb)await jdb.close();});

test('custody fixture refuses non-CI and wrong host, database, port or URL options',()=>{const old=process.env.CI;
 try{delete process.env.CI;assert.throws(()=>testUrl('postgres://localhost:5433/imperian_checkpoint_custody_test'));process.env.CI='true';
  for(const u of ['postgres://remote:5433/imperian_checkpoint_custody_test','postgres://localhost:5433/live','postgres://localhost:5432/imperian_checkpoint_custody_test',
   'postgres://localhost:5433/imperian_checkpoint_custody_test?host=remote'])assert.throws(()=>testUrl(u));
 }finally{if(old===undefined)delete process.env.CI;else process.env.CI=old;}});
test('explicit empty bootstrap needs four signed source cuts and durable custody before response',async()=>{
 const r=await issue();assert.equal(r.receipt.revision,'1');assert.equal(r.signed.checkpoint.head.sequence,'0');
 assert.equal(j.verifyCompleteJournal(await jr.read(),r.signed,r.policy).status,'VERIFIED_JOURNAL_ONLY');
 assert.equal((await a.readCustody(context())).decoded.length,1);
});
test('issued checkpoint binds independent source event sets and persists across custody/journal reopen',async()=>{
 for(const s of j.SOURCES)await append(s);const r=await issue();await db.reopen();await jdb.reopen();
 const state=await a.readCustody(context());assert.deepEqual(state.head,r.receipt);assert.deepEqual(state.floor,r.signed.checkpoint.head);
 assert.equal(j.verifyCompleteJournal(await jr.read(),r.signed,r.policy).events.length,events.length);
 const saved=state.decoded.at(-1).signed_checkpoint;assert.deepEqual(saved,r.signed);
});
test('every source is mandatory and no issuer signature is requested for missing, duplicate or invalid evidence',async()=>{
 const req=await begin(),r=reports(req),before=signs;
 for(const bad of [r.slice(1),[r[0],r[0],r[2],r[3]],r.map((x,i)=>i?x:{...x,signature:'a'.repeat(86)})])
  await assert.rejects(finish(req,bad));assert.equal(signs,before);
});
test('source omissions, invented events and cross-request reports fail before signing',async()=>{
 const req=await begin(),old=reports(req);await append('XMR');const before=signs;
 await assert.rejects(finish(req,old),/CP_SOURCE_EVENT_SET_MISMATCH/);
 await assert.rejects(finish(req,reports(req,x=>{if(x.source==='XMR')x.events_sha256='f'.repeat(64);})),/CP_SOURCE_EVENT_SET_MISMATCH/);
 const other=await begin();await assert.rejects(finish(req,reports(other)),/CP_SOURCE_IDENTITY/);assert.equal(signs,before);
 await finish(req);
});
test('stale/future reports and changed facts at the same source revision fail closed',async()=>{
 const req=await begin(),before=signs;
 for(const transform of [x=>{x.issued_at=new Date(Date.now()-180000).toISOString();x.expires_at=new Date(Date.now()+10000).toISOString();},
  x=>{x.issued_at=new Date(Date.now()+40000).toISOString();},x=>{if(x.source==='XMR')x.cursor='different-same-revision';}])
  await assert.rejects(finish(req,reports(req,transform)));assert.equal(signs,before);
});
test('source revision regression cannot be hidden by a fresh valid signature',async()=>{
 const req=await begin(),before=signs;await assert.rejects(finish(req,reports(req,x=>{if(x.source==='XMR')x.revision='0';})),/CP_SOURCE_REGRESSION/);assert.equal(signs,before);
});
test('used request cannot be reissued or reminted; resolving returns the same stored checkpoint',async()=>{
 const req=await begin(),r=await finish(req),before=signs;
 await assert.rejects(finish(req),/CP_REQUEST_USED/);assert.equal(signs,before);
 await assert.rejects(custody.request(anchor,req.request_nonce),e=>e.code==='23505');
 const resolved=await a.resolveCheckpoint(context({request_nonce:req.request_nonce}));assert.deepEqual(resolved.signed,r.signed);assert.deepEqual(resolved.receipt,r.receipt);
});
test('uncommitted issuance failure exposes no signed response and leaves request pending',async()=>{
 const req=await begin(),before=await a.readCustody(context()),fake={read:()=>custody.read(),requestState:n=>custody.requestState(n),commit:async()=>{throw Error('CUSTODY_DOWN');}};
 await assert.rejects(finish(req,reports(req),{custody:fake}),/CUSTODY_DOWN/);
 assert.deepEqual((await a.readCustody(context())).head,before.head);assert.equal((await custody.requestState(req.request_nonce)).consumed_revision,null);
 await finish(req);
});
test('lost custody COMMIT response resolves durable issuance without signing again',async()=>{
 const req=await begin(),before=signs,fake={read:()=>custody.read(),requestState:n=>custody.requestState(n),commit:async(...args)=>{await custody.commit(...args);throw Error('CUSTODY_ACK_UNKNOWN');}};
 await assert.rejects(finish(req,reports(req),{custody:fake}),/CUSTODY_ACK_UNKNOWN/);assert.equal(signs,before+1);
 const r=await a.resolveCheckpoint(context({request_nonce:req.request_nonce}));anchor=r.receipt;assert.equal(signs,before+1);
 assert.equal((await custody.requestState(req.request_nonce)).consumed_revision,anchor.revision);
});
test('response is withheld if the journal advances while custody commit completes',async()=>{
 const req=await begin(),fake={read:()=>custody.read(),requestState:n=>custody.requestState(n),commit:async(...args)=>{const r=await custody.commit(...args);await append('MEMBERSHIP');return r;}};
 await assert.rejects(finish(req,reports(req),{custody:fake}),/JOURNAL_INCOMPLETE/);
 anchor=(await a.readCustody(context())).head;await issue();
});
test('response is withheld if the checkpoint expires during custody commit',async()=>{
 const req=await begin();let now=Date.now();const fake={read:()=>custody.read(),requestState:n=>custody.requestState(n),commit:async(...args)=>{
  const r=await custody.commit(...args);now+=180000;return r;}};
 await assert.rejects(finish(req,reports(req),{custody:fake,clock:()=>now}),/CP_CHECKPOINT_STALE/);anchor=(await a.readCustody(context())).head;
});
test('journal rollback cannot lower the floor in external custody',async()=>{
 await append('USDC_POLYGON');const latest=await issue(),bundle=await jr.read(),tail=bundle.entries.at(-1),req=await begin(),before=signs;
 const raw=(await jdb.query(`SELECT to_jsonb(e)||jsonb_build_object('sequence',e.sequence::text) AS record FROM imperian_journal.entries e WHERE stream_id=$1 AND sequence=$2`,[stream,tail.sequence])).rows[0].record;
 await jdb.query('DELETE FROM imperian_journal.entries WHERE stream_id=$1 AND sequence=$2',[stream,tail.sequence]);
 await jdb.query('UPDATE imperian_journal.heads SET sequence=$2::bigint,head_hash=$3 WHERE stream_id=$1',[stream,String(BigInt(tail.sequence)-1n),tail.previous_hash]);
 try{await assert.rejects(finish(req),/CP_JOURNAL_INCOMPLETE/);assert.equal(signs,before);assert.deepEqual((await a.readCustody(context())).floor,latest.signed.checkpoint.head);}
 finally{await jdb.query(`INSERT INTO imperian_journal.entries SELECT * FROM jsonb_populate_record(NULL::imperian_journal.entries,$1::jsonb)`,[JSON.stringify(raw)]);
  await jdb.query('UPDATE imperian_journal.heads SET sequence=$2::bigint,head_hash=$3 WHERE stream_id=$1',[stream,tail.sequence,tail.hash]);}
});
test('custody rollback or corrupted history fails against the independently retained receipt anchor',async()=>{
 const saved=await custody.read(),revision=saved.head.revision,last=saved.records.at(-1),raw=(await db.query('SELECT to_jsonb(r)||jsonb_build_object(\'revision\',r.revision::text) AS record FROM imperian_checkpoint.records r WHERE stream_id=$1 AND revision=$2',[stream,revision])).rows[0].record;
 const prior=saved.records.at(-2),record=JSON.parse(prior.text),cp=record.signed_checkpoint.checkpoint;
 const frontier=Object.fromEntries(record.source_reports.map(r=>{const x=r.attestation;return [x.source,{revision:x.revision,cursor:x.cursor,event_count:x.event_count,events_sha256:x.events_sha256}];}));
 await db.query('DELETE FROM imperian_checkpoint.records WHERE stream_id=$1 AND revision=$2',[stream,revision]);
 await db.query('UPDATE imperian_checkpoint.streams SET revision=$2,receipt_hash=$3,floor_sequence=$4,floor_hash=$5,frontiers=$6::jsonb WHERE stream_id=$1',
  [stream,prior.revision,prior.hash,cp.head.sequence,cp.head.hash,JSON.stringify(frontier)]);
 try{await assert.rejects(a.readCustody(context()),/CP_CUSTODY_ROLLBACK/);await assert.rejects(begin(),/CP_CUSTODY_ROLLBACK/);}
 finally{await db.query('INSERT INTO imperian_checkpoint.records SELECT * FROM jsonb_populate_record(NULL::imperian_checkpoint.records,$1::jsonb)',[JSON.stringify(raw)]);
  await db.query('UPDATE imperian_checkpoint.streams SET revision=$2,receipt_hash=$3,floor_sequence=$4,floor_hash=$5,frontiers=$6::jsonb WHERE stream_id=$1',
   [stream,revision,last.hash,saved.floor.sequence,saved.floor.hash,JSON.stringify(saved.frontiers)]);}
 const fake={read:async()=>({...saved,records:saved.records.map((r,i)=>i? r:{...r,text:r.text+' '})})};await assert.rejects(a.readCustody(context({custody:fake})));
});
test('revoked, unknown or shared signing keys cannot issue checkpoints',async()=>{
 for(const modified of [t=>{t.issuer.keys.k1.status='REVOKED';},t=>{t.sources.XMR.keys.k1.status='REVOKED';},t=>{t.sources.XMR.keys.k1.public_key=t.issuer.keys.k1.public_key;},t=>{t.issuer.active_key_id='unknown';}]){
  const t=copy(trust);modified(t);await assert.rejects(begin({trust:t}));
 }
 const req=await begin(),before=await a.readCustody(context());const wrong=crypto.generateKeyPairSync('ed25519');
 await assert.rejects(finish(req,reports(req),{sign:async bytes=>crypto.sign(null,bytes,wrong.privateKey).toString('base64url')}),/CP_CHECKPOINT_SIGNATURE/);
 assert.deepEqual((await a.readCustody(context())).head,before.head);
});
test('explicit issuer key rotation preserves retired history and signs only with the new active key',async()=>{
 const old=trust.issuer.keys.k1;pairs.issuer.k2=crypto.generateKeyPairSync('ed25519');trust.issuer.keys.k1.status='RETIRED';
 trust.issuer.keys.k2={...old,status:'ACTIVE',public_key:pairs.issuer.k2.publicKey.export({type:'spki',format:'pem'})};trust.issuer.active_key_id='k2';
 const r=await issue();assert.equal(r.signed.checkpoint.key_id,'k2');assert.ok((await a.readCustody(context())).decoded.length>1);
});
test('requester, issuer, reader and auth roles cannot edit floors or cross privilege boundaries',async()=>{
 const heads=(await custody.read()).head;
 for(const role of ['checkpoint_requester','checkpoint_issuer','checkpoint_reader','imperian_auth_runtime']){
  for(const sql of ['UPDATE imperian_checkpoint.streams SET floor_sequence=0','DELETE FROM imperian_checkpoint.records','DELETE FROM imperian_checkpoint.requests',
   'TRUNCATE imperian_checkpoint.records','CREATE TABLE imperian_checkpoint.forbidden(x int)','SET ROLE postgres'])await assert.rejects(db.as(role).query(sql),e=>e.code==='42501');
 }
 await assert.rejects(db.as('checkpoint_requester').query('SELECT * FROM imperian_checkpoint.commit_issue($1,$2,$3,$4,$5)',[stream,epoch,heads.revision,heads.hash,'{}']),e=>e.code==='42501');
 await assert.rejects(db.as('checkpoint_reader').query('SELECT * FROM imperian_checkpoint.mint_request($1,$2,$3,$4,$5)',[stream,epoch,heads.revision,heads.hash,'f'.repeat(64)]),e=>e.code==='42501');
 assert.equal((await db.query(`SELECT 1 FROM information_schema.role_table_grants WHERE table_schema='imperian_checkpoint' AND grantee IN ('PUBLIC','checkpoint_requester','checkpoint_issuer','checkpoint_reader','imperian_auth_runtime')`)).rows.length,0);
 for(const [role,expected] of [['checkpoint_requester',['mint_request']],['checkpoint_issuer',['commit_issue']],['checkpoint_reader',['read_head','read_records','read_request']]]){
  const flags=(await db.as(role).query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
  for(const v of Object.values(flags))assert.equal(v,false);
  assert.equal((await db.as(role).query('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)')).rows.length,0);
  const grants=(await db.as(role).query(`SELECT routine_name FROM information_schema.role_routine_grants WHERE specific_schema='imperian_checkpoint' AND grantee=current_user`)).rows.map(r=>r.routine_name).sort();assert.deepEqual(grants,expected);
 }
 assert.equal((await db.query(`SELECT 1 FROM information_schema.routine_privileges WHERE specific_schema='imperian_checkpoint' AND grantee='PUBLIC'`)).rows.length,0);
 const procs=(await db.query(`SELECT p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='imperian_checkpoint'`)).rows;
 assert.equal(procs.length,5);for(const p of procs){assert.equal(p.prosecdef,true);assert.deepEqual(p.proconfig,['search_path=pg_catalog']);}
});
test('expired durable requests and superseded checkpoints cannot be revived',async()=>{
 const req=await begin();await db.query(`UPDATE imperian_checkpoint.requests SET expires_at=clock_timestamp()-interval '1 second' WHERE nonce=$1`,[req.request_nonce]);
 await assert.rejects(finish(req),/CP_REQUEST_EXPIRED/);const old=await begin();await finish(old);await issue();
 await assert.rejects(a.resolveCheckpoint(context({request_nonce:old.request_nonce})),/CP_CHECKPOINT_SUPERSEDED/);
});
test('PostgreSQL concurrent issuers commit one custody revision and consume only its request',async t=>{
 if(!db.real){t.skip('Requires proposed PostgreSQL checkpoint custody CI job');return;}
 const first=await begin(),second=await begin(),snapshot=await jr.read(),base={...anchor},before=(await custody.read()).records.length;
 const results=await Promise.allSettled([first,second].map((r,i)=>a.issueCheckpoint(context({custody:makeCustody('race'+i),anchor:base,
  journalReader:{read:async()=>snapshot},request_nonce:r.request_nonce,source_reports:reports(r),sign}))));
 const good=results.filter(r=>r.status==='fulfilled');assert.equal(good.length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);anchor=good[0].value.receipt;
 assert.equal((await a.readCustody(context())).records.length,before+1);
 const states=[];for(const r of [first,second])states.push(await custody.requestState(r.request_nonce));assert.equal(states.filter(r=>r.consumed_revision!==null).length,1);
});
