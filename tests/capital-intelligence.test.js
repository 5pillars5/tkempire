'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const C=require('../lib/capital-intelligence-core'),A=require('../ops/capital-intelligence-v1/collector');
const NOW='2026-12-12T20:00:00.000Z';
function fixture(){return JSON.stringify({meta:{count:4,dataTypes:{open_today_bal:'CURRENCY0',record_date:'DATE'},dataFormats:{open_today_bal:'$1,000,000',record_date:'YYYY-MM-DD'}},data:C.ACC.map((account_type,i)=>({account_type,record_date:'2026-12-10',table_nbr:'I',src_line_nbr:String(i+1),close_today_bal:'null',open_today_bal:['100','30','20','110'][i]}))});}
function cap(raw=fixture(),t=NOW){return {source:'dts',status:'ok',raw,ingested_at:t,evidence_sha256:C.sha(raw),observations:C.parse('dts',raw,t)};}
test('DTS net cash not gross movement; USD millions scale',()=>{const o=cap().observations[0];a.equal(o.value_usd,10000000);a.equal(o.level_usd,110000000);a.equal(o.destination,'unknown');});
test('reject incomplete, duplicate, wrong units and unreconciled days',()=>{for(const mutate of [j=>j.data.pop(),j=>j.data[1]=j.data[0],j=>j.meta.dataTypes.open_today_bal='STRING',j=>j.meta.dataFormats.open_today_bal='$1,000',j=>j.data[3].open_today_bal='999']){const j=JSON.parse(fixture());mutate(j);a.throws(()=>C.parse('dts',JSON.stringify(j),NOW));}});
test('future dates and unsupported source fail closed',()=>{a.throws(()=>C.parse('dts',fixture().replaceAll('2026-12-10','2027-01-01'),NOW));a.throws(()=>C.parse('other',fixture(),NOW));});
test('shadow excludes future captures and exposes missing sources',()=>{const s=C.shadow([cap()], '2026-12-12T19:00:00.000Z');a.equal(s.features.tga,null);a.equal(C.shadow([cap()],NOW).features.tga.delta_usd,10000000);a.equal(s.execution_authority,'NONE');});
test('stale and failure suppress observations',()=>{a.equal(C.project([cap()],'2027-01-01T00:00:00.000Z').observations.length,0);a.equal(C.project([cap(),{source:'dts',status:'unavailable',ingested_at:'2026-12-12T20:01:00.000Z',evidence_sha256:null,observations:[]}],'2026-12-12T20:01:00.000Z').observations.length,0);});
test('content-addressed dedupe, replay and tamper rejection',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'capital-test-'));try{const c=cap(),h=A.put(dir,c);a.equal(A.put(dir,c),h);a.equal(A.read(dir).length,1);fs.appendFileSync(path.join(dir,h+'.json'),' ');a.throws(()=>A.read(dir),/TAMPER/);}finally{fs.rmSync(dir,{recursive:true,force:true});}});
test('public API has no data until publication approved and rejects POST',async()=>{const handler=require('../api/capital-flow').createHandler({env:{}});const res={setHeader(){},status(x){this.code=x;return this;},json(x){this.body=x;return x;}};await handler({method:'GET'},res);a.equal(res.body.observations.length,0);a.equal(res.body.execution_authority,'NONE');await handler({method:'POST'},res);a.equal(res.code,405);});
test('H8 malformed report never yields fabricated zero',()=>a.throws(()=>C.parse('h8','<html>no data</html>',NOW)));

