'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const j=require('../lib/imperian-reconciliation-journal'),{openJournalDb,testUrl}=require('./helpers/imperian-journal-db');
const uuid=()=>crypto.randomUUID(),nonce=()=>crypto.randomBytes(32).toString('hex');
let db,stream,epoch,writer,reader;
const keys=crypto.generateKeyPairSync('ed25519'),pem=keys.publicKey.export({type:'spki',format:'pem'});
const copy=x=>structuredClone(x),at=()=>new Date(Date.now()-1000).toISOString();
function event(fields={}){return {schema_version:'1',event_id:uuid(),source:'XMR',source_event_id:uuid(),
 kind:'SETTLEMENT_AUTHORIZED',occurred_at:at(),payload:{expected_atomic:'900719925474099300001',confirmed_atomic:'900719925474099300002'},...fields};}
function bundle(events){let hash=j.ZERO;const entries=events.map((e,i)=>{
 const text=j.eventText(e),sequence=String(i+1),previous_hash=hash;hash=j.entryHash(stream,epoch,sequence,hash,text);
 return {sequence,previous_hash,hash,text};});return {stream_id:stream,epoch,head:{sequence:String(entries.length),hash},entries};}
function policy(b){return {stream_id:stream,epoch,issuer_id:'ci-independent-reconciler',key_id:'ci-ed25519-1',public_key:pem,
 request_nonce:nonce(),coverage:{PRICING:'decision-cutoff:12',USDC_POLYGON:'polygon-finalized-cutoff:1234',XMR:'moneropay-cutoff:99',MEMBERSHIP:'operator-revocation-cutoff:18'},
 minimum:{sequence:'0',hash:j.ZERO},now_ms:Date.now(),max_entries:1000,max_bytes:1048576};}
function sign(b,p,overrides={}){
 const counts=Object.fromEntries(j.SOURCES.map(s=>[s,'0']));for(const row of b.entries){const e=JSON.parse(row.text);counts[e.source]=(BigInt(counts[e.source])+1n).toString();}
 const checkpoint={schema_version:'1',stream_id:stream,epoch,issuer_id:p.issuer_id,key_id:p.key_id,request_nonce:p.request_nonce,
  issued_at:new Date(p.now_ms-1000).toISOString(),expires_at:new Date(p.now_ms+60000).toISOString(),head:copy(b.head),coverage:copy(p.coverage),event_counts:counts,...overrides};
 return {checkpoint,signature:crypto.sign(null,Buffer.from('IMPERIAN_CHECKPOINT_V1\n'+j.canonical(checkpoint)),keys.privateKey).toString('base64url')};
}
before(async()=>{db=await openJournalDb();stream=uuid();epoch=uuid();await db.seed(stream,epoch);
 writer=new j.PgReconciliationJournal(db.as('journal_writer'),stream,epoch);reader=new j.PgReconciliationJournal(db.as('journal_reader'),stream,epoch);});
