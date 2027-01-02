// Tests for .github/workflows/sr-pinned-launch.yml and ci/pinned-launch-judge.mjs.
//
//   node --test ci/pinned-launch.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, report } from './pinned-launch-judge.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n');
const wf = read('.github/workflows/sr-pinned-launch.yml');
const code = wf.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const steps = code.slice(code.indexOf('\n    steps:\n')).split(/\n(?= {6}- )/).slice(1);
const at = (name) => {
  const i = steps.findIndex((s) => s.startsWith(`      - name: ${name}\n`));
  assert.ok(i >= 0, name);
  return i;
};

const good = [
  '[1] [INFO ] [T:1] [init] Build: v1.29.0 (client), PID 1',
  '[1] [INFO ] [T:1] [ModLoader] [VersionFeed] Feed seq 1798854318 (key k2): 2136 rows from the feed, 0 discarded',
  '[1] [INFO ] [T:1] [ModLoader] [VersionFeed]   CL 128786 (this exe): 359 rows',
  '[1] [INFO ] [T:1] [ModLoader] Game version OK: ++Earth20+Kobalt-CL-128786',
  '[1] [WARN ] [T:1] [ModLoader] [Map] Sample Plugin: feature "One" is off: A::B (no row)',
  '[1] [INFO ] [T:1] [ModLoader] Plugin initialized: Sample Plugin',
].join('\n');
const boot = { alive_at_end: true, exited_early: false, exit_code: null, boot_finished_s: 40, crash_dialog: null, crash_files: [] };
const without = (s) => good.split('\n').filter((l) => !l.includes(s)).join('\n');

test('the judge passes a clean boot, features off included', () => {
  const r = judge(good, boot);
  assert.deepEqual([r.reason, r.init, r.errors, r.fatals, r.featuresOff, r.crash, r.map], ['OK', true, 0, 0, 1, false, true]);
  assert.ok(!report(r).includes('Sample'), 'no name in the output');
});

test('the judge fails each case with a fixed code', () => {
  const cases = [
    ['UNREADABLE', '', boot], ['UNREADABLE', good, null],
    ['CRASH', good, { ...boot, crash_dialog: 'x' }], ['CRASH', good, { ...boot, crash_files: ['d'] }],
    ['CRASH', good, { ...boot, crash_files: undefined }], ['CRASH', `${good}\nFATAL ENGINE CRASH`, boot],
    ['GAME_NOT_ALIVE', good, { ...boot, alive_at_end: false }], ['GAME_NOT_ALIVE', good, { ...boot, exited_early: true }],
    ['BOOT_NOT_FINISHED', good, { ...boot, boot_finished_s: null }],
    ['LOADER_VERSION', good.replace('v1.29.0', 'v1.29.1'), boot],
    ['GAME_BUILD', good.replace('CL-128786', 'CL-1287860'), boot],
    ['VERSION_MAP', good.replace('key k2', 'key k1'), boot], ['VERSION_MAP', good.replace('seq 1798854318', 'seq 1'), boot],
    ['VERSION_MAP', good.replace('2136 rows', '0 rows'), boot], ['VERSION_MAP', without('(this exe)'), boot],
    ['PLUGIN_COUNT', `${good}\n[1] [INFO ] [T:1] [ModLoader] Plugin initialized: Other`, boot],
    ['PLUGIN_NOT_INITIALIZED', without('Plugin initialized:'), boot],
    ['FATAL_LINES', `${good}\n[1] [FATAL] [T:1] [x] y`, boot],
    ['ERROR_LINES', `${good}\n[1] [ERROR] [T:1] [x] y`, boot],
  ];
  for (const [reason, log, b] of cases) assert.equal(judge(log, b).reason, reason);
});

test('by hand only, from main, with pinned values and no inputs', () => {
  const on = code.slice(code.indexOf('\non:\n') + 5, code.indexOf('\npermissions: {}'));
  assert.equal(on.trim(), 'workflow_dispatch:');
  assert.match(code, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(code, /^ {4}environment: private-read$/m);
  assert.match(code, /^ {4}permissions:\n {6}contents: read$/m);
  assert.match(code, /group: sr-client-rig\n {6}cancel-in-progress: false\n {6}queue: max/);
  for (const m of code.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/);
});

test('order, secrets by step and removal ahead of the verdict', () => {
  const order = ['Install the game client', 'Remove the login before the source arrives', 'Fetch the source', 'Build',
    'Install the loader, the plugin and the version map', 'Launch the game client', 'Remove Steam, the login and the source', 'Judge the launch'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const holding = (secret) => steps.map((s, i) => (s.includes(`secrets.${secret}`) ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(holding('SR_READ_TOKEN_STARRUPTURE_MODLOADER'), [at('Fetch the source')]);
  const login = [at('Install the game client'), at('Launch the game client')];
  assert.deepEqual(holding('STEAM_CI_USERNAME'), login);
  assert.deepEqual(holding('STEAM_CI_LOGIN_CACHE'), login);
  assert.match(steps[at('Remove Steam, the login and the source')], /if: always\(\)/);
});

test('nothing is uploaded or cached, and script output goes to files', () => {
  assert.ok(!/upload-artifact|actions\/cache|cache:|GITHUB_STEP_SUMMARY: |>> \$env:GITHUB_STEP_SUMMARY/.test(code));
  for (const s of steps) {
    for (const line of s.split('\n').filter((l) => /(client-rig-launch|steam-cleanup)\.ps1 -|msbuild \$sln/.test(l))) assert.match(line, /\*> /, line);
  }
});

test('the forbidden words are in none of the new files', () => {
  const words = [['best', 'builder'], ['test', 'branch'], ['public', 'test']].map(([a, b]) => new RegExp(`${a}[\\s_-]*${b}`, 'i'));
  for (const f of ['.github/workflows/sr-pinned-launch.yml', 'ci/pinned-launch-judge.mjs', 'ci/pinned-launch.test.mjs']) {
    for (const rx of words) assert.ok(!rx.test(read(f)), `${f} ${rx}`);
  }
});

test('the node test workflow runs this file', () => {
  assert.ok(read('.github/workflows/sr-node-tests.yml').includes('ci/pinned-launch.test.mjs'));
});
