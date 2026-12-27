'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const code = fs.readFileSync(path.join(__dirname, '..', 'assets/js/studio-analytics.js'), 'utf8');

function run(attrs, opts = {}) {
  const added = [];
  const listeners = {};
  const script = { getAttribute: (k) => (k in attrs ? attrs[k] : null) };
  const document = {
    currentScript: script,
    head: { appendChild: (s) => added.push(s.src) },
    createElement: () => ({}),
    addEventListener: (type, fn) => { listeners[type] = fn; }
  };
  const window = {};
  const ctx = { window, document, navigator: { globalPrivacyControl: !!opts.gpc }, Date };
  vm.runInNewContext(code, ctx);
  return { added, listeners, window };
}

test('does nothing without a valid GA4 id and without Vercel turned on', () => {
  for (const id of [undefined, '', 'UA-123', 'G-<x>', 'javascript:alert(1)']) {
    const r = run(id === undefined ? {} : { 'data-ga4': id });
    assert.deepEqual(r.added, [], String(id));
    assert.equal(r.window.gtag, undefined);
  }
});

test('loads GA4 for the client id and counts call taps and form sends', () => {
  const r = run({ 'data-ga4': 'G-ABC123XYZ' });
  assert.deepEqual(r.added, ['https://www.googletagmanager.com/gtag/js?id=G-ABC123XYZ']);
  const link = { textContent: ' Call John ' };
  r.listeners.click({ target: { closest: (sel) => (sel === 'a[href^="tel:"]' ? link : null) } });
  r.listeners.submit({ target: { tagName: 'FORM', id: 'callback' } });
  const events = JSON.parse(JSON.stringify(r.window.dataLayer.filter((a) => a[0] === 'event').map((a) => [a[1], a[2]])));
  assert.deepEqual(events, [['call_tap', { link_text: 'Call John' }], ['generate_lead', { form_id: 'callback' }]]);
});

test('Vercel Web Analytics loads only when asked, from the same site', () => {
  const r = run({ 'data-vercel': 'on' });
  assert.deepEqual(r.added, ['/_vercel/insights/script.js']);
  r.listeners.submit({ target: { tagName: 'FORM', id: '' } });
  assert.deepEqual(JSON.parse(JSON.stringify(r.window.vaq.map((a) => [...a]))), [['event', { name: 'generate_lead' }]]);
});

test('respects Global Privacy Control', () => {
  const r = run({ 'data-ga4': 'G-ABC123XYZ', 'data-vercel': 'on' }, { gpc: true });
  assert.deepEqual(r.added, []);
  assert.deepEqual(Object.keys(r.listeners), []);
});

test('the kit stores nothing and talks only to Google Analytics and Vercel', () => {
  assert.doesNotMatch(code, /localStorage|sessionStorage|document\.cookie|XMLHttpRequest|fetch\(|sendBeacon/);
  const urls = [...code.replace(/\/\*[\s\S]*?\*\//, '').matchAll(/https?:\/\/[^'"\s)]+/g)].map((m) => m[0]);
  assert.deepEqual(urls, ['https://www.googletagmanager.com/gtag/js?id=']);
});
