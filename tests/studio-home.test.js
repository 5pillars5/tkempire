'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const page = read('home/index.html');

test('homepage is indexable, and the old preview address forwards to it', () => {
  assert.doesNotMatch(page, /noindex/);
  assert.match(page, /<link rel="canonical" href="https:\/\/tkempire\.io\/">/);
  const { redirects } = JSON.parse(read('vercel.json'));
  assert.equal(redirects.find((r) => r.source === '/').destination, '/home/index.html');
  assert.equal(redirects.find((r) => r.source === '/home/studio.html').destination, '/home/index.html');
});

test('every local link and asset exists, and samples are not linked', () => {
  const refs = [...page.matchAll(/(?:href|src)="(\/[^"#?]+)|url\((\/[^)]+)\)/g)].map((m) => m[1] || m[2]);
  assert.ok(refs.length > 12);
  for (const r of refs) assert.ok(fs.existsSync(path.join(root, r)), 'missing ' + r);
  assert.ok(!page.includes('/samples/'));
  assert.match(page, /href="\/web-studio\.html#start"[^>]*>Get a free sample</);
});

test('prices match the Web Studio page', () => {
  const studio = read('web-studio.html');
  for (const p of ['$99', '$600', '$75', '$49']) { assert.ok(page.includes(p), p); assert.ok(studio.includes(p), 'web-studio ' + p); }
  assert.match(page, /12-month commitment/);
});

test('four sample tiles, labelled as made up, with no performance claims', () => {
  assert.equal([...page.matchAll(/data-tile="/g)].length, 4);
  assert.match(page, /Samples we made up/);
  assert.doesNotMatch(page, /win rate|guaranteed|\{\{/i);
});

test('motion respects reduced-motion and the crest has a plain fallback', () => {
  assert.match(page, /prefers-reduced-motion: reduce/);
  assert.match(page, /<img src="\/assets\/img\/tk-empire-crest-cutout\.webp" alt="TK Empire crest/);
  const js = read('assets/js/studio-home.js');
  assert.match(js, /prefers-reduced-motion: reduce/);
  assert.match(js, /webglcontextlost/);
});
