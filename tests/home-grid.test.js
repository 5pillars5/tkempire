'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');

// The homepage (/home/) links every page from its More menu. Keep it complete.
test('home menu links every page in the shared site map',()=>{
  const js=read('assets/js/site-tabs.js'),home=read('home/index.html');
  const routes=[...js.matchAll(/\['[^']+','(\/[a-z0-9-]+\.html)','(?:genesis|live|smart|learn|connect)'\]/g)].map(m=>m[1]);
  assert.ok(routes.length>=8,'site map parsed');
  for(const r of routes)assert.ok(home.includes('href="'+r+'"'),'home menu is missing '+r);
});

test('every link on the home page points at a file that exists',()=>{
  const home=read('home/index.html')+read('markets.html');
  for(const [,href] of home.matchAll(/href="(\/[a-z0-9\/-]+\.html)"/g))
    assert.ok(fs.existsSync(path.join(__dirname,'..',href)),'missing '+href);
});

test('home page carries no paper-trade scoreboard or Genesis menu clutter',()=>{
  const home=read('home/index.html');
  for(const id of ['wr','nT','nW','nL','sigs','gstamp'])assert.doesNotMatch(home,new RegExp('id="'+id+'"'),id+' must be gone');
  assert.doesNotMatch(home,/\/api\/genesis\//,'homepage must not pull Genesis paper data');
  for(const r of ['/app.html','/dashboard.html','/testnet.html','/portfolio.html','/kalshi-predictions.html','/learn.html','/recovery.html'])
    assert.ok(!home.includes('href="'+r+'"'),'hidden page back in home menu: '+r);
  assert.doesNotMatch(home,/TK_SNAPSHOT=/,'preview snapshot must not ship');
  assert.doesNotMatch(home,/win rate|guaranteed/i);
});

test('root redirects to the homepage',()=>{
  const v=JSON.parse(read('vercel.json'));
  assert.equal(v.redirects.find(r=>r.source==='/').destination,'/home/index.html');
});
