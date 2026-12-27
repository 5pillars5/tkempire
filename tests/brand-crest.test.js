'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const img = (name) => path.join(root, 'assets', 'img', name);

function sitePages(dir = root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'tests', 'samples', 'docs', 'research', 'ops'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sitePages(full, out);
    else if (/\.(html|js|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('vector crest files exist and are plain SVG', () => {
  for (const name of ['tk-empire-crest.svg', 'tk-empire-mark.svg', 'tk-empire-icon.svg']) {
    const svg = fs.readFileSync(img(name), 'utf8');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="/, name);
    assert.doesNotMatch(svg, /<script|<foreignObject|<image|xlink:href|@import/i, name);
  }
});

test('icon PNGs exist at the sizes the pages and manifest use', () => {
  for (const size of [32, 180, 192, 512]) {
    const buf = fs.readFileSync(img(`tk-icon-${size}.png`));
    assert.equal(buf.readUInt32BE(16), size, `tk-icon-${size}.png width`);
    assert.equal(buf.readUInt32BE(20), size, `tk-icon-${size}.png height`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(root, icon.src)), icon.src);
});

test('no page still points at the old raster crest or old icons', () => {
  const old = /tk-empire-crest-(64|192)\.jpg|favicon-32\.png|apple-touch-icon\.png|\/icon-(192|512)\.png/;
  const offenders = sitePages().filter((f) => old.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), []);
});

test('every page with a favicon uses the new crest icon', () => {
  for (const f of sitePages().filter((p) => p.endsWith('.html'))) {
    const html = fs.readFileSync(f, 'utf8');
    const icons = [...html.matchAll(/<link rel="icon"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    for (const href of icons) assert.equal(href, '/assets/img/tk-icon-32.png', path.relative(root, f));
  }
});

test('small header and footer logos use the square icon; large logos use the full crest', () => {
  const pages = sitePages();
  let icons = 0; let crests = 0;
  for (const f of pages) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/<img[^>]*tk-empire-(crest|icon)\.svg[^>]*>/g)) {
      const big = /class="(logo|manifesto-logo|modal-logo)"/.test(m[0]);
      if (m[1] === 'crest') { crests++; assert.ok(big, `${path.relative(root, f)}: full crest only for large logos`); }
      else { icons++; assert.ok(!big, `${path.relative(root, f)}: large logo should use the full crest`); }
    }
  }
  assert.ok(icons > 0 && crests > 0);
});
