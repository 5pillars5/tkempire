'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const inlineScripts = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('homepage leads with Web Studio, and market prices live on their own page', () => {
  const home = read('home/index.html'), markets = read('markets.html');
  assert.match(home, /href="\/web-studio\.html#start"[^>]*>Get a free sample</);
  assert.doesNotMatch(home, /hyperliquid|\/api\/|WebSocket/i, 'no market feed on the homepage');
  assert.match(home, /href="\/markets\.html"/);
  assert.match(home, /href="\/markets\.html#ebook"/);
  assert.match(markets, /id="pulse"/);
  assert.match(markets, /\.tk\.day-up \.px\{color:var\(--up\)\}/, 'price colour follows the daily change');
  assert.doesNotMatch(markets, /\.tk\.up \.px\{color/, 'a single down tick no longer turns the price red');
});

test('Web Studio uses the plain sales menu: no price ticker, trading tabs or trading disclaimer', () => {
  const html = read('web-studio.html');
  const tabs = read('assets/js/site-tabs.js');
  assert.match(html, /<body data-nav="studio">/);
  assert.match(html, /site-tabs\.js\?v=14/);
  for (const [label, href] of [['Packages', '#packages'], ['Samples', '#work'], ['Get a sample', '#start']]) {
    assert.ok(tabs.includes("['" + label + "', '" + href + "'"), label);
    assert.match(html, new RegExp('id="' + href.slice(1) + '"'), href + ' target exists');
  }
  assert.match(tabs, /if \(!STUDIO\) quick\.after\(ticker\);/);
  assert.match(tabs, /if \(STUDIO\) return;\n    addFooter\(\);/);
  assert.doesNotMatch(html, /financial advice|Live Deck|eai-live/i);
});

test('grid floor and horizon fade out once the reader scrolls, so the line never crosses content', () => {
  const js = read('assets/js/empire-grid.js');
  assert.match(js, /function floorFade\(\)/);
  assert.match(js, /if \(ff > 0\) \{ cx\.globalAlpha = ff; cx\.drawImage\(flat/);
  assert.match(js, /if \(!running && !still\) still = requestAnimationFrame/, 'still redraws on scroll with reduced motion');
});

test('on phones the markets page horizon sits below the hero text and buttons', () => {
  assert.match(read('markets.html'), /data-eg-horizon-phone="0\.8"/);
  assert.match(read('assets/js/empire-grid.js'), /function hz\(\) \{ return H \* \(W < 760 \? HZM : HZ\); \}/);
});

test('Web Studio More menu lists only the company pages', () => {
  assert.match(read('assets/js/site-tabs.js'), /groups\.filter\(\(\[,kind\]\) => !STUDIO \|\| kind === 'connect'\)/);
});
