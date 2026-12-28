'use strict';
// The strict production homepage check must fail closed. Uses a scripted fetch; no network.
const test=require('node:test');
const assert=require('node:assert/strict');
const {verifyHome}=require('./sitewide-live-source-audit.cjs');
const BASE='https://www.tkempire.io';
const HOME='<!DOCTYPE html><html lang="en" data-home="studio"><head><title>TK Empire | Custom websites for Rockford businesses</title></head><body><script src="/assets/js/studio-home.js?v=1" defer></script></body></html>';
function res(status,{location,body=''}={}){
  return {status,ok:status>=200&&status<300,headers:{get:k=>k.toLowerCase()==='location'?location||null:null},body:{cancel:async()=>{}},
    clone(){return this},text:async()=>body};
}
function fake(routes){
  const calls=[];
  const fn=async(url,opts)=>{calls.push([url,opts&&opts.redirect]);const r=routes[url];if(!r)throw new Error('unexpected fetch '+url);return typeof r==='function'?r():r};
  fn.calls=calls;return fn;
}
const run=(routes,transitional=false)=>verifyHome({fetchFn:fake(routes),base:BASE,transitional});

test('strict: 307 to /home/index.html serving the Studio homepage passes',async()=>{
  const f=fake({[BASE+'/']:res(307,{location:'/home/index.html'}),[BASE+'/home/index.html']:res(200,{body:HOME})});
  const r=await verifyHome({fetchFn:f,base:BASE});
  assert.deepEqual(r.errors,[]);assert.equal(r.dest,'/home/index.html');assert.equal(r.mode,'(strict)');
  assert.equal(f.calls[0][1],'manual','first request does not follow redirects');
});
test('strict: a direct 200 at / fails closed',async()=>{
  assert.deepEqual((await run({[BASE+'/']:res(200,{body:HOME})})).errors,['UNEXPECTED_HOME_STATUS_200']);
});
test('strict: other redirect codes fail closed',async()=>{
  for(const code of [301,302,303,308])
    assert.deepEqual((await run({[BASE+'/']:res(code,{location:'/home/index.html'}),[BASE+'/home/index.html']:res(200,{body:HOME})})).errors,['UNEXPECTED_HOME_STATUS_'+code],String(code));
});
test('strict: error and odd statuses fail closed',async()=>{
  for(const code of [204,404,500,503])assert.deepEqual((await run({[BASE+'/']:res(code)})).errors,['UNEXPECTED_HOME_STATUS_'+code]);
});
test('strict: wrong or missing destinations fail',async()=>{
  for(const location of ['/experience/index.html','/index.html','https://evil.example/home/index.html','/home/index.html?x=1',undefined,'http://[bad'])
    assert.deepEqual((await run({[BASE+'/']:res(307,{location})})).errors,['UNEXPECTED_HOME_REDIRECT'],String(location));
});
test('strict: the destination must be the Studio homepage and answer 200',async()=>{
  assert.deepEqual((await run({[BASE+'/']:res(307,{location:'/home/index.html'}),[BASE+'/home/index.html']:res(200,{body:'<html><title>Other</title></html>'})})).errors,['HOME_PAGE_NOT_STUDIO_HOMEPAGE']);
  assert.deepEqual((await run({[BASE+'/']:res(307,{location:'/home/index.html'}),[BASE+'/home/index.html']:res(404,{body:HOME})})).errors,['HOME_PAGE_HTTP_404']);
});
test('transitional mode is opt-in and only widens to the previous homepage',async()=>{
  assert.deepEqual((await run({[BASE+'/']:res(307,{location:'/experience/index.html'}),[BASE+'/experience/index.html']:res(200,{body:'<html></html>'})},true)).errors,[]);
  assert.deepEqual((await run({[BASE+'/']:res(200,{body:'<html></html>'})},true)).errors,[]);
  assert.deepEqual((await run({[BASE+'/']:res(307,{location:'/index.html'})},true)).errors,['UNEXPECTED_HOME_REDIRECT']);
  assert.deepEqual((await run({[BASE+'/']:res(308,{location:'/home/index.html'})},true)).errors,['UNEXPECTED_HOME_STATUS_308']);
});
