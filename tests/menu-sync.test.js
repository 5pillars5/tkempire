'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');

// The homepage app (/experience/) carries its own copy of the "More" menu. Keep it in
// step with the shared site map so a new page appears in both menus.
test('homepage app menu links every page in the shared site map',()=>{
  const js=read('assets/js/site-tabs.js'),home=read('experience/index.html');
  const routes=[...js.matchAll(/\['[^']+','(\/[a-z0-9-]+\.html)','(?:genesis|smart|learn|connect)'\]/g)].map(m=>m[1]);
  assert.ok(routes.length>=19,'site map parsed');
  for(const r of routes)assert.ok(home.includes('href="'+r+'"'),'homepage menu is missing '+r);
});
