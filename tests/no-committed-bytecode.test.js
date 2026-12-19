'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

test('no Python bytecode is committed, and .gitignore keeps it out', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter((f) => /(^|\/)__pycache__\/|\.py[cod]$/.test(f));
  assert.deepEqual(tracked, [], 'tracked bytecode: ' + tracked.join(', '));
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(ignore.includes('__pycache__/'), '.gitignore lists __pycache__/');
  assert.ok(ignore.includes('*.py[cod]'), '.gitignore lists *.py[cod]');
});
