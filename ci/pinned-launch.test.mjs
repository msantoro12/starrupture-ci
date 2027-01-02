// Tests for .github/workflows/sr-pinned-launch.yml and ci/pinned-launch-judge.mjs.
//
//   node --test ci/pinned-launch.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installCode, judge, report } from './pinned-launch-judge.mjs';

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
const attempt = (loadError) => ({ n: 1, seconds: 60, end: 'x', steam_load_error: loadError });
const boot = {
  alive_at_end: true, exited_early: false, exit_code: null, boot_finished_s: 40, crash_dialog: null, crash_files: [],
  attempts: [attempt(false)],
};
const without = (s) => good.split('\n').filter((l) => !l.includes(s)).join('\n');

test('the judge passes a clean boot, features off included', () => {
  const r = judge(good, boot);
  assert.deepEqual([r.reason, r.init, r.errors, r.fatals, r.featuresOff, r.crash, r.map], ['OK', true, 0, 0, 1, false, true]);
  assert.ok(!report(r).includes('Sample'), 'no name in the output');
});

test('features off counts both log forms, each feature once', () => {
  const absent = (title) => `[1] [INFO ] [T:1] [ModLoader] [Map] Sample Plugin: feature "${title}" is not in this game version: C::D`;
  assert.equal(judge(`${good}\n${absent('Two')}\n${absent('One')}`, boot).featuresOff, 2);
});

