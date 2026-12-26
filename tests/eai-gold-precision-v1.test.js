'use strict';
const test=require('node:test'), A=require('node:assert/strict'), M=require('../assets/js/eai-gold-precision-v1.js');
function registerTests(test,A,M){const S=M.STEP,t=Date.parse('2026-12-08T10:00:00Z');const candle=(i,o=3700,h=3703,l=3697,c=3700)=>({t:t+i*S,o,h,l,c,v:1});const before=Array.from({length:20},(_,i)=>candle(i));const sell=[...before,candle(20,3700,3707,3699,3701),candle(21,3701,3702,3698,3699)];const buy=[...before,candle(20,3700,3701,3693,3699),candle(21,3699,3702,3698,3701)];const retest=[...before,candle(20,3700,3708,3699,3706),candle(21,3706,3709,3702,3707)];const toy={side:'SELL',entry:100,second:105,stop:110,targets:[95,90,85,80],t:t+21*S,confirmedAt:t+22*S,expiresAt:t+54*S};const k=(i,o,h,l,c)=>candle(22+i,o,h,l,c);const l1=x=>M.replay(toy,x)[0],l2=x=>M.replay(toy,x)[1];const as=t+22*S+10000;
test('sell sweep and outward ordering',()=>{const x=M.makeSetup(sell,21);A.equal(x.side,'SELL');A.equal(x.kind,'SWEEP_REJECTION');A.ok(x.entry<x.second&&x.second<x.stop);A.ok(x.targets.every((p,i)=>p<(i?x.targets[i-1]:x.entry)&&p%5===0));});
test('buy sweep and outward ordering',()=>{const x=M.makeSetup(buy,21);A.equal(x.side,'BUY');A.ok(x.stop<x.second&&x.second<x.entry);A.ok(x.targets.every((p,i)=>p>(i?x.targets[i-1]:x.entry)&&p%5===0));});
test('break and retest separate hypothesis',()=>A.equal(M.makeSetup(retest,21).kind,'BREAK_RETEST'));
test('unconfirmed candle not a setup',()=>A.equal(M.makeSetup(sell.slice(0,-1),20),null));
test('flat market no setup',()=>A.equal(M.makeSetup([...before,candle(20),candle(21)],21),null));
test('true range exact arithmetic including gaps',()=>{A.equal(M.atr(before),6);A.equal(M.atr(sell),6);A.equal(M.atr([...before,candle(20,3720,3723,3717,3720)]),(13*6+23)/14);});
test('missing or duplicate window rejects setup',()=>{const r=sell.map(x=>({...x}));r[5].t+=S;A.equal(M.makeSetup(r,21),null);});
test('invalid OHLC rejects setup',()=>{const r=sell.map(x=>({...x}));r[5].h=1;A.equal(M.makeSetup(r,21),null);});
test('future extreme cannot repaint prior setup',()=>A.deepEqual(M.makeSetup(sell,21),M.makeSetup([...sell,candle(22,3700,9000,1,4000)],21)));
test('rolling window offset invariant',()=>A.deepEqual(M.makeSetup(sell,21),M.makeSetup([candle(-1),...sell],22)));
test('closure grace excludes unfinished candle',()=>{const a=t+22*S+1000;A.equal(M.closedSnapshot([...sell,candle(22)],a,a).at(-1).t,t+20*S);});
test('stale receipt rejected',()=>A.equal(M.closedSnapshot(sell,as,as+120001),null));
test('duplicate timestamps rejected',()=>A.equal(M.closedSnapshot([...sell,sell.at(-1)],as,as),null));
test('malformed inputs rejected',()=>A.equal(M.closedSnapshot([candle(0),{...candle(1),c:Infinity}],as,as),null));
test('Friday and Sunday winter session boundary',()=>{A.equal(M.studyOpen(Date.parse('2026-12-11T21:45:00Z')),true);A.equal(M.studyOpen(Date.parse('2026-12-11T22:00:00Z')),false);A.equal(M.studyOpen(Date.parse('2026-12-13T22:45:00Z')),false);A.equal(M.studyOpen(Date.parse('2026-12-13T23:00:00Z')),true);});
test('summer DST boundary',()=>{A.equal(M.studyOpen(Date.parse('2026-07-10T20:45:00Z')),true);A.equal(M.studyOpen(Date.parse('2026-07-10T21:00:00Z')),false);});
test('daily research break',()=>A.equal(M.studyOpen(Date.parse('2026-12-08T22:30:00Z')),false));
test('London New York overlap',()=>A.equal(M.session(Date.parse('2026-12-08T15:00:00Z')),'LONDON_NY'));
test('entry legs independent',()=>{const r=[k(0,100,102,99,101)];A.equal(l1(r).status,'ENTRY_TOUCH');A.equal(l2(r).status,'PENDING');});
test('no preconfirmation touches',()=>A.equal(l1([candle(21,100,111,80,100)]).status,'PENDING'));
test('same-bar entry and target ambiguous',()=>{const r=[k(0,100,102,94,95)];A.equal(l1(r).status,'AMBIGUOUS_ENTRY_TARGET');A.equal(l1(r).hits.length,0);});
test('same-bar entry and stop ambiguous',()=>{const r=[k(0,100,110,99,108)];A.equal(l1(r).status,'AMBIGUOUS_ENTRY_STOP');A.equal(l1(r).hits.length,0);});
test('four sequential sell targets after entry',()=>{const r=[k(0,100,102,99,101),k(1,101,102,94,95),k(2,95,96,89,90),k(3,90,91,84,85),k(4,85,86,79,80)];A.deepEqual(l1(r).hits.map(h=>h.n),[1,2,3,4]);A.equal(l1(r).status,'ALL_TARGET_TOUCHES');});
test('four buy targets after entry',()=>{const z={...toy,side:'BUY',entry:100,second:95,stop:90,targets:[105,110,115,120]};const r=[k(0,100,101,99,100),k(1,100,106,99,105),k(2,105,121,104,120)];A.deepEqual(M.replay(z,r)[0].hits.map(h=>h.n),[1,2,3,4]);});
test('ambiguous stop and target preserves prior confirmed touches',()=>{const r=[k(0,100,102,99,101),k(1,101,102,94,95),k(2,95,111,89,90)];A.deepEqual(l1(r).hits.map(h=>h.n),[1]);A.equal(l1(r).status,'AMBIGUOUS_STOP_TARGET');});
test('gap through entry not filled',()=>A.equal(l2([k(0,106,108,106,107)]).status,'GAP_THROUGH_ENTRY'));
test('missing candle blocks subsequent target',()=>{const r=[k(0,100,102,99,101),k(2,95,96,89,90)];A.equal(l1(r).status,'DATA_GAP');A.equal(l1(r).hits.length,0);});
test('gap through target not counted',()=>{const r=[k(0,100,102,99,101),k(1,89,91,88,90)];A.equal(l1(r).status,'GAP_THROUGH_TARGET');A.equal(l1(r).hits.length,0);});
test('gap through stop distinguished',()=>A.equal(l1([k(0,100,102,99,101),k(1,112,114,111,113)]).status,'GAP_THROUGH_STOP'));
test('stop touch terminates target tracking',()=>{const r=[k(0,100,102,99,101),k(1,101,111,100,110),k(2,110,111,79,80)];A.equal(l1(r).status,'STOP_TOUCH');A.equal(l1(r).hits.length,0);});
test('expiry disallows late target',()=>A.equal(M.replay({...toy,expiresAt:toy.confirmedAt+S},[k(0,100,102,99,101),k(1,101,102,79,80)])[0].status,'EXPIRED'));
test('historic revision latch',()=>{const study=M.createStudy();A.equal(study.accept(sell,as,as).status,'READY');const revised=sell.map(x=>({...x}));revised[0].h+=1;A.equal(study.accept(revised,as+1,as+1).status,'REVISED_DATA_RELOAD');A.equal(study.accept(sell,as+2,as+2).status,'REVISED_DATA_RELOAD');});
test('missing previously observed candle latches',()=>{const study=M.createStudy();study.accept(sell,as,as);A.equal(study.accept(sell.filter((_,i)=>i!==5),as+1,as+1).status,'REVISED_DATA_RELOAD');});
test('late inserted history latches',()=>{const study=M.createStudy();study.accept(sell.filter((_,i)=>i!==5),as,as);A.equal(study.accept(sell,as+1,as+1).status,'REVISED_DATA_RELOAD');});
test('append preserves prior setup levels',()=>{const study=M.createStudy(),x=study.accept(sell,as,as),y=study.accept([...sell,candle(22,3699,3700,3698,3699)],as+S,as+S);A.equal(x.status,'READY');A.equal(y.status,'READY');A.deepEqual(x.setup,y.setup);});
test('old snapshot cannot supersede fresh one',()=>{const study=M.createStudy();study.accept(sell,as,as);A.equal(study.accept(sell,as-1,as+1).status,'UNAVAILABLE');});
}
registerTests(test,A,M);

function wiringTests(test,A,html){
  test('independent gold overlay wiring',()=>{A.ok(html.includes("chartIntelligence.evidence(d,pair,Date.now())"));A.ok(html.includes("showGold&&chartPair==='GOLD'&&chartTF==='15m'"));A.ok(html.includes('if(!owns())return'));A.ok(html.includes('tr.ingest(d,Date.now(),owns)'));A.ok(html.includes('chartIntelligence.open(pair,window)'));A.ok(html.includes('if(goldMarket()||!activeMemory'));});
  test('higher-timeframe and default toggles preserved',()=>{A.ok(html.includes("const LONG_TF={'1h':1,'4h':1,'1d':1}"));A.ok(html.includes('showGold=false'));A.ok(html.includes('id="zTP" aria-pressed="true" disabled'));A.ok(!html.includes('id="zGold"'));A.ok(html.includes('candidate.confirmedAt'));});
}
wiringTests(test,A,require('node:fs').readFileSync(require('node:path').join(__dirname,'../eai-live.html'),'utf8'));
