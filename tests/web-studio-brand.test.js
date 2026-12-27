'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'web-studio.html'), 'utf8');
const section = (html.match(/<section class="sv-band" id="brand"[\s\S]*?<\/section>/) || [''])[0];

test('Web Studio page has a logo and brand section with three one-time packages', () => {
  assert.ok(section, 'brand section present');
  const tiers = [...section.matchAll(/data-brand="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tiers, ['logo', 'kit', 'identity']);
  for (const price of ['$299', '$599', '$999']) assert.ok(section.includes(price), price);
  assert.equal([...section.matchAll(/one time/g)].length, 3, 'every tier is a one-time price');
  assert.match(section, /aria-labelledby="brand-title"/);
  assert.match(section, /href="#start"/);
});

test('brand section promises a human finish, a trademark check and full rights, and nothing more', () => {
  assert.match(section, /finished by a person/);
  assert.match(section, /checked against registered trademarks/);
  assert.match(section, /artwork and its copyright are yours/);
  assert.match(section, /trademark filing are not included/);
  assert.doesNotMatch(section, /guarantee|registered for you|trademark protection included/i);
});

test('brand section sits after Our work and before How it works', () => {
  const work = html.indexOf('id="work"');
  const brand = html.indexOf('id="brand"');
  const how = html.indexOf('id="how-title"');
  assert.ok(work > -1 && brand > work && how > brand);
});
