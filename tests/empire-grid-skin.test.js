'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
// markets.html (the former homepage) has the grid look in its own styles, so it takes the script but not the skin stylesheet.
const pages=[...fs.readdirSync(root).filter(f=>f.endsWith('.html')&&f!=='markets.html'),'experience/index.html'];

test('every page loads the grid skin, stylesheet last in head',()=>{
  for(const f of pages){
    const h=read(f),head=h.slice(0,h.indexOf('</head>'));
    assert.match(h,/<script src="\/assets\/js\/empire-grid\.js\?v=\d+" defer><\/script>\s*<\/body>/,f+' missing skin script');
    const links=[...head.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m=>m[1]);
    assert.ok(links.length&&/empire-grid\.css/.test(links.at(-1)),f+' skin stylesheet must be the last stylesheet');
  }
});

test('markets page draws the shared grid itself',()=>{
  const h=read('markets.html');
  assert.match(h,/<html[^>]*data-eg="bg"/);
  assert.match(h,/<script src="\/assets\/js\/empire-grid\.js\?v=\d+" defer><\/script>\s*<\/body>/);
});

test('skin is presentational only: no fetch, storage or text rewriting',()=>{
  const js=read('assets/js/empire-grid.js');
  assert.doesNotMatch(js,/\bfetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage/);
  assert.doesNotMatch(js,/\.(textContent|innerText|innerHTML|nodeValue)\s*=(?!=)/,'skin must never write page text');
  assert.match(js,/prefers-reduced-motion/);
});

test('shared nav Home goes to the site root',()=>{
  assert.match(read('assets/js/site-tabs.js'),/\['Home', '\/',/);
});
