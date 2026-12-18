'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');

// The Tron homepage (/home/) hides every page behind one MENU. Keep it complete.
test('home menu links every page in the shared site map',()=>{
  const js=read('assets/js/site-tabs.js'),home=read('home/index.html');
  const routes=[...js.matchAll(/\['[^']+','(\/[a-z0-9-]+\.html)','(?:genesis|live|smart|learn|connect)'\]/g)].map(m=>m[1]);
  assert.ok(routes.length>=8,'site map parsed');
  for(const r of routes)assert.ok(home.includes('href="'+r+'"'),'home menu is missing '+r);
});

test('every link on the home page points at a file that exists',()=>{
  const home=read('home/index.html');
  for(const [,href] of home.matchAll(/href="(\/[a-z0-9\/-]+\.html)"/g))
    assert.ok(fs.existsSync(path.join(__dirname,'..',href)),'missing '+href);
});

test('home page shows no hard-coded performance numbers and keeps the paper gate',()=>{
  const home=read('home/index.html');
  for(const id of ['wr','nT','nW','nL'])assert.match(home,new RegExp('id="'+id+'"[^>]*>—<'),id+' must start empty');
  assert.match(home,/source==='GENESIS_PAPER_AGGREGATE'/);
  assert.match(home,/engine\.mode==='paper'/);
  assert.doesNotMatch(home,/TK_SNAPSHOT=/,'preview snapshot must not ship');
  assert.match(home,/paper validation/i);
});

test('root redirects to the Tron homepage',()=>{
  const v=JSON.parse(read('vercel.json'));
  assert.equal(v.redirects.find(r=>r.source==='/').destination,'/home/index.html');
});
