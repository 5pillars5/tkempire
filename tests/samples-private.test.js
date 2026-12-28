'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const dir = path.join(root, 'samples');
const samples = fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'index.html'))) : [];

test('every prospect sample is private: noindex, marked as a sample, not in sitemap or menus', () => {
  assert.ok(samples.length > 0, 'at least one sample');
  const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  const menus = ['assets/js/site-tabs.js', 'home/index.html', 'markets.html', 'experience/index.html', 'web-studio.html', 'services.html'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  for (const s of samples) {
    const html = fs.readFileSync(path.join(dir, s, 'index.html'), 'utf8');
    assert.match(html, /<meta name="robots" content="noindex, nofollow">/, s + ' must be noindex');
    assert.match(html, /class="sample" role="note"/, s + ' must show the sample banner');
    assert.match(html, /TK Empire Web Studio/, s + ' must say who made it');
    assert.ok(!sitemap.includes('/samples/'), 'samples must stay out of the sitemap');
    assert.ok(!menus.includes('/samples/'), 'samples must stay out of public menus');
    assert.doesNotMatch(html, /★|stars? out of|testimonial/i, s + ' must not carry invented reviews');
  }
});
