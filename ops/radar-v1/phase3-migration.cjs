#!/usr/bin/env node
'use strict';
// Phase 3 only. Default is read-only. Apply is restricted to the existing
// production scanner job, under its qualified single-writer concurrency group.
// Never invoke this as a separate competing job or from a local shell in apply mode.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual: equal} = require('node:util');
const vm = require('node:vm');
const fs = require('node:fs');
const REPO = '5pillars5/tkempire';
const BASE = '34328e7b6a215b23b424124331462870966ca59e';
const MERGE = '219dd031af5f36cca6a8552ccb938821dbd5f542';
const HISTORY = 'data/radar-v1/history';
const PENDING = 'data/radar-v1/pending.json';
const WORKFLOW = '.github/workflows/eai-setup-alerts.yml';
const RUNNER = 'ops/radar-v1/phase3-migration.cjs';
const LOOP = 'ops/eai-setup-alerts-v1/loop.js';
const PINS = {
  'ops/radar-v1/outcome-integrity.js': 'a9123d6e780185b08a54f4a9de21cfb68a357cef',
  'ops/radar-v1/watch.js': '854a2903692f9e4662160e333057a450a48a921e',
  [WORKFLOW]: '3ac9e5988b099a892589871da4b8d55a2d625a11',
  [LOOP]: '18d3f16c865ad977dff3b4f9ac47d120a01952d2'
};
const fail = m => {throw Error(m);};
const clone = x => JSON.parse(JSON.stringify(x));
const blob = b => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const sorted = a => [...a].sort();
const same = (a,b,m) => assert.ok(equal(a,b),m);
const noOutcome = ({after24h,...rest}) => rest;
const noStatus = ({status,...rest}) => rest;
const isStamp = s => typeof s === 'string' && Number.isFinite(Date.parse(s));
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const apiRoot = 'https://api.github.com';
const JOB_MS=58*60000, STEP_MS=180000, CLEANUP_MS=30000, REQUEST_MS=8000, BATCH=6;
let deadline=Infinity;
function computeDeadline(entered,started) {
  assert.ok(Number.isFinite(entered)&&Number.isFinite(started)&&started<=entered,'INVALID_SCAN_JOB_START');
  return Math.min(entered+STEP_MS-CLEANUP_MS,started+JOB_MS-CLEANUP_MS);
}
function requireBudget(end,needed,now=Date.now()) {
  assert.ok(Number.isFinite(end)&&Number.isFinite(needed)&&needed>0&&end-now>=needed,'INSUFFICIENT_MIGRATION_TIME_NO_WRITE');
  return end-now;
}
function readbackReserve(fileCount) {
  assert.ok(Number.isInteger(fileCount)&&fileCount>0,'INVALID_ARCHIVE_FILE_COUNT');
  // Mutation, commit metadata, fresh listing, bounded batches of every file,
  // pending index, plus slack. Stop before submitting a mutation if not enough.
  return (Math.ceil(fileCount/BATCH)+5)*REQUEST_MS+15000;
}
async function guardedMutation({end,fileCount,send,now=Date.now,log=console.log}) {
  requireBudget(end,readbackReserve(fileCount),now());
  log('RADAR_PHASE3_COMMIT_SUBMITTING_NO_AUTOMATIC_RETRY');
  try { return await send(); }
  catch(e) { throw Error('COMMIT_RESULT_UNKNOWN_VERIFY_MAIN_NO_RETRY: '+String(e.message||e)); }
}
async function api(path, body) {
  const headers = {Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'tkempire-radar-phase3'};
  if(token) headers.Authorization = 'Bearer '+token;
  if(body !== undefined) headers['Content-Type']='application/json';
  const remaining=deadline-Date.now();
  if(remaining<=0) fail('MIGRATION_DEADLINE_EXCEEDED_NO_RETRY');
  const timeout=Math.max(1,Math.floor(Math.min(REQUEST_MS,remaining)));
  const res = await fetch(apiRoot+path,{method:body===undefined?'GET':'POST',redirect:'error',headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
  if(!res.ok) fail(`GITHUB_HTTP_${res.status}: ${path}`);
  return res.json();
}
const rest = path => api('/repos/'+REPO+path);
const enc = path => path.split('/').map(encodeURIComponent).join('/');
async function fileAt(path,ref,expected) {
  const x=await rest('/contents/'+enc(path)+'?ref='+encodeURIComponent(ref));
  assert.equal(x.type,'file',`NOT_FILE ${path}`);
  assert.equal(x.encoding,'base64',`UNSUPPORTED_ENCODING ${path}`);
  const bytes=Buffer.from(x.content,'base64');
  assert.equal(blob(bytes),x.sha,`BLOB_READBACK_MISMATCH ${path}`);
  if(expected) assert.equal(x.sha,expected,`PIN_MISMATCH ${path}`);
  return {path,sha:x.sha,bytes};
}
async function archiveAt(ref) {
  const list=await rest('/contents/'+enc(HISTORY)+'?ref='+encodeURIComponent(ref));
  assert.ok(Array.isArray(list)&&list.length<1000,'ARCHIVE_LIST_INCOMPLETE');
  for(const x of list) assert.ok(x.type==='file'&&/^\d{4}-\d{2}-\d{2}\.json$/.test(x.name),'UNEXPECTED_ARCHIVE_ENTRY');
  const out={};
  list.sort((a,b)=>a.path.localeCompare(b.path));
  for(let i=0;i<list.length;i+=BATCH) {
    const files=await Promise.all(list.slice(i,i+BATCH).map(x=>fileAt(x.path,ref,x.sha)));
    for(const f of files) out[f.path]={...f,doc:JSON.parse(f.bytes.toString('utf8'))};
  }
  return out;
}
async function head() {return (await rest('/branches/main')).commit.sha;}
function loadQualified(bytes) {
  assert.equal(blob(bytes),PINS['ops/radar-v1/outcome-integrity.js'],'OUTCOME_MODULE_PIN_MISMATCH');
  const sandbox={module:{exports:{}}};
  vm.runInNewContext(bytes.toString('utf8'),sandbox,{filename:'qualified-outcome-integrity.js',timeout:2000});
  const O=sandbox.module.exports;
  for(const k of ['classification','migrate','summary']) assert.equal(typeof O[k],'function');
  return O;
}
function inspectArchive(archive) {
  const all=new Map();
  for(const [path,f] of Object.entries(archive)) {
    const day=path.slice(-15,-5);
    assert.equal(f.doc.day,day,`DAY_MISMATCH ${path}`);
    assert.equal(f.doc.source,'TK_EMPIRE_RADAR',`SOURCE_MISMATCH ${path}`);
    assert.ok(Array.isArray(f.doc.alerts)&&Array.isArray(f.doc.sent),`BAD_ARCHIVE ${path}`);
    for(const row of f.doc.alerts) {
      assert.ok(typeof row.tx==='string'&&row.tx.length,`MISSING_TX ${path}`);
      assert.ok(!all.has(row.tx),`DUPLICATE_TX ${row.tx}`);
      all.set(row.tx,{path,row});
    }
  }
  return all;
}
function compareBaseline(base,current,O) {
  const before=inspectArchive(base), after=inspectArchive(current);
  assert.equal(Object.keys(base).length,24,'BASELINE_FILE_COUNT');
  assert.equal(before.size,103,'BASELINE_TRADE_COUNT');
  let obs=0;
  for(const [path,f] of Object.entries(base)) {
    assert.ok(current[path],`BASELINE_FILE_LOST ${path}`);
    for(const sent of f.doc.sent) assert.ok(current[path].doc.sent.includes(sent),`SENT_RECORD_LOST ${path}`);
  }
  for(const [tx,{path,row}] of before) {
    const x=after.get(tx);
    assert.ok(x&&x.path===path,`BASELINE_TRADE_MISSING_OR_MOVED ${tx}`);
    same(noOutcome(row),noOutcome(x.row),`BASELINE_TRADE_FIELDS_CHANGED ${tx}`);
    if(row.after24h!=null) {
      obs++;
      assert.ok(x.row.after24h,`BASELINE_OBSERVATION_LOST ${tx}`);
      if(!equal(row.after24h,x.row.after24h)) {
        same(noStatus(row.after24h),noStatus(x.row.after24h),`BASELINE_OBSERVATION_MEASUREMENT_CHANGED ${tx}`);
        assert.ok(['unverified_legacy','out_of_window','unverified'].includes(O.classification(row)),`UNEXPECTED_STATUS_CHANGE ${tx}`);
        assert.equal(x.row.after24h.status,O.classification(row),`BAD_ADDED_STATUS ${tx}`);
      }
    }
  }
  assert.equal(obs,21,'BASELINE_OBSERVATION_COUNT');
  return {files:Object.keys(base).length,records:before.size,observations:obs};
}
function pendingDays(archive,discoveryOnly=false) {
  return sorted(Object.values(archive).filter(f=>f.doc.alerts.some(r=>r.after24h==null&&(!discoveryOnly||isStamp(r.seen_at)))).map(f=>f.doc.day));
}
function classifyCounts(archive,O) {
  const counts={};
  for(const f of Object.values(archive)) for(const a of f.doc.alerts) {const k=O.classification(a);counts[k]=(counts[k]||0)+1;}
  return counts;
}
function planMigration(base,current,pending,O,asOf) {
  const baseline=compareBaseline(base,current,O);
  const existingDays=pendingDays(current), trackedDays=pendingDays(current,true);
  assert.equal(pending.doc.source,'TK_EMPIRE_RADAR','PENDING_SOURCE');
  assert.ok(Array.isArray(pending.doc.days),'PENDING_NOT_ARRAY');
  same(pending.doc.days,sorted(new Set(pending.doc.days)),'PENDING_NOT_SORTED_UNIQUE');
  for(const d of trackedDays) assert.ok(pending.doc.days.includes(d),`DISCOVERY_PENDING_DAY_NOT_INDEXED ${d}`);
  for(const d of pending.doc.days) assert.ok(existingDays.includes(d),`STALE_PENDING_INDEX_DAY ${d}`);
  const next={}, changes=[], reasons={};
  let tags=0,closed=0,changedRows=0;
  for(const [path,f] of Object.entries(current)) {
    const doc=clone(f.doc);
    doc.alerts=doc.alerts.map(a=>{
      const b=clone(O.migrate(clone(a),asOf));
      same(noOutcome(a),noOutcome(b),`MIGRATION_TRADE_CHANGE ${a.tx}`);
      if(a.after24h!=null) {
        assert.ok(b.after24h,`MIGRATION_REMOVED_OBSERVATION ${a.tx}`);
        same(noStatus(a.after24h),noStatus(b.after24h),`MIGRATION_MEASUREMENT_CHANGE ${a.tx}`);
      }
      if(!equal(a,b)) {
        changedRows++;
        if(a.after24h==null) {
          assert.equal(b.after24h.status,'unavailable','MIGRATION_MUST_NOT_INVENT_OBSERVATION');
          closed++; reasons[b.after24h.reason]=(reasons[b.after24h.reason]||0)+1;
        } else {tags++; assert.equal(b.after24h.status,O.classification(a),'MIGRATION_WRONG_TAG');}
      }
      same(b,clone(O.migrate(clone(b),asOf)),`MIGRATION_NOT_IDEMPOTENT ${a.tx}`);
      if(b.after24h?.status==='verified_24h') assert.equal(O.classification(b),'verified_24h',`INVALID_VERIFIED_SAMPLE ${b.tx}`);
      return b;
    });
    if(!equal(doc,f.doc)) {
      doc.updated_at=new Date(asOf).toISOString();
      changes.push({path,bytes:Buffer.from(JSON.stringify(doc,null,2)+'\n')});
    }
    next[path]={...f,doc};
  }
  const days=pendingDays(next);
  const pendingNext=clone(pending.doc);
  if(!equal(days,pendingNext.days)) {
    pendingNext.days=days;pendingNext.updated_at=new Date(asOf).toISOString();
    changes.push({path:PENDING,bytes:Buffer.from(JSON.stringify(pendingNext,null,2)+'\n')});
  }
  same(pendingNext.days,pendingDays(next),'FINAL_PENDING_MISMATCH');
  compareBaseline(base,next,O);
  same([...inspectArchive(current).keys()].sort(),[...inspectArchive(next).keys()].sort(),'TRADE_SET_CHANGED');
  const before=classifyCounts(current,O),after=classifyCounts(next,O);
  assert.equal(before.verified_24h||0,after.verified_24h||0,'VERIFIED_COUNT_CHANGED');
  return {baseline,next,pendingNext,changes,before,after,changedRows,tags,closed,reasons,days};
}
function assertApproval(env, own=blob(fs.readFileSync(__filename))) {
  assert.equal(env.GITHUB_RUN_ATTEMPT,'1','NOT_FIRST_ATTEMPT');
  assert.match(env.GITHUB_RUN_ID||'',/^[1-9]\d*$/,'MISSING_RUN_ID');
  assert.match(env.GITHUB_RUN_NUMBER||'',/^[1-9]\d*$/,'MISSING_RUN_NUMBER');
  assert.equal(env.RADAR_PHASE3_APPROVED_RUN_NUMBER,env.GITHUB_RUN_NUMBER,'RUN_NOT_EXPLICITLY_APPROVED');
  assert.match(env.RADAR_PHASE3_APPROVED_RUNNER_BLOB||'',/^[a-f0-9]{40}$/,'MISSING_APPROVED_RUNNER_BLOB');
  assert.equal(env.RADAR_PHASE3_APPROVED_RUNNER_BLOB,own,'RUNNER_NOT_EXPLICITLY_APPROVED');
}
async function assertWriter(entered) {
  assertApproval(process.env);
  assert.equal(process.env.GITHUB_ACTIONS,'true','APPLY_REQUIRES_GITHUB_ACTIONS');
  assert.equal(process.env.GITHUB_REPOSITORY,REPO,'WRONG_REPOSITORY');
  assert.equal(process.env.GITHUB_REF,'refs/heads/main','WRONG_REF');
  assert.equal(process.env.GITHUB_JOB,'scan','NOT_EXISTING_SCAN_JOB');
  assert.equal(process.env.GITHUB_WORKFLOW_REF,`${REPO}/${WORKFLOW}@refs/heads/main`,'WRONG_WORKFLOW');
  assert.ok(token,'MISSING_JOB_TOKEN');
  assert.match(process.env.GITHUB_RUN_ID||'',/^\d+$/,'MISSING_RUN_ID');
  const run=await rest('/actions/runs/'+process.env.GITHUB_RUN_ID);
  assert.equal(String(run.id),process.env.GITHUB_RUN_ID,'RUN_ID_MISMATCH');
  assert.equal(run.run_attempt,1,'RUN_ATTEMPT_MISMATCH');
  assert.equal(String(run.run_number),process.env.GITHUB_RUN_NUMBER,'RUN_NUMBER_MISMATCH');
  assert.equal(run.status,'in_progress','RUN_NOT_IN_PROGRESS');
  assert.equal(run.head_branch,'main','RUN_NOT_MAIN');
  assert.equal(run.head_sha,process.env.GITHUB_SHA,'RUN_HEAD_MISMATCH');
  assert.ok(['schedule','workflow_dispatch'].includes(run.event)&&run.event===process.env.GITHUB_EVENT_NAME,'NOT_NATURAL_HEARTBEAT_EVENT');
  const jobs=await rest('/actions/runs/'+process.env.GITHUB_RUN_ID+'/attempts/1/jobs?per_page=100');
  const active=(jobs.jobs||[]).filter(j=>j.name==='scan'&&j.status==='in_progress');
  assert.equal(active.length,1,'SCAN_JOB_NOT_UNIQUELY_RUNNING');
  assert.ok(typeof active[0].started_at==='string','SCAN_JOB_START_UNKNOWN');
  deadline=Math.min(deadline,computeDeadline(entered,Date.parse(active[0].started_at)));
  const workflow=await fileAt(WORKFLOW,run.head_sha,PINS[WORKFLOW]);
  const own=blob(fs.readFileSync(__filename));
  await fileAt(RUNNER,run.head_sha,own);
  await fileAt(LOOP,run.head_sha,PINS[LOOP]);
  assert.match(workflow.bytes.toString('utf8'),/concurrency:\s*\n\s*group: eai-setup-alerts-singlewriter\s*\n\s*cancel-in-progress: false/,'WRITER_LOCK_DEFINITION_MISMATCH');
}
async function main() {
  const args=process.argv.slice(2), apply=args.includes('--apply');
  assert.ok(args.every(x=>x==='--apply'||x==='--dry-run'),'UNKNOWN_ARGUMENT');
  assert.ok(!(args.includes('--apply')&&args.includes('--dry-run')),'CONFLICTING_MODES');
  const entered=Date.now();
  if(apply) {
    deadline=entered+STEP_MS-CLEANUP_MS;
    await assertWriter(entered);
    const remaining=requireBudget(deadline,120000);
    console.log('RADAR_PHASE3_TIME_BUDGET_MS='+remaining);
  }
  const parent=await head(), asOf=Date.now();
  const ancestry=await rest('/compare/'+MERGE+'...'+parent);
  assert.ok(['ahead','identical'].includes(ancestry.status)&&ancestry.merge_base_commit?.sha===MERGE,'UNQUALIFIED_ANCESTRY');
  const pins={};let O;
  for(const [path,sha] of Object.entries(PINS)) {
    const f=await fileAt(path,parent,sha);pins[path]=f.sha;
    if(path.endsWith('outcome-integrity.js')) O=loadQualified(f.bytes);
  }
  if(apply) pins[RUNNER]=(await fileAt(RUNNER,parent,blob(fs.readFileSync(__filename)))).sha;
  const base=await archiveAt(BASE),current=await archiveAt(parent);
  const p=await fileAt(PENDING,parent);p.doc=JSON.parse(p.bytes.toString('utf8'));
  const manifest={parent,baseline:BASE,qualifiedMerge:MERGE,asOf:new Date(asOf).toISOString(),pins,archive:Object.fromEntries(Object.entries(current).map(([path,f])=>[path,f.sha])),pending:p.sha};
  const result=planMigration(base,current,p,O,asOf);
  console.log(JSON.stringify({mode:apply?'APPLY':'DRY_RUN',manifest,manifest_sha256:digest(manifest),baseline:result.baseline,before:result.before,after:result.after,changedRows:result.changedRows,tagged:result.tags,closed:result.closed,reasons:result.reasons,pendingDays:result.days,files:result.changes.map(f=>({path:f.path,newBlob:blob(f.bytes)})),idempotent:true},null,2));
  if(!apply) return console.log('RADAR_PHASE3_DRY_RUN_PASS_NO_WRITE');
  await assertWriter(entered);
  assert.equal(await head(),parent,'MAIN_ADVANCED_ABORT_REFRESH_REQUIRED');
  if(!result.changes.length) return console.log('RADAR_PHASE3_ALREADY_MIGRATED_NO_WRITE');
  const query=`mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url}}}`;
  const variables={input:{branch:{repositoryNameWithOwner:REPO,branchName:'main'},expectedHeadOid:parent,message:{headline:'Radar: migrate legacy outcome integrity (Phase 3)',body:'Manifest SHA-256: '+digest(manifest)+'\nQualified outcome module: '+PINS['ops/radar-v1/outcome-integrity.js']},fileChanges:{additions:result.changes.map(f=>({path:f.path,contents:f.bytes.toString('base64')}))}}};
  // The server-side expectedHeadOid is the atomic compare-and-swap. No force push.
  const response=await guardedMutation({end:deadline,fileCount:Object.keys(current).length,send:()=>api('/graphql',{query,variables})});
  if(response.errors?.length) fail('ATOMIC_COMMIT_REJECTED '+response.errors.map(e=>e.message).join('; '));
  const commit=response.data?.createCommitOnBranch?.commit;
  assert.match(commit?.oid||'',/^[a-f0-9]{40}$/,'NO_COMMIT_OID');
  console.log('COMMIT_ACCEPTED '+commit.oid+' '+commit.url);
  // Separate reads, pinned to the new commit. Never retry a production write on readback failure.
  const commitInfo=await rest('/commits/'+commit.oid);
  same(commitInfo.parents.map(x=>x.sha),[parent],'COMMIT_PARENT_MISMATCH');
  same(sorted(commitInfo.files.map(x=>x.filename)),sorted(result.changes.map(x=>x.path)),'COMMIT_FILE_SCOPE_MISMATCH');
  const observed=await archiveAt(commit.oid);
  const pendingObserved=await fileAt(PENDING,commit.oid);
  pendingObserved.doc=JSON.parse(pendingObserved.bytes.toString('utf8'));
  same(sorted(Object.keys(observed)),sorted(Object.keys(current)),'READBACK_FILE_SET_CHANGED');
  for(const [path,f] of Object.entries(observed)) same(f.doc,result.next[path].doc,'READBACK_ARCHIVE_MISMATCH '+path);
  same(pendingObserved.doc,result.pendingNext,'READBACK_PENDING_MISMATCH');
  for(const f of result.changes) assert.equal((f.path===PENDING?pendingObserved:observed[f.path]).sha,blob(f.bytes),'READBACK_BLOB_MISMATCH '+f.path);
  const repeat=planMigration(base,observed,pendingObserved,O,asOf);
  assert.equal(repeat.changes.length,0,'READBACK_NOT_IDEMPOTENT');
  console.log(JSON.stringify({status:'RADAR_PHASE3_COMMIT_VERIFIED',commit:commit.oid,parent,baseline:repeat.baseline,counts:repeat.before,pendingDays:repeat.days,idempotent:true},null,2));
}
module.exports={planMigration,inspectArchive,compareBaseline,loadQualified,blob,assertApproval,computeDeadline,requireBudget,readbackReserve,guardedMutation};
if(require.main===module) main().catch(e=>{console.error('RADAR_PHASE3_ABORT',e.message);process.exitCode=1;});