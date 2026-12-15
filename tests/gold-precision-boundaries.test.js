'use strict';
const test=require('node:test'),A=require('node:assert/strict'),M=require('../assets/js/eai-gold-precision-v1.js');
const S=M.STEP,t=Date.parse('2026-12-08T02:00:00Z');
const toy={side:'SELL',entry:100,second:105,stop:110,targets:[95,90,85,80],confirmedAt:t,expiresAt:t+32*S};
const row=i=>({t:t+i*S,o:100,h:101,l:99,c:100});
test('exact 32-bar lifetime expires on the final eligible closed bar',()=>{const legs=M.replay(toy,Array.from({length:32},(_,i)=>row(i)));A.equal(legs[0].status,'EXPIRED');A.equal(legs[1].status,'EXPIRED');});
test('missing candles before expiry cannot be reclassified as a clean expiration',()=>{const legs=M.replay(toy,[row(0),row(33)]);A.equal(legs[0].status,'DATA_GAP');A.equal(legs[1].status,'DATA_GAP');});
test('partial observation before expiry does not claim terminal expiry',()=>{const legs=M.replay(toy,Array.from({length:31},(_,i)=>row(i)));A.equal(legs[0].status,'ENTRY_TOUCH');A.equal(legs[1].status,'PENDING');});
test('prior targets survive exact expiry',()=>{const rows=Array.from({length:32},(_,i)=>row(i));rows[1]={t:t+S,o:100,h:101,l:94,c:95};const legs=M.replay(toy,rows);A.deepEqual(legs[0].hits.map(h=>h.n),[1]);A.equal(legs[0].status,'EXPIRED');});
