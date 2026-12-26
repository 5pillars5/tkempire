'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'experience', 'index.html'), 'utf8');

test('app lists hold their height before a refresh swaps rows (no scroll jump when rows shrink)', () => {
  const hold = html.match(/function holdHeight\(list,run\)\{([^\n]*)\}/);
  assert.ok(hold, 'holdHeight helper present');
  const body = hold[1];
  assert.ok(body.indexOf('minHeight') < body.indexOf('run()'), 'min-height is set before the rows change, so the page is never laid out shorter');
  assert.match(html, /function fill\(id,rows,fn\)\{[^\n]*holdHeight\(list,/);
  assert.match(html, /function empty\(id,title,detail\)\{[^\n]*holdHeight\(list,/);
});
