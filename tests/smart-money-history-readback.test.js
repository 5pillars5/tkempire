'use strict';
// The historian must verify its own write at the commit it created, not at
// ?ref=main, which can briefly serve the previous version after a write.
const test=require('node:test');
const assert=require('node:assert/strict');
const zlib=require('node:zlib');
const {hash}=require('../ops/smart-money-history-v1/history-core');
const {readBack}=require('../ops/smart-money-history-v1/publish-history');

const day='2026-12-18',file='data/smart-money-history-v1/'+day+'.json.gz';
const archive=zlib.gzipSync(Buffer.from(JSON.stringify({day,flow_snapshots:[1,2],signal_events:[1]})+'\n'),{level:9,mtime:0});
const written={snapshots:2,signals:1,sha256:hash(archive)};
const commit='a'.repeat(40);
const b64=s=>Buffer.from(s).toString('base64');
const freshHead=JSON.stringify({archive_path:file,archive_sha256:written.sha256,archived_snapshots_this_day:2});
const staleHead=JSON.stringify({archive_path:file,archive_sha256:'old',archived_snapshots_this_day:1});

function mockFetch(headFor){
 const seen=[];
 global.fetch=async url=>{
  seen.push(url);
  const ref=new URL(url).searchParams.get('ref');
  const body=url.includes('LATEST.json')?
   {content:b64(headFor(ref,seen.length)),encoding:'base64',sha:'x'}:
   {content:archive.toString('base64'),encoding:'base64',sha:'y'};
  return {ok:true,status:200,json:async()=>body};
 };
 return seen;
}

test('reads back at the commit sha, so a stale main view cannot fail the run',async()=>{
 const seen=mockFetch(ref=>ref===commit?freshHead:staleHead);
 const after=await readBack(file,written,day,commit,'t');
 assert.equal(after.data.flow_snapshots.length,2);
 assert.ok(seen.every(u=>u.includes('ref='+commit)),'every readback pins the commit');
});

test('retries a lagging readback and passes once the write is visible',async()=>{
 mockFetch((ref,n)=>n<4?staleHead:freshHead);
 const after=await readBack(file,written,day,commit,'t',3);
 assert.equal(after.data.day,day);
});

test('still fails when the stored head never matches the write',async()=>{
 mockFetch(()=>staleHead);
 await assert.rejects(readBack(file,written,day,commit,'t',2),/ARCHIVE_HEAD_READBACK_MISMATCH/);
});
