'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const inlineScripts = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('Services page lists the sectors, Web Studio first', () => {
  const html = read('services.html');
  const sectors = [...html.matchAll(/data-sector="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sectors, ['web-studio', 'trading', 'real-estate', 'media', 'wellness']);
  assert.match(html, /href="\/web-studio\.html" data-sector="web-studio"/);
  assert.match(html, /Paper research, not financial advice/);
});

test('Web Studio page shows Rent-a-Site first, then the buy options, at the business-plan prices', () => {
  const html = read('web-studio.html');
  const pkgs = [...html.matchAll(/data-package="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(pkgs, ['rent', 'starter', 'pro', 'care']);
  for (const price of ['$99', '$149/month', '$500', '$600', '$1,200', '$75']) assert.ok(html.includes(price), price);
  assert.match(html, /12-month commitment, then cancel anytime/);
  assert.equal([...html.matchAll(/data-demo="/g)].length, 4);
  assert.match(html, /id="start"/);
});

test('Web Studio page offers the reviews and listing care add-on at the price-list prices', () => {
  const html = read('web-studio.html');
  const section = html.slice(html.indexOf('id="reviews"'), html.indexOf('id="work"'));
  assert.ok(section.length > 0, 'reviews section sits before Our work');
  assert.ok(html.indexOf('id="packages"') < html.indexOf('id="reviews"'), 'after the packages');
  const addons = [...section.matchAll(/data-addon="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(addons, ['replies', 'listing', 'plus']);
  for (const price of ['$49', '$99', '$179']) assert.ok(section.includes(price), price);
  assert.match(section, /add us as a manager/);
  assert.match(section, /never pay or reward anyone for reviews/);
  assert.match(section, /One business per trade in each area/);
  assert.match(section, /href="#start"/);
});

test('Web Studio form posts only to FormSubmit, falls back to email, stores nothing', () => {
  const html = read('web-studio.html');
  const js = inlineScripts(html).join('\n');
  for (const s of inlineScripts(html)) assert.doesNotThrow(() => new vm.Script(s));
  assert.match(js, /https:\/\/formsubmit\.co\/ajax\//);
  assert.match(js, /architect@tkempire\.io/);
  assert.match(js, /mailto:/, 'email fallback kept');
  const urls = [...js.matchAll(/https?:\/\/[^'"\s)]+/g)].map((m) => m[0]);
  assert.ok(urls.every((u) => u.startsWith('https://formsubmit.co/')), 'only FormSubmit: ' + urls);
  assert.doesNotMatch(js, /XMLHttpRequest|sendBeacon|localStorage|sessionStorage|document\.cookie/);
  assert.match(html, /name="_honey"/, 'spam trap field present');
});

test('Services and Web Studio are reachable from the homepage and both menus', () => {
  const tabs = read('assets/js/site-tabs.js');
  const home = read('home/index.html');
  const app = read('experience/index.html');
  for (const route of ['/services.html', '/web-studio.html']) {
    assert.ok(tabs.includes("'" + route + "'"), 'site-tabs ' + route);
    assert.ok(home.includes('href="' + route + '"'), 'home ' + route);
    assert.ok(app.includes('href="' + route + '"'), 'experience ' + route);
    assert.ok(read('sitemap.xml').includes('https://tkempire.io' + route), 'sitemap ' + route);
  }
  assert.match(home, /<section class="band" id="sectors">/);
  assert.match(home, /href="#sectors">OUR SERVICES</);
});

test('new pages make no performance claims', () => {
  for (const f of ['services.html', 'web-studio.html']) {
    assert.doesNotMatch(read(f), /win rate|guaranteed|profit/i, f);
  }
});
