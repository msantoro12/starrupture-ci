// Tests for the Rule 3 --decls detection (ci/rule3-decls.mjs).
//
//   node --test ci/rule3-decls.test.mjs
//
// Each case writes a small stand-in checker that prints what the real one prints, so nothing here
// needs the Plugin SDK.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declsArgs, listsOption, supportsDecls } from './rule3-decls.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'rule3-decls-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const OLD_USAGE = 'usage: rule3-check.mjs --plugin <name> --sdk <dir> --source <dir>... [--allow f] [--mode auto|enforce|report] [--json f]';
const NEW_USAGE = 'usage: rule3-check.mjs --plugin <name> --sdk <dir> --source <dir>... [--decls <dir>...] [--allow f] [--mode auto|enforce|report] [--json f]';

// A checker that writes `text` to stderr (or stdout) and exits with `code`, like the real one's usage error.
function checker(name, text, { code = 2, stream = 'stderr' } = {}) {
  const file = join(dir, name);
  writeFileSync(file, `process.${stream}.write(${JSON.stringify(text + '\n')}); process.exitCode = ${code};\n`);
  return file;
}
const include = join(dir, 'include');
mkdirSync(include);

test('a checker whose usage names --decls supports it', () => {
  assert.equal(supportsDecls(checker('new.mjs', `rule3-check: ${NEW_USAGE}`)), true);
});

test('a checker whose usage does not name --decls does not (the pinned v1.28.0 usage line)', () => {
  assert.equal(supportsDecls(checker('old.mjs', `rule3-check: ${OLD_USAGE}`)), false);
});

test('help text on stdout with exit 0 counts the same', () => {
  assert.equal(supportsDecls(checker('help-new.mjs', `Options:\n  --decls <dir>   read declarations only`, { code: 0, stream: 'stdout' })), true);
  assert.equal(supportsDecls(checker('help-old.mjs', `Options:\n  --allow <file>`, { code: 0, stream: 'stdout' })), false);
});

test('a checker that calls --decls unknown is unsupported even if the word appears', () => {
  assert.equal(supportsDecls(checker('unknown.mjs', 'rule3-check: unknown argument --decls')), false);
});

test('a longer option that only starts with --decls does not count', () => {
  assert.equal(listsOption('[--decls-only <dir>]'), false);
  assert.equal(listsOption('[--decls <dir>...]'), true);
  assert.equal(listsOption('--decls=<dir>'), true);
  assert.equal(listsOption(''), false);
  assert.equal(listsOption(undefined), false);
});

test('a missing checker, no path, a crashing one and a silent one are all unsupported', () => {
  assert.equal(supportsDecls(join(dir, 'nope.mjs')), false);
  assert.equal(supportsDecls(''), false);
  assert.equal(supportsDecls(undefined), false);
  const broken = join(dir, 'broken.mjs');
  writeFileSync(broken, 'throw new Error("boom");\n');
  assert.equal(supportsDecls(broken), false);
  assert.equal(supportsDecls(checker('silent.mjs', '', { code: 0 })), false);
});

test('a run that cannot start or is killed is unsupported', () => {
  const some = checker('some.mjs', NEW_USAGE);
  assert.equal(supportsDecls(some, () => ({ error: new Error('spawn failed') })), false);
  assert.equal(supportsDecls(some, () => ({ signal: 'SIGTERM', stdout: NEW_USAGE })), false);
  assert.equal(supportsDecls(some, () => null), false);
});

test('the checker is run with no arguments, so it scans nothing', () => {
  const some = checker('args.mjs', NEW_USAGE);
  let seen;
  supportsDecls(some, (cmd, args) => { seen = args; return { stdout: '', stderr: NEW_USAGE }; });
  assert.deepEqual(seen, [some]);
});

test('declsArgs passes the include folder only when supported and the folder exists', () => {
  const yes = checker('yes.mjs', NEW_USAGE);
  const no = checker('no.mjs', OLD_USAGE);
  assert.deepEqual(declsArgs(yes, include).args, ['--decls', include]);
  assert.deepEqual(declsArgs(no, include).args, []);
  assert.match(declsArgs(no, include).why, /no --decls option/);
  assert.deepEqual(declsArgs(yes, join(dir, 'missing')).args, []);
  assert.match(declsArgs(yes, join(dir, 'missing')).why, /no include folder/);
  assert.deepEqual(declsArgs(yes, '').args, []);
});

test('command line: prints the two arguments, or nothing and a reason on stderr', () => {
  const run = (...a) => spawnSync(process.execPath, [join(here, 'rule3-decls.mjs'), ...a], { encoding: 'utf8' });
  const yes = run(checker('cli-yes.mjs', NEW_USAGE), include);
  assert.equal(yes.status, 0);
  assert.deepEqual(yes.stdout.split(/\r?\n/).filter(Boolean), ['--decls', include]);
  const no = run(checker('cli-no.mjs', OLD_USAGE), include);
  assert.equal(no.status, 0);
  assert.equal(no.stdout, '');
  assert.match(no.stderr, /running the checker without it/);
  const gone = run(join(dir, 'gone.mjs'), include);
  assert.equal(gone.status, 0);
  assert.equal(gone.stdout, '');
  assert.equal(run().status, 2);
});

test('an include path that is a file, not a folder, leaves the option off', () => {
  const file = join(dir, 'include.txt');
  writeFileSync(file, 'x');
  assert.deepEqual(declsArgs(checker('file-yes.mjs', NEW_USAGE), file).args, []);
});

test('only the exact option name counts as unknown', () => {
  assert.equal(listsOption('unknown argument --decls-only\n[--decls <dir>]'), true);
  assert.equal(listsOption('unknown argument --decls'), false);
});
