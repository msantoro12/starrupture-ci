// No `gh release create` in this repo's workflows or publish scripts runs without --target, except
// the commands listed below on purpose.
//
//   node --test ci/lint-release-target.test.mjs
//
// The check itself is ci/lint-release-target.mjs, which also runs on any other folder of workflow files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { findMissingTarget, findMissingSpawnTarget, lintDirectory } from './lint-release-target.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The fields the tests compare: the line a command starts on and its text.
const found =(text) => findMissingTarget(text).map(({ line, text: t }) => ({ line, text: t }));

// Commands that create a release without --target on purpose. `has` is a substring of the command line.
// All of them create a data-only release (assets, no code): nothing reads the commit its tag points at.
const EXCEPTIONS = [
  { dir: '.github/workflows', file: 'sr-client-check.yml', has: 'gh release create "$LAYOUT_RELEASE"', reason: 'creates the layouts store release, which holds one asset per build and no code; the tag commit is never read' },
  { dir: 'ci', file: 'vmap-publish.sh', has: 'gh release create "$target" --title "Version map feed"', reason: 'creates the live feed release, which holds signed files only; the tag commit is never read' },
  { dir: 'ci', file: 'vmap-publish.sh', has: 'gh release create "$target" --prerelease', reason: 'creates the rehearsal feed release, which holds signed files only; the tag commit is never read' },
  { dir: 'ci', file: 'plugin-catalog-publish.sh', has: 'gh release create "$target" --prerelease', reason: 'creates the rehearsal feed release, which holds signed files only; the tag commit is never read' },
];
// What is read: workflow files, the composite actions (each folder under .github/actions), and the
// shell, PowerShell and Node scripts in ci/ (a Node script is read for the spawn form).
const actionsDir = join(root, '.github', 'actions');
const SCANNED = [
  { dir: '.github/workflows', exts: ['.yml', '.yaml'] },
  { dir: 'ci', exts: ['.sh', '.ps1', '.mjs'] },
  ...readdirSync(actionsDir, { withFileTypes: true }).filter((d) => d.isDirectory())
    .map((d) => ({ dir: `.github/actions/${d.name}`, exts: ['.yml', '.yaml'] })),
];

test('every gh release create in this repo names --target or is a listed exception', () => {
  const offenders = [];
  const used = EXCEPTIONS.map(() => 0);
  for (const { dir, exts } of SCANNED) {
    for (const f of lintDirectory(join(root, dir), exts)) {
      const hit = EXCEPTIONS.findIndex((e) => e.dir === dir && e.file === f.file && f.command.includes(e.has));
      if (hit >= 0) used[hit]++; else offenders.push(`${dir}/${f.file}:${f.line}: ${f.text}`);
    }
  }
  assert.deepEqual(offenders, [], 'add --target, or list the command in EXCEPTIONS with the reason');
  // Each exception covers exactly one command, so a second one in the same file needs its own entry.
  const stale = EXCEPTIONS.filter((_, i) => used[i] !== 1).map((e, i) => `${e.dir}/${e.file}: ${e.has}`);
  assert.deepEqual(stale, [], 'each exception must match exactly one command; remove or add entries');
});

test('every exception gives its reason', () => {
  for (const e of EXCEPTIONS) assert.ok(e.reason.length > 20, `${e.file}: ${e.has}`);
});

test('the check finds a create without --target and reports its line', () => {
  const text = ['steps:', '  - run: |', '      echo hi', '      gh release create v1 --title t', ''].join('\n');
  assert.deepEqual(found(text), [{ line: 4, text: 'gh release create v1 --title t' }]);
});

test('--target anywhere in the command passes, as a word or with =', () => {
  assert.deepEqual(findMissingTarget('gh release create v1 --target "$GITHUB_SHA" --title t'), []);
  assert.deepEqual(findMissingTarget('gh release create v1 --target=main'), []);
});