after(async()=>{if(db)await db.close();});
test('fixture refuses non-CI or non-loopback journal targets before connecting',()=>{
 const old=process.env.CI;try{delete process.env.CI;assert.throws(()=>testUrl('postgres://localhost:5432/imperian_journal_test'));
  process.env.CI='true';for(const value of ['postgres://remote:5432/imperian_journal_test','postgres://localhost:5432/live',
   'postgres://localhost:5433/imperian_journal_test','postgres://localhost:5432/imperian_journal_test?host=remote'])assert.throws(()=>testUrl(value));
 }finally{if(old===undefined)delete process.env.CI;else process.env.CI=old;}
});
test('lossless canonical records reject JS numbers, undefined, holes, unsafe keys and invalid Unicode',()=>{
 for(const payload of [{amount:9007199254740992},{amount:1},{amount:1.1},{value:undefined},{date:new Date()},
  {array:Array(1)},JSON.parse('{"__proto__":"bad"}'),{bad:'\ud800'},{bad:'\u0000'}])assert.throws(()=>j.eventText(event({payload})));
 const text=j.eventText(event({payload:{z:'900719925474099300002',a:'研究'}}));assert.match(text,/900719925474099300002/);
 assert.throws(()=>j.eventText({...event(),complete:true}));
});
test('SQL append matches Node SHA-256, preserves exact atomic strings and survives durable reopen',async()=>{
 const e=event();e.payload.memo='研究🚀';const head=await writer.append({sequence:'0',hash:j.ZERO},e),b=await reader.read();
 assert.deepEqual(head,b.head);assert.equal(b.entries[0].hash,j.entryHash(stream,epoch,'1',j.ZERO,j.eventText(e)));
 await db.reopen();assert.deepEqual(await reader.read(),b);
 const p=policy(b);const result=j.verifyCompleteJournal(b,sign(b,p),p);
 assert.equal(result.status,'VERIFIED_JOURNAL_ONLY');assert.equal(result.events[0].payload.confirmed_atomic,'900719925474099300002');
});
test('stale append, event-id replay and source-event replay roll back without moving head',async()=>{
 const b=await reader.read(),existing=JSON.parse(b.entries[0].text);
 await assert.rejects(writer.append({sequence:'0',hash:j.ZERO},event()),/JOURNAL_HEAD_MOVED/);
 await assert.rejects(db.as('journal_writer').query('SELECT * FROM imperian_journal.append_event($1::uuid,NULL,NULL,$2,$3)',
  [stream,b.head.hash,j.eventText(event())]),/JOURNAL_HEAD_MOVED/);
 await assert.rejects(writer.append(b.head,existing),e=>e.code==='23505');
 await assert.rejects(writer.append(b.head,{...existing,event_id:uuid()}),e=>e.code==='23505');assert.deepEqual(await reader.read(),b);
});
test('fresh signed checkpoint verifies a complete mixed-source history without authorizing access',()=>{
 const b=bundle([event({source:'PRICING',kind:'PRICE_APPROVED'}),event(),event({source:'USDC_POLYGON'}),
  event({source:'MEMBERSHIP',kind:'CREDIT_COMMITTED'}),event({source:'MEMBERSHIP',kind:'MEMBERSHIP_REVOKED'})]);
 const p=policy(b),r=j.verifyCompleteJournal(b,sign(b,p),p);assert.equal(r.status,'VERIFIED_JOURNAL_ONLY');assert.equal(r.events.length,5);
 assert.equal(r.entitlement,undefined);assert.equal(r.activate,undefined);
});
test('missing, reordered, duplicated or extra entries and altered payloads fail completeness',()=>{
 const b=bundle([event(),event(),event()]),p=policy(b),s=sign(b,p);
 for(const mutate of [x=>x.entries.splice(1,1),x=>x.entries.pop(),x=>x.entries.reverse(),x=>x.entries.push(copy(x.entries[0])),
  x=>{x.entries[1].sequence='9';},x=>{x.entries[1].previous_hash=j.ZERO;},x=>{x.entries[1].text=x.entries[1].text.replace('900719925474099300001','900719925474099300000');}]){
  const bad=copy(b);mutate(bad);assert.throws(()=>j.verifyCompleteJournal(bad,s,p));
 }
});
test('signature, pinned issuer/key, stream, epoch and fresh request challenge are mandatory',()=>{
 const b=bundle([event()]),p=policy(b),s=sign(b,p);
 for(const [key,value] of [['issuer_id','other'],['key_id','other'],['request_nonce',nonce()],['stream_id',uuid()],['epoch',uuid()]]){
  const bad=copy(s);bad.checkpoint[key]=value;assert.throws(()=>j.verifyCompleteJournal(b,bad,p));
 }
 const wrong=crypto.generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'});
 assert.throws(()=>j.verifyCompleteJournal(b,s,{...p,public_key:wrong}));
 assert.throws(()=>j.verifyCompleteJournal(b,{...s,signature:'a'.repeat(86)},p));
 assert.throws(()=>j.verifyCompleteJournal(b,s,{...p,request_nonce:nonce()}));
});
test('expired, stale, future-dated and overlong signed checkpoints are rejected',()=>{
 const b=bundle([event()]),p=policy(b);
 for(const fields of [{issued_at:new Date(p.now_ms-180000).toISOString(),expires_at:new Date(p.now_ms+10000).toISOString()},
  {expires_at:new Date(p.now_ms-1).toISOString()},{issued_at:new Date(p.now_ms+31000).toISOString()},
  {expires_at:new Date(p.now_ms+180000).toISOString()}])assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p,fields),p));
});
test('all independently required source cutoffs and signed source counts must match',()=>{
 const b=bundle([event()]),p=policy(b),s=sign(b,p);
 for(const source of j.SOURCES){const coverage=copy(p.coverage);coverage[source]='older';
  assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p,{coverage}),p));
  delete coverage[source];assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p,{coverage}),p));
 }
 const counts=copy(s.checkpoint.event_counts);counts.XMR='2';assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p,{event_counts:counts}),p));
});
test('trusted monotonic floor rejects joint journal/checkpoint rollback and divergent history',()=>{
 const first=event(),b=bundle([first,event()]),p=policy(b);p.minimum=copy(b.head);
 const old=bundle([first]);assert.throws(()=>j.verifyCompleteJournal(old,sign(old,p),p));
 const fork=bundle([event(),event(),event()]);assert.throws(()=>j.verifyCompleteJournal(fork,sign(fork,p),p));
 const extended=bundle([first,JSON.parse(b.entries[1].text),event()]);assert.equal(j.verifyCompleteJournal(extended,sign(extended,p),p).status,'VERIFIED_JOURNAL_ONLY');
});
test('a still-valid signed prefix cannot hide a newer observed journal head',()=>{
 const first=event(),old=bundle([first]),current=bundle([first,event()]),p=policy(current);
 assert.throws(()=>j.verifyCompleteJournal(current,sign(old,p),p));
});
test('valid signatures do not excuse duplicate identities, invalid source/kind or noncanonical records',()=>{
 const e=event(),duplicate=bundle([e,e]),p=policy(duplicate);assert.throws(()=>j.verifyCompleteJournal(duplicate,sign(duplicate,p),p));
 const sameSource=bundle([e,{...e,event_id:uuid()}]);assert.throws(()=>j.verifyCompleteJournal(sameSource,sign(sameSource,p),p));
 assert.throws(()=>j.eventText(event({kind:'PRICE_APPROVED'})));
 const b=bundle([e]);b.entries[0].text=' '+b.entries[0].text;
 b.entries[0].hash=j.entryHash(stream,epoch,'1',j.ZERO,b.entries[0].text);b.head.hash=b.entries[0].hash;
 assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p),p));
});
test('sequence, empty genesis, resource bounds and rollback errors fail closed',async()=>{
 const empty=bundle([]),p=policy(empty);assert.equal(j.verifyCompleteJournal(empty,sign(empty,p),p).events.length,0);
 const b=bundle([event()]);assert.throws(()=>j.verifyCompleteJournal(b,sign(b,p),{...p,max_bytes:1}));
 const bad=sign(b,p,{head:{sequence:'01',hash:b.head.hash}});assert.throws(()=>j.verifyCompleteJournal(b,bad,p));
 await assert.rejects(reader.read(1,1));
 const calls=[],failed=new j.PgReconciliationJournal({query:async sql=>{calls.push(sql);if(sql.startsWith('SELECT'))throw Error('DB_DOWN');return {rows:[]};}},stream,epoch);
 await assert.rejects(failed.read(),/DB_DOWN/);assert.equal(calls.at(-1),'ROLLBACK');
});
test('application roles cannot mutate history, reset heads, change schema or assume owner',async()=>{
 for(const role of ['journal_writer','journal_reader']){
  const r=(await db.as(role).query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls
   FROM pg_roles WHERE rolname=current_user`)).rows[0];for(const value of Object.values(r))assert.equal(value,false);
  assert.equal((await db.as(role).query('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)')).rows.length,0);
 }
 for(const [role,queries] of Object.entries({journal_writer:['DELETE FROM imperian_journal.entries','UPDATE imperian_journal.heads SET sequence=0',
  'TRUNCATE imperian_journal.entries','CREATE TABLE imperian_journal.forbidden (x int)','SET ROLE postgres',`SELECT * FROM imperian_journal.read_head('${stream}')`],
  journal_reader:[`SELECT * FROM imperian_journal.append_event('${stream}','${epoch}',0,'${j.ZERO}','{}')`,'SELECT * FROM imperian_journal.entries'],
  imperian_auth_runtime:[`SELECT * FROM imperian_journal.read_head('${stream}')`]}))for(const sql of queries)
  await assert.rejects(db.as(role).query(sql),e=>e.code==='42501',role+': '+sql);
 const grants=(await db.query(`SELECT 1 FROM information_schema.role_table_grants WHERE table_schema='imperian_journal' AND grantee IN ('PUBLIC','journal_writer','journal_reader','imperian_auth_runtime')`)).rows;
 assert.equal(grants.length,0);
 assert.equal((await db.query(`SELECT 1 FROM information_schema.routine_privileges WHERE specific_schema='imperian_journal' AND grantee='PUBLIC'`)).rows.length,0);
 const functions=(await db.query(`SELECT p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='imperian_journal'`)).rows;
 assert.equal(functions.length,3);for(const r of functions){assert.equal(r.prosecdef,true);assert.deepEqual(r.proconfig,['search_path=pg_catalog']);}
});
test('append acknowledges only after synchronous commit and rejects ambiguous commit errors',async()=>{
 const e=event(),text=j.eventText(e),result={sequence_text:'1',entry_hash_text:j.entryHash(stream,epoch,'1',j.ZERO,text)},calls=[];
 let committed=false;const mock={query:async sql=>{calls.push(sql);if(sql==='COMMIT')committed=true;return {rows:sql.startsWith('SELECT')?[result]:[]};}};
 await new j.PgReconciliationJournal(mock,stream,epoch).append({sequence:'0',hash:j.ZERO},e);
 assert.equal(committed,true);assert.equal(calls[1],'SET LOCAL synchronous_commit=on');assert.equal(calls.at(-1),'COMMIT');
 const failed={query:async sql=>{if(sql==='COMMIT')throw Error('COMMIT_ACK_UNKNOWN');return {rows:sql.startsWith('SELECT')?[result]:[]};}};
 await assert.rejects(new j.PgReconciliationJournal(failed,stream,epoch).append({sequence:'0',hash:j.ZERO},e),/COMMIT_ACK_UNKNOWN/);
});
test('paged snapshot read includes the complete tail and rejects configured entry limits',async()=>{
 const otherStream=uuid(),otherEpoch=uuid();await db.seed(otherStream,otherEpoch);
 const w=new j.PgReconciliationJournal(db.as('journal_writer'),otherStream,otherEpoch),r=new j.PgReconciliationJournal(db.as('journal_reader'),otherStream,otherEpoch);
 let head={sequence:'0',hash:j.ZERO};for(let i=0;i<201;i++)head=await w.append(head,event());
 const b=await r.read();assert.equal(b.entries.length,201);assert.deepEqual(b.head,head);
 const p={...policy(b),stream_id:otherStream,epoch:otherEpoch};
 const s=sign(b,p,{stream_id:otherStream,epoch:otherEpoch});assert.equal(j.verifyCompleteJournal(b,s,p).events.length,201);
 await assert.rejects(r.read(200),/JOURNAL_EPOCH_OR_LIMIT/);
});
test('overlapping operations on the same connected client are refused',async()=>{
 const state=await reader.read(),one=reader.read();await assert.rejects(reader.read(),/JOURNAL_CLIENT_BUSY/);assert.deepEqual(await one,state);
});
test('PostgreSQL independent writers serialize append compare-and-swap without gaps',async t=>{
 if(!db.real){t.skip('Requires proposed PostgreSQL journal CI job');return;}
 const head=(await reader.read()).head,second=new j.PgReconciliationJournal(db.as('journal_writer_second'),stream,epoch);
 const r=await Promise.allSettled([writer.append(head,event()),second.append(head,event())]);
 assert.equal(r.filter(x=>x.status==='fulfilled').length,1);assert.equal(r.filter(x=>x.status==='rejected'&&/JOURNAL_HEAD_MOVED/.test(x.reason.message)).length,1);
 const b=await reader.read(),p=policy(b);assert.equal(j.verifyCompleteJournal(b,sign(b,p),p).status,'VERIFIED_JOURNAL_ONLY');
});
