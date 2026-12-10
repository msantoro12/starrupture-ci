// No `gh release create` in this repo's workflows or publish scripts runs without --target, except
// the commands listed below on purpose.
//
//   node --test ci/lint-release-target.test.mjs
//
// The check itself is ci/lint-release-target.mjs, which also runs on any other folder of workflow files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findMissingTarget, lintDirectory } from './lint-release-target.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Commands that create a release without --target on purpose. `has` is a substring of the command line.
// All of them create a data-only release (assets, no code): nothing reads the commit its tag points at.
const EXCEPTIONS = [
  { dir: '.github/workflows', file: 'sr-client-check.yml', has: 'gh release create "$LAYOUT_RELEASE"', reason: 'creates the layouts store release, which holds one asset per build and no code; the tag commit is never read' },
  { dir: 'ci', file: 'vmap-publish.sh', has: 'gh release create "$target" --title "Version map feed"', reason: 'creates the live feed release, which holds signed files only; the tag commit is never read' },
  { dir: 'ci', file: 'vmap-publish.sh', has: 'gh release create "$target" --prerelease', reason: 'creates the rehearsal feed release, which holds signed files only; the tag commit is never read' },
  { dir: 'ci', file: 'plugin-catalog-publish.sh', has: 'gh release create "$target" --prerelease', reason: 'creates the rehearsal feed release, which holds signed files only; the tag commit is never read' },
];
const SCANNED = [
  { dir: '.github/workflows', exts: ['.yml', '.yaml'] },
  { dir: 'ci', exts: ['.sh'] },
];

test('every gh release create in this repo names --target or is a listed exception', () => {
  const offenders = [];
  const used = new Set();
  for (const { dir, exts } of SCANNED) {
    for (const f of lintDirectory(join(root, dir), exts)) {
      const hit = EXCEPTIONS.findIndex((e) => e.dir === dir && e.file === f.file && f.text.includes(e.has));
      if (hit >= 0) used.add(hit); else offenders.push(`${dir}/${f.file}:${f.line}: ${f.text}`);
    }
  }
  assert.deepEqual(offenders, [], 'add --target, or list the command in EXCEPTIONS with the reason');
  const stale = EXCEPTIONS.filter((_, i) => !used.has(i)).map((e) => `${e.dir}/${e.file}: ${e.has}`);
  assert.deepEqual(stale, [], 'these exceptions match no command any more; remove them');
});

test('every exception gives its reason', () => {
  for (const e of EXCEPTIONS) assert.ok(e.reason.length > 20, `${e.file}: ${e.has}`);
});

test('the check finds a create without --target and reports its line', () => {
  const text = ['steps:', '  - run: |', '      echo hi', '      gh release create v1 --title t', ''].join('\n');
  assert.deepEqual(findMissingTarget(text), [{ line: 4, text: 'gh release create v1 --title t' }]);
});

test('--target anywhere in the command passes, as a word or with =', () => {
  assert.deepEqual(findMissingTarget('gh release create v1 --target "$GITHUB_SHA" --title t'), []);
  assert.deepEqual(findMissingTarget('gh release create v1 --target=main'), []);
});

test('a command continued over lines is one command', () => {
  const sh = 'gh release create v1 \\\n  --title t \\\n  --target abc\n';
  assert.deepEqual(findMissingTarget(sh), []);
  const ps = 'gh release create v1 `\n  --title t\n';
  assert.deepEqual(findMissingTarget(ps), [{ line: 1, text: 'gh release create v1 `' }]);
  assert.deepEqual(findMissingTarget('& gh release create v1 --title t'), [{ line: 1, text: '& gh release create v1 --title t' }]);
});

test('comments, other release commands and a look-alike flag are not offenders or passes', () => {
  assert.deepEqual(findMissingTarget('# gh release create v1\ngh release upload v1 f\ngh release view v1'), []);
  assert.equal(findMissingTarget('gh release create v1 --targets x').length, 1);
});

test('the command line prints file:line and exits 1 on an offender', () => {
  const script = join(root, 'ci', 'lint-release-target.mjs');
  const dirty = join(root, 'ci', 'fixtures', 'lint-release-target');
  let out = '';
  let code = 0;
  try { execFileSync(process.execPath, [script, dirty], { encoding: 'utf8', windowsHide: true }); } catch (e) { code = e.status; out = e.stdout; }
  assert.equal(code, 1);
  assert.match(out, /dirty\.yml:4: gh release create without --target/);
  assert.equal(readFileSync(join(dirty, 'clean.yml'), 'utf8').includes('--target'), true);
  assert.doesNotMatch(out, /clean\.yml/);
});