test('a command continued over lines is one command', () => {
  const sh = 'gh release create v1 \\\n  --title t \\\n  --target abc\n';
  assert.deepEqual(findMissingTarget(sh), []);
  const ps = 'gh release create v1 `\n  --title t\n';
  assert.deepEqual(found(ps), [{ line: 1, text: 'gh release create v1 `' }]);
  assert.deepEqual(found('& gh release create v1 --title t'), [{ line: 1, text: '& gh release create v1 --title t' }]);
});

test('comments, other release commands and a look-alike flag are not offenders or passes', () => {
  assert.deepEqual(findMissingTarget('# gh release create v1\ngh release upload v1 f\ngh release view v1'), []);
  assert.equal(findMissingTarget('gh release create v1 --targets x').length, 1);
  assert.equal(findMissingTarget('gh release create v1 # --target x').length, 1, 'a --target in a trailing comment does not count');
  assert.deepEqual(findMissingTarget('gh release create v1 --notes "a # b" --target x'), []);
  assert.deepEqual(lintDirectory(join(root, 'ci', 'fixtures', 'lint-release-target'), ['yml']).map((f) => f.file), ['dirty.yml'], 'an extension without the dot works');
});

test('the command line prints file:line and exits 1 on an offender', () => {
  const script = join(root, 'ci', 'lint-release-target.mjs');
  const dirty = join(root, 'ci', 'fixtures', 'lint-release-target');
  let out = '';
  let code = 0;
  try { execFileSync(process.execPath, [script, dirty], { encoding: 'utf8', windowsHide: true }); } catch (e) { code = e.status; out = e.stdout; }
  assert.equal(code, 1);
  assert.match(out, /dirty\.yml:4: gh release create without --target/);
  assert.doesNotMatch(out, /clean\.yml/);
});

test('the spawn form: an args array that starts release, create needs a literal --target', () => {
  const bad = ["import { spawnSync } from 'node:child_process';", "spawnSync('gh', ['release', 'create', tag, '--title', t]);", ''].join('\n');
  assert.deepEqual(findMissingSpawnTarget(bad).map((f) => f.line), [2]);
  assert.deepEqual(findMissingSpawnTarget("execFileSync('gh', [\"release\", \"create\", tag, \"--target\", sha]);"), []);
  assert.deepEqual(findMissingSpawnTarget("execFile('gh', ['release', 'create', tag, '--target=main']);"), []);
  const multi = "spawn('gh', [\n  'release',\n  'create',\n  tag,\n  '--title', t,\n]);\nspawn('gh', ['release', 'create', tag, '--target', sha]);";
  assert.deepEqual(findMissingSpawnTarget(multi).map((f) => f.line), [1], 'the array is read across lines, and a second create is checked on its own');
  assert.equal(findMissingSpawnTarget("spawn('gh', ['release', 'create', tag, ...flags]);").length, 1, 'a spread flag list has no literal --target');
});

test('the spawn form ignores a comment, other release verbs and a --target outside the array', () => {
  assert.deepEqual(findMissingSpawnTarget("// spawn('gh', ['release', 'create', tag]);"), []);
  assert.deepEqual(findMissingSpawnTarget("spawnSync('gh', ['release', 'upload', tag, f]);"), []);
  assert.equal(findMissingSpawnTarget("spawn('gh', ['release', 'create', tag]); const x = '--target';").length, 1);
});

test('lintDirectory reads a script file for the spawn form and skips a test file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-rt-'));
  writeFileSync(join(dir, 'dirty.mjs'), "spawn('gh', ['release', 'create', tag]);\n");
  writeFileSync(join(dir, 'clean.mjs'), "spawn('gh', ['release', 'create', tag, '--target', sha]);\n");
  writeFileSync(join(dir, 'fixture.test.mjs'), "const s = \"spawn('gh', ['release', 'create', tag])\";\n");
  writeFileSync(join(dir, 'shell.mjs'), "const s = 'gh release create v1';\n");
  assert.deepEqual(lintDirectory(dir, ['.mjs']).map((f) => [f.file, f.line]), [['dirty.mjs', 1]]);
});
