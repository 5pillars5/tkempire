'use strict';
// Read-only classifier. A narrowly scoped initial release runs verification
// without acquiring or queuing the existing scanner concurrency group.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const HANDOVER='ops/radar-v1/phase3-handover.cjs';
const EXPECTED=new Map([
  ['.github/workflows/eai-setup-alerts.yml','M'],
  ['ops/radar-v1/phase3-migration.cjs','A'],
  [HANDOVER,'A'],
  ['tests/radar-phase3-invocation.test.cjs','A'],
  ['vercel.json','M']
]);
const SHA=/^[0-9a-f]{40}$/;
function parseDiff(raw) {
  if(raw==='')return [];
  const fields=raw.split('\0');
  assert.equal(fields.pop(),'','BAD_GIT_DIFF_TERMINATOR');
  assert.equal(fields.length%2,0,'BAD_GIT_DIFF_FIELDS');
  const rows=[],seen=new Set();
  for(let i=0;i<fields.length;i+=2){
    const [status,path]=fields.slice(i,i+2);
    assert.match(status,/^[AMDTUXB]$/,'UNEXPECTED_DIFF_STATUS');
    assert.ok(path&&!seen.has(path),'INVALID_OR_DUPLICATE_DIFF_PATH');
    seen.add(path);rows.push({status,path});
  }
  return rows;
}
function releaseOnly(rows) {
  // Future ordinary pushes retain normal behavior. Initial introduction
  // MUST be exactly this allowlisted release, or fail closed before scan.
  if(!rows.some(x=>x.path===HANDOVER&&x.status==='A'))return false;
  assert.equal(rows.length,EXPECTED.size,'PHASE3_RELEASE_SCOPE_MISMATCH');
  for(const {path,status} of rows)
    assert.equal(EXPECTED.get(path),status,'PHASE3_RELEASE_SCOPE_MISMATCH '+path);
  return true;
}
function classifyPush({event,head,git}) {
  assert.equal(event.ref,'refs/heads/main','WRONG_PUSH_REF');
  assert.ok(event.forced!==true&&event.deleted!==true,'UNSAFE_PUSH_EVENT');
  assert.ok(SHA.test(event.before)&&SHA.test(event.after)&&event.before!=='0'.repeat(40),'INVALID_PUSH_ENDPOINT');
  assert.equal(event.after,head,'PUSH_CHECKOUT_MISMATCH');
  // Use actual trees, never commit-message labels or the last commit alone.
  git(['merge-base','--is-ancestor',event.before,event.after]);
  const rows=parseDiff(git(['diff','--name-status','-z','--no-renames',event.before,event.after,'--']));
  return releaseOnly(rows);
}
function main(env=process.env) {
  assert.equal(env.GITHUB_EVENT_NAME,'push','NOT_PUSH');
  assert.equal(env.GITHUB_REF,'refs/heads/main','WRONG_REF');
  assert.ok(env.GITHUB_EVENT_PATH&&env.GITHUB_OUTPUT,'MISSING_ACTIONS_CONTEXT');
  const git=args=>execFileSync('git',args,{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024});
  const event=JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH,'utf8'));
  const head=git(['rev-parse','HEAD']).trim();
  assert.equal(head,env.GITHUB_SHA,'GITHUB_SHA_MISMATCH');
  const result=classifyPush({event,head,git});
  fs.appendFileSync(env.GITHUB_OUTPUT,'release_only='+result+'\n');
  console.log('RADAR_PHASE3_RELEASE_ONLY='+result+' NO_WRITES');
}
module.exports={parseDiff,releaseOnly,classifyPush,main};
if(require.main===module){try{main()}catch(e){console.error('RADAR_PHASE3_HANDOVER_ABORT',e.message);process.exitCode=1;}}
