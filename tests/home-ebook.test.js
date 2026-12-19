'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const PDF = '/ebook/the-dip-before-the-rise.pdf';

test('the ebook PDF and its cover images ship with the site', () => {
  const pdf = fs.readFileSync(path.join(root, PDF));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length < 1024 * 1024, 'PDF stays small');
  for (const f of ['assets/img/ebook-dip-cover-480.webp', 'assets/img/ebook-dip-cover-480.jpg']) {
    const size = fs.statSync(path.join(root, f)).size;
    assert.ok(size > 1000 && size < 80 * 1024, f + ' is a light image');
  }
});

test('homepage has the ebook band after the markets and a dismissible corner book', () => {
  const home = read('home/index.html');
  const iPulse = home.indexOf('id="pulse"'), iBook = home.indexOf('id="ebook"'), iDoors = home.indexOf('id="doors"');
  assert.ok(iPulse > 0 && iPulse < iBook && iBook < iDoors, 'markets, then ebook band, then doors');
  const links = [...home.matchAll(/href="([^"]+)"[^>]*>/g)].filter((m) => m[1] === PDF);
  assert.ok(links.length >= 3, 'cover, button and corner book all open the PDF');
  for (const m of links) assert.match(m[0], /target="_blank" rel="noopener"/);
  assert.match(home, /id="bookpop"/);
  assert.match(home, /id="bookpopX"[^>]*aria-label="Hide the ebook"/);
  assert.match(home, /localStorage\.setItem\('tk-ebook-pop','hidden'\)/);
  assert.match(home, /\.bookpop\{[^}]*visibility:hidden/, 'hidden corner book is out of the tab order');
  assert.match(home, /\.bookpop\.on\{[^}]*visibility:visible/);
  for (const m of home.matchAll(/<img src="\/assets\/img\/ebook-dip-cover-480\.jpg"[^>]*>/g))
    assert.match(m[0], /width="480" height="621"/, 'cover reserves its size so nothing shifts');
});

test('the jig is CSS transform only and is off under reduced motion', () => {
  const home = read('home/index.html');
  const kf = home.match(/@keyframes jig\{([^}]*\}){6}/);
  assert.ok(kf, 'jig keyframes present');
  assert.doesNotMatch(kf[0], /box-shadow|filter|width|height|top|left|margin/, 'only transform changes');
  for (const rule of ['.book .cover{animation:jig', '.bookpop.on .jig{animation:jig'])
    assert.ok(home.includes('@media (prefers-reduced-motion:no-preference){' + rule), rule + ' runs only when motion is allowed');
});

test('vercel serves the PDF inline with a readable file name', () => {
  const v = JSON.parse(read('vercel.json'));
  const h = v.headers.find((x) => x.source === '/ebook/(.*).pdf');
  assert.ok(h, 'header rule exists');
  assert.equal(h.headers[0].key, 'Content-Disposition');
  assert.match(h.headers[0].value, /^inline; filename="The Dip Before the Rise\.pdf"$/);
});