test('only a Steam load error excuses an earlier attempt', () => {
  assert.equal(judge(good, { ...boot, attempts: [attempt(true), attempt(false)] }).reason, 'OK');
  const r = judge(good, { ...boot, attempts: [attempt(false), attempt(false)] });
  assert.deepEqual([r.reason, r.crash], ['EARLIER_ATTEMPT_LOST', true]);
  assert.equal(judge(good, { ...boot, attempts: [attempt(true), attempt(false), attempt(false)] }).reason, 'EARLIER_ATTEMPT_LOST');
  for (const attempts of [undefined, null, [], 'x', [null], [{ n: 1 }], [{ steam_load_error: 'true' }, attempt(false)]]) {
    assert.equal(judge(good, { ...boot, attempts }).reason, 'ATTEMPTS_UNREADABLE', JSON.stringify(attempts));
  }
  assert.ok(read('ci/client-rig-launch.ps1').includes('steam_load_error = $_.load_error'), 'the field the rig writes');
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

const installReasons = [
  ['LOGIN_REJECTED', 'Steam rejected the saved CI login: run steam-ci-login.ps1 -Renew'],
  ['RATE_LIMITED', 'Steam rate-limited the CI login; run the rig again later'],
  ['NO_LICENSE', 'The CI Steam account does not own StarRupture (app 1631270)'],
  ['WRONG_BUILD', "Steam installed the wrong thing for branch some_branch: branch '', build ''"],
  ['WRONG_BUILD', "Steam installed the wrong thing for branch v.0.3: branch 'public', build '123'"],
  ['NOT_INSTALLED', 'The game client did not install'],
];

test('a failed install maps to one fixed code, anything else to OTHER', () => {
  for (const [want, text] of installReasons) {
    assert.equal(installCode(text), want);
    assert.equal(installCode(`\uFEFF${text}\r\n`), want, 'as PowerShell writes the file');
    for (const bad of [`${text}\nsecond line`, `first line\n${text}`, `${text} and more`, `x ${text}`]) assert.equal(installCode(bad), 'OTHER', bad);
  }
  for (const bad of ['', null, undefined, 'FAILED (Service Unavailable)', 'LOGIN_REJECTED', 'some\nother\nmessage']) assert.equal(installCode(bad), 'OTHER');
  const rig = read('ci/client-rig-launch.ps1');
  for (const s of [installReasons[0][1], installReasons[1][1], 'The CI Steam account does not own StarRupture (app $appId)',
    "Steam installed the wrong thing for branch ${Branch}: branch '$beta', build '$build'", 'The game client did not install']) assert.ok(rig.includes(s), s);
});

test('the command prints the code and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pinned-'));
  try {
    const file = join(dir, 'rig-reason.txt');
    const run = () => {
      const p = spawnSync(process.execPath, [join(root, 'ci/pinned-launch-judge.mjs'), '--install-code', file], { encoding: 'utf8', windowsHide: true });
      return [p.status, p.stdout, p.stderr];
    };
    assert.deepEqual(run(), [0, 'OTHER\n', ''], 'no file');
    writeFileSync(file, 'private text\nsecond private line\n');
    assert.deepEqual(run(), [0, 'OTHER\n', '']);
    writeFileSync(file, `${installReasons[0][1]}\r\n`);
    assert.deepEqual(run(), [0, 'LOGIN_REJECTED\n', '']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const install = steps[at('Install the game client')];
  const allowed = install.match(/-cnotin (.*)\) \{ \$code = 'OTHER' \}/)[1].match(/[A-Z_]+/g);
  assert.deepEqual(allowed, [...new Set(installReasons.map(([c]) => c))]);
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

test('only the account id token outlives the login, and Windows tar unpacks', () => {
  const pattern = String.raw`'\[U:1:(\d+)\]'`;
  assert.ok(read('ci/client-rig-launch.ps1').includes(pattern), 'the pattern the launch reads');
  const drop = steps[at('Remove the login before the source arrives')];
  assert.ok(drop.includes(pattern));
  assert.ok(drop.indexOf('-Value $m.Value') >= 0 && drop.indexOf('-Value $m.Value') < drop.indexOf('./ci/steam-cleanup.ps1 -InstallDir'));
  assert.ok(drop.indexOf('::add-mask::') < drop.indexOf('Set-Content'));
  const launch = steps[at('Launch the game client')];
  assert.ok(launch.indexOf('Copy-Item -LiteralPath $account') < launch.indexOf('client-rig-launch.ps1 -Phase Launch'));
  const last = steps[at('Remove Steam, the login and the source')];
  for (const f of ['pinned-account.txt', String.raw`C:\steamcmd\logs\console_log.txt`]) assert.ok(last.includes(f), f);
  assert.ok(!/GITHUB_(ENV|OUTPUT)/.test(drop + launch));
  assert.ok(steps[at('Fetch the source')].includes(String.raw`& "$env:SystemRoot\System32\tar.exe" -xzf`));
});

test('nothing is uploaded or cached, and script output goes to files', () => {
  assert.ok(!/upload-artifact|actions\/cache|cache:|GITHUB_STEP_SUMMARY: |>> \$env:GITHUB_STEP_SUMMARY/.test(code));
  for (const s of steps) {
    for (const line of s.split('\n').filter((l) => /(client-rig-launch|steam-cleanup)\.ps1 -|msbuild \$sln/.test(l))) assert.match(line, /\*> /, line);
  }
});

// The words are read from the files that already hold them, so that this one spells none.
test('no private plugin or branch name is in the new files', () => {
  const options = read('.github/workflows/sr-private-check.yml').match(/\n {6}plugin:\n(?:.*\n)*? {8}options:\n((?: {10}- .*\n)+)/)[1];
  const plugins = [...options.matchAll(/- (\S+)/g)].map((m) => m[1].replace(/^(StarRupture-Plugin-|sr-)/, '').split(/(?<=[a-z])(?=[A-Z])|[_-]/));
  assert.ok(plugins.length > 0 && plugins.some((p) => p.length > 1));
  const branches = JSON.parse(read('.github/sr-pipeline/rig-branches.json')).map((b) => b.split('_')).filter((p) => p.includes('test'));
  assert.equal(branches.length, 1);
  const pairs = branches[0].slice(1).map((part, i) => [branches[0][i], part]);
  assert.ok(pairs.length > 0);
  const words = [...plugins, ...pairs].map((parts) => new RegExp(parts.join('[\\s_-]*'), 'i'));
  for (const f of ['.github/workflows/sr-pinned-launch.yml', 'ci/pinned-launch-judge.mjs', 'ci/pinned-launch.test.mjs']) {
    for (const rx of words) assert.ok(!rx.test(read(f)), `${f} ${rx}`);
  }
});

test('the node test workflow runs this file', () => {
  assert.ok(read('.github/workflows/sr-node-tests.yml').includes('ci/pinned-launch.test.mjs'));
});