const P=require('../lib/capital-publication');
test('verified publication replay, stale suppression, tamper rejection',()=>{
 const b=P.seal([cap()],NOW);a.equal(P.verify(b,NOW).observations[0].value_usd,10000000);
 a.equal(P.verify(b,'2027-01-01T00:00:00.000Z').observations.length,0);
 const changed=structuredClone(b);changed.captures[0].observations[0].value_usd=999;
 a.throws(()=>P.verify(changed,NOW),/PUBLICATION_HASH/);
 const {publication_sha256,...payload}=changed;
 changed.publication_sha256=C.sha(JSON.stringify(payload));a.throws(()=>P.verify(changed,NOW),/CAPTURE_REPLAY/);
 a.throws(()=>P.verify(b,'2026-12-12T19:59:59.000Z'),/PUBLICATION_FUTURE/);
});
test('revision cannot leak backward in shadow research',()=>{
 const j=JSON.parse(fixture());j.data[1].open_today_bal='40';j.data[3].open_today_bal='120';
 const later=cap(JSON.stringify(j),'2026-12-12T20:01:00.000Z');
 a.equal(C.shadow([cap(),later],NOW).features.tga.delta_usd,10000000);
 a.equal(C.shadow([cap(),later],later.ingested_at).features.tga.delta_usd,20000000);
 a.throws(()=>P.seal([cap(),cap(JSON.stringify(j))],NOW),/CAPTURE_CONFLICT/);
});
test('archive API only publishes replayed approved evidence; broken bundle fails closed',async()=>{
 const make=require('../api/capital-flow').createHandler;
 const res={setHeader(){},status(x){this.code=x;return this;},json(x){this.body=x;return x;}};
 const b=P.seal([cap()],NOW);
 await make({env:{CAPITAL_PUBLICATION_ENABLED:'true'},clock:()=>NOW,readBundle:()=>b})({method:'GET'},res);
 a.equal(res.body.publication_mode,'archive_replay');a.equal(res.body.observations.length,1);
 await make({env:{CAPITAL_PUBLICATION_ENABLED:'true'},clock:()=>NOW,readBundle:()=>({})})({method:'GET'},res);
 a.equal(res.body.observations.length,0);a.equal(res.body.publication_mode,'publication_unavailable');
});
test('DTS link references exact observation date, no aggregate destination inferred',()=>{const o=cap().observations[0];const u=new URL(o.source_url);a.equal(u.origin,'https://api.fiscaldata.treasury.gov');a.equal(u.pathname,'/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance');a.equal(u.searchParams.get('filter'),'record_date:eq:2026-12-10');a.equal(u.searchParams.get('sort'),'src_line_nbr');a.equal(o.destination,'unknown');});
test('all three site menus contain Capital Intelligence; no automatic reload on page',()=>{
 const root=path.resolve(__dirname,'..'),read=f=>fs.readFileSync(path.join(root,f),'utf8');
 a.match(read('assets/js/site-tabs.js'),/\['Capital Intelligence','\/capital-flow\.html','live'\]/);
 a.match(read('experience/index.html'),/href="\/capital-flow\.html">Capital Intelligence/);
 a.match(read('home/index.html'),/href="\/capital-flow\.html">Capital Intelligence/);
 a.doesNotMatch(read('assets/js/capital-intelligence-v1.js'),/setInterval|location\.reload|scrollTo/);
});
test('locked production never reads bundle or fetches upstream; only exact opt-in replays archive',async()=>{
 const make=require('../api/capital-flow').createHandler;
 for(const flag of [undefined,'false','TRUE','1',' true ']){
  let calls=0;
  const env={VERCEL_ENV:'production',CAPITAL_PUBLICATION_ENABLED:flag};
  const res={setHeader(){},status(x){this.code=x;return this;},json(x){this.body=x;return x;}};
  await make({env,clock:()=>NOW,readBundle:()=>{calls++;throw Error('unexpected bundle read');},fetcher:()=>{calls++;throw Error('unexpected fetch');}})({method:'GET'},res);
  a.equal(calls,0);a.equal(res.code,200);a.equal(res.body.publication_mode,'publication_locked');a.equal(res.body.execution_authority,'NONE');a.equal(res.body.observations.length,0);
 }
 let calls=0;
 const res={setHeader(){},status(x){this.code=x;return this;},json(x){this.body=x;return x;}};
 await make({env:{VERCEL_ENV:'production',CAPITAL_PUBLICATION_ENABLED:'true'},clock:()=>NOW,readBundle:()=>P.seal([cap()],NOW),fetcher:()=>{calls++;throw Error('unexpected fetch');}})({method:'GET'},res);
 a.equal(calls,0);a.equal(res.body.publication_mode,'archive_replay');a.equal(res.body.execution_authority,'NONE');
});
test('preview only calls fixed official URLs, reuses capture and never reads production archive',async()=>{
 let time=NOW;const calls=[];
 const make=require('../api/capital-flow').createHandler;
 const handler=make({env:{VERCEL_ENV:'preview'},clock:()=>time,readBundle:()=>{throw Error('preview must not read bundle');},fetcher:async(url,opts)=>{
  calls.push(url);a.equal(opts.method,'GET');a.equal(opts.redirect,'error');a.ok(opts.signal);
  return url===C.SOURCES.dts.url?new Response(fixture()):new Response('',{status:503});
 }});
 const res={setHeader(){},status(x){return this;},json(x){this.body=x;return x;}};
 await handler({method:'GET'},res);
 a.equal(res.body.publication_mode,'preview_live_not_archived');a.equal(res.body.execution_authority,'NONE');a.equal(res.body.observations.length,1);
 a.deepEqual([...calls].sort(),Object.values(C.SOURCES).map(x=>x.url).sort());
 await handler({method:'GET'},res);a.equal(calls.length,2);
 time='2026-12-12T20:02:00.000Z';await handler({method:'GET'},res);a.equal(calls.length,4);
});
