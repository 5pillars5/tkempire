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
  const routes=[...js.matchAll(/\['[^']+','(\/[a-z0-9-]+\.html)','(?:genesis|live|smart|learn|connect)'\]/g)].map(m=>m[1]);
  assert.ok(routes.length>=8,'site map parsed');
  for(const r of routes)assert.ok(home.includes('href="'+r+'"'),'homepage menu is missing '+r);
});

test('EAI Live Deck link sparkles in both menus, and stays still for reduced-motion users',()=>{
  const js=read('assets/js/site-tabs.js'),css=read('assets/css/site-tabs.css'),home=read('experience/index.html');
  assert.match(js,/if \(href === '\/eai-live\.html'\) link\.classList\.add\('is-sparkle'\);/);
  assert.match(css,/\.empire-global-nav__link\.is-sparkle\{/);assert.match(css,/@keyframes tkShimmer/);
  assert.match(css,/prefers-reduced-motion:reduce\)\{\.empire-global-nav__link\.is-sparkle,/);
  assert.match(home,/<a class="tk-sparkle" href="\/eai-live\.html">EAI Live Deck<\/a>/);
  assert.match(home,/a\.tk-sparkle\{/);assert.match(home,/prefers-reduced-motion:reduce\)\{a\.tk-sparkle,/);
});

test('Empire Radar is in both menus and sparkles',()=>{
  assert.match(read('assets/js/site-tabs.js'),/\['Empire Radar','\/radar\.html','live'\]/);
  assert.match(read('assets/js/site-tabs.js'),/if \(href === '\/radar\.html'\) link\.classList\.add\('is-sparkle'\);/);
  assert.match(read('experience/index.html'),/<a class="tk-sparkle" href="\/radar\.html">Empire Radar<\/a>/);
  const html=read('radar.html');assert.ok(html.includes('/api/radar'));
  const vm=require('node:vm');for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))assert.doesNotThrow(()=>new vm.Script(m[1]));
});

test('every shared menu destination is in the full scroll-stability matrix',()=>{
  const js=read('assets/js/site-tabs.js'),probe=read('tests/scroll-stability-probe.cjs');
  const routes=[...js.matchAll(/\['[^']+','(\/[a-z0-9-]+\.html)','(?:genesis|live|smart|learn|connect)'\]/g)].map(m=>m[1]);
  const matrix=probe.match(/const PUBLIC_PAGES=\[([^\]]+)\]/);
  assert.ok(matrix&&routes.length>=8,'site map and stability matrix parsed');
  const covered=new Set([...matrix[1].matchAll(/'([^']+)'/g)].map(m=>m[1]));
  for(const route of routes)assert.ok(covered.has(route),'stability matrix missing '+route);
});
