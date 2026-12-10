'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),O=require('../ops/radar-v1/outcome-integrity.js');
const base=Date.parse('2026-12-09T00:00:00Z'),H=3600000,day=86400000,row={tx:'test',seen_at:new Date(base).toISOString(),at:new Date(base-H).toISOString(),yes_at_scan:.4,toward_yes:true,after24h:null};
test('strict early/due/grace/deadline boundaries',()=>{assert.equal(O.decision(row,base+day-1,base+day).kind,'defer');assert.equal(O.decision(row,base+day,base+day).kind,'sample');assert.equal(O.decision(row,base+day+H,base+day+H).kind,'sample');assert.equal(O.decision(row,base+day+H,base+day+H+1).outcome.reason,'missed_24h_window')});
test('missing discovery never inferred from trade time',()=>{assert.equal(O.decision({...row,seen_at:null},base+day,base+day).outcome.reason,'missing_discovery_time')});
test('late odds and response crossing deadline are rejected',()=>{assert.equal(O.observed(row,.8,base+day+H-5,base+day+H+1).outcome.reason,'missed_24h_window')});
test('invalid odds, missing odds inside and at end',()=>{for(const y of [null,undefined,NaN,'.8',-1,1.1])assert.equal(O.observed(row,y,base+day,base+day+1).kind,'defer');assert.equal(O.observed(row,null,base+day+H,base+day+H).outcome.reason,'no_odds_in_24h_window')});
test('directional statistic excludes unverifiable and late outcomes',()=>{const good={...row,after24h:O.observed(row,.5,base+day,base+day+1000).outcome},bad={...good,after24h:{...good.after24h,checked_at:new Date(base+day+H+1).toISOString()}},legacy={...good,seen_at:null},wrong={...good,after24h:{...good.after24h,right_way:false}};assert.equal(O.summary([good,bad,legacy,wrong,row]).verified,1);assert.equal(O.summary([bad,legacy]).direction_hit_rate,null);assert.equal(O.summary([good]).direction_hit_rate,1)});
test('migration preserves trade fields and original observation; idempotent',()=>{const a={...row,seen_at:null,after24h:{checked_at:new Date(base+4*day).toISOString(),yes:.6,edge_points:20,right_way:true}},b=O.migrate(a,base+5*day);const {after24h,...original}=a,{after24h:next,...actual}=b;assert.deepEqual(original,actual);const {status,...saved}=next;assert.deepEqual(saved,after24h);assert.equal(status,'unverified_legacy');assert.deepEqual(O.migrate(b,base+5*day),b);assert.deepEqual(O.migrate({...row,seen_at:null},base+5*day).after24h,{status:'unavailable',reason:'missing_discovery_time'})});
test('entire checked-out archive dry run preserves originals and is repeatable',()=>{
  const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
  const dir=path.join(__dirname,'../data/radar-v1/history'),names=fs.readdirSync(dir).filter(n=>/^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  assert.ok(names.length>0);const ids=new Set(),original=[],proposed=[];let changed=0,observations=0;
  // Freeze one evaluation timestamp for this read-only CI archive snapshot, not the earlier audit date.
  const asOf=Date.now();
  for(const name of names){
    const filename=path.join(dir,name),raw=fs.readFileSync(filename),data=JSON.parse(raw),before=crypto.createHash('sha256').update(raw).digest('hex');
    assert.ok(Array.isArray(data.alerts));
    for(const a of data.alerts){
      assert.ok(typeof a.tx==='string'&&!ids.has(a.tx),'duplicate or missing tx: '+name);ids.add(a.tx);
      const b=O.migrate(a,asOf),{after24h:oa,...ta}=a,{after24h:ob,...tb}=b;
      assert.deepEqual(ta,tb);if(oa!=null){observations++;for(const [k,v] of Object.entries(oa))if(k!=='status')assert.deepEqual(ob[k],v);}
      assert.deepEqual(O.migrate(b,asOf),b);
      if(JSON.stringify(a)!==JSON.stringify(b))changed++;
      original.push(a);proposed.push(b);
    }
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex'),before);
  }
  assert.equal(original.length,proposed.length);
  assert.equal(O.summary(original).verified,O.summary(proposed).verified);
  console.log('RADAR_ARCHIVE_DRY_RUN='+JSON.stringify({days:names.length,records:original.length,changed,observations,preserved:true,idempotent:true,before:O.summary(original),after:O.summary(proposed),as_of:new Date(asOf).toISOString(),checkout:process.env.GITHUB_SHA||null}));
});
