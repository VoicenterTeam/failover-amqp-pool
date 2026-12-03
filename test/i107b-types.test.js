'use strict';
// #107 backup's types, compiled with the project's tsc as test/i107-types.test.js does. Skipped
// only when typescript is not installed.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
let tsc;
try {
  const pkgPath = require.resolve('typescript/package.json', { paths: [root] });
  tsc = path.join(path.dirname(pkgPath), 'bin', 'tsc');
} catch (e) { tsc = null; }
const skip = tsc ? false : 'typescript is not installed';
const flags = ['--strict', '--noEmit', '--module', 'commonjs', '--target', 'es2022',
  '--types', 'node'];
const compile = file => spawnSync(process.execPath,
  [tsc, ...flags, path.join(__dirname, 'types', file)], { cwd: root, encoding: 'utf8' });

test('types #107 backup: backup, failover and the alert overload compile', { skip }, () => {
  const result = compile('i107b-backup.ts');
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
});

test('types #107 backup: wrong uses are errors, and the directives are all used', { skip }, () => {
  const result = compile('i107b-negative.ts');
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
});
