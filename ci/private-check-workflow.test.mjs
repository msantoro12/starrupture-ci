// Tests for .github/workflows/sr-private-check.yml, the one workflow that fetches and builds a
// private plugin, in a public repository.
//
//   node --test ci/private-check-workflow.test.mjs
//
// Reads the workflows as text, and runs the scripts of the input check, the build and the scan
// against stand-ins for msbuild and the scanner.

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const wfDir = join(here, '..', '.github', 'workflows');
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const wf = read(join(wfDir, 'sr-private-check.yml'));
const code = wf.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const TOKEN = 'SR_READ_TOKEN_STARRUPTURE_MODLOADER';

const jobsText = code.slice(code.indexOf('\njobs:\n') + 7);
const [scanner, scan, ...more] = jobsText.split(/\n(?= {2}[a-z][\w-]*:\n)/);
const steps = scan.split(/\n(?= {6}- )/).slice(1);
const at = (name) => {
  const i = steps.findIndex((s) => s.startsWith(`      - name: ${name}\n`));
  assert.ok(i >= 0, `step "${name}" exists`);
  return i;
};

test('dispatched by hand only, from main only, with fixed choices', () => {
  const on = code.slice(code.indexOf('\non:\n') + 5, code.indexOf('\npermissions: {}'));
  assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]), ['workflow_dispatch']);
  assert.deepEqual([...on.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1]), ['plugin', 'ref', 'branch']);
  assert.deepEqual([...on.matchAll(/^ {10}- (\S+)/gm)].map((m) => m[1]), ['sr-bestbuilder', 'sr-perftuner', 'public', 'public_test_branch']);
  assert.equal(more.length, 0, 'two jobs');
  for (const j of [scanner, scan]) {
    assert.match(j, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
    assert.match(j, /^ {4}permissions:\n {6}contents: read$/m);
  }
  assert.ok(!/\$\{\{[^}]*inputs\./.test(jobsText.replace(/^ +(?:PLUGIN|REF|BRANCH): \$\{\{ inputs\.\w+ \}\}$/gm, '').replace(/steps\.inputs\./g, '')), 'a raw input reaches the jobs only through the checked step');
});

test('the token is named in one step of one job, and by no other workflow but the read proof', () => {
  assert.equal(wf.slice(wf.indexOf('\njobs:\n')).split(TOKEN).length - 1, 1);
  const s = steps[at('Check out the private plugin')];
  assert.match(s, /uses: actions\/checkout@/);
  assert.ok(s.includes(`token: \${{ secrets.${TOKEN} }}`));
  assert.match(s, /repository: \$\{\{ steps\.inputs\.outputs\.repo \}\}/);
  assert.match(s, /ref: refs\/heads\/\$\{\{ steps\.inputs\.outputs\.ref \}\}/);
  assert.match(s, /persist-credentials: false/);
  assert.match(s, /submodules: false/);
  const naming = readdirSync(wfDir).filter((f) => read(join(wfDir, f)).includes(TOKEN)).sort();
  assert.deepEqual(naming, ['sr-private-check.yml', 'sr-private-read-proof.yml']);
});

test('secrets: the scanner job has none, the Steam login reaches the install only', () => {
  assert.ok(!/secrets\.|environment:/.test(scanner));
  assert.match(scan, /^ {4}environment: private-read$/m);
  assert.ok(!/secrets:|secrets\[|toJSON\(secrets/i.test(code));
  assert.deepEqual([...code.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), ['STEAM_CI_USERNAME', 'STEAM_CI_LOGIN_CACHE', TOKEN]);
  const install = steps[at('Install the game client')];
  assert.match(install, /secrets\.STEAM_CI_USERNAME[\s\S]*secrets\.STEAM_CI_LOGIN_CACHE/);
});

test('the login is removed before anything is fetched, built or scanned; the plugin is removed at the end', () => {
  const cleanup = at('Remove Steam and the login from the runner');
  assert.equal(cleanup, at('Install the game client') + 1);
  assert.match(steps[cleanup], /if: always\(\)[\s\S]*-Phase Login\n\s+exit \$LASTEXITCODE/);
  const order = [cleanup, at('Check the scanner'), at('Check out the private plugin'), at('Build the plugin (Client Release)'), at('Scan the plugin'), at('Remove the plugin and the Steam folder')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(order.at(-1), steps.length - 1);
  assert.match(steps.at(-1), /if: always\(\)[\s\S]*'private-src'[\s\S]*Remove-Item[\s\S]*-Phase Folder/);
  // Only the two cleanups run after a failure: a failed login removal stops the fetch.
  assert.equal(steps.filter((s) => /^ {8}if:/m.test(s)).length, 2);
  assert.ok(!/continue-on-error/.test(code));
});

test('nothing of the plugin leaves the scan job', () => {
  assert.ok(!/upload-artifact|actions\/cache|cache:|GITHUB_STEP_SUMMARY|gh (pr|issue|release|api)|git push|outputs:/.test(scan));
  const upload = scanner.slice(scanner.indexOf('upload-artifact'));
  assert.match(upload, /path: loader\/build\/tools\/sr-aobscan-client\.exe\n/);
  assert.equal(code.split('upload-artifact').length - 1, 1);
});

test('actions, the loader and both SDKs are pinned to full commits; no checkout keeps credentials', () => {
  for (const m of code.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/);
  for (const k of ['LOADER_SHA', 'PLUGIN_SDK_SHA', 'GAME_SDK_SHA']) assert.match(code, new RegExp(`^ {2}${k}: [0-9a-f]{40}$`, 'm'));
  const refs = [...code.matchAll(/^ {10}ref: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(refs, ['LOADER_SHA', 'PLUGIN_SDK_SHA', 'GAME_SDK_SHA', 'LOADER_SHA'].map((k) => `\${{ env.${k} }}`).concat('refs/heads/${{ steps.inputs.outputs.ref }}'));
  assert.equal(code.split('actions/checkout@').length - 1, code.split('persist-credentials: false').length - 1);
});

test('the node test workflow runs this file', () => {
  assert.ok(read(join(wfDir, 'sr-node-tests.yml')).includes('ci/private-check-workflow.test.mjs'));
});

// ---- the scripts, run --------------------------------------------------------------------

const shell = ['pwsh', 'powershell'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true }).status === 0);
// The build and the scan use Windows paths, as the runner that runs them does.
const windows = { skip: !(shell && process.platform === 'win32') };

// The `run:` block of a step of the scan job.
const script = (name) => {
  const s = steps[at(name)];
  return s.slice(s.indexOf('run: |\n') + 7).split('\n').map((l) => l.slice(10)).join('\n');
};
const run = (dir, text, env = {}, cwd = dir) => {
  const file = join(dir, 'step.ps1');
  writeFileSync(file, `$ErrorActionPreference = 'Stop'\n${text}`);
  const r = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file],
    { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, GITHUB_WORKSPACE: dir, RUNNER_TEMP: dir, ...env } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};
const workspace = (t, files) => {
  const dir = mkdtempSync(join(tmpdir(), 'private-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  mkdirSync(join(dir, 'ci'), { recursive: true });
  copyFileSync(join(here, 'scan-gate.ps1'), join(dir, 'ci', 'scan-gate.ps1'));
  return dir;
};

test('the input check takes the two plugins and plain branch names only', { skip: !shell }, (t) => {
  const dir = workspace(t, {});
  const check = (PLUGIN, REF, BRANCH = 'public') => run(dir, script('Check the inputs'), { PLUGIN, REF, BRANCH, GITHUB_OUTPUT: join(dir, 'out.txt') }).status;
  assert.equal(check('sr-bestbuilder', 'feat/build-anywhere'), 0);
  assert.equal(check('sr-perftuner', 'gss/plugin-work', 'public_test_branch'), 0);
  assert.notEqual(check('sr-other', 'main'), 0);
  assert.notEqual(check('SR-BestBuilder', 'main'), 0);
  assert.notEqual(check('sr-bestbuilder', 'a b'), 0);
  assert.notEqual(check('sr-bestbuilder', 'main\n'), 0);
  assert.notEqual(check('sr-bestbuilder', 'main', 'beta'), 0);
});

test('the build prints error lines only', windows, (t) => {
  const dir = workspace(t, {
    'private-src/p.sln': '',
    'loader-interface/StarRupture-ModLoader-Core/plugins/plugin_interface.h': 'x',
    'plugin-sdk/include/plugin_interface.h': 'y',
  });
  const stub = (exit, dll) => `function msbuild {
  'secret.cpp(3): warning C4100: quiet-warning'
  '    int secretSource = 1;'
  '::stop-commands::x secret.cpp(4): error C2065: name: undeclared identifier'
  ${dll ? "New-Item -ItemType File -Force 'build\\Client Release\\Plugins\\p.dll' | Out-Null" : ''}
  cmd /c exit ${exit}
}
`;
  const build = (exit, dll) => run(dir, stub(exit, dll) + script('Build the plugin (Client Release)'), {}, join(dir, 'private-src'));
  const bad = build(1, false);
  assert.equal(bad.status, 1);
  assert.match(bad.out, /error C2065/);
  assert.ok(!/quiet-warning|secretSource|::stop-commands/.test(bad.out), bad.out);
  assert.equal(build(0, true).status, 0);
});

test('the scan is green for PASS, NONE and GAME-CALL only, and shows no plugin output', windows, (t) => {
  const dir = workspace(t, {
    'install/Game/Binaries/Win64/Game-Win64-Shipping.exe': '',
    'private-src/build/Client Release/Plugins/p.dll': '',
    'scanner/stub.ps1': "[Console]::Error.WriteLine('plugin-own-log')\nGet-Content $env:STUB_JSON -Raw\nexit [int]$env:STUB_EXIT\n",
  });
  const text = script('Scan the plugin').replace('scanner\\sr-aobscan-client.exe', 'scanner\\stub.ps1');
  const scanned = (body, exit = 0, repo = 'StarRupture-ModLoader/sr-bestbuilder') => {
    writeFileSync(join(dir, 'result.json'), body);
    return run(dir, text, { INSTALL_DIR: join(dir, 'install'), REPO: repo, STUB_JSON: join(dir, 'result.json'), STUB_EXIT: String(exit) });
  };
  const result = (verdict) => JSON.stringify({ verdict, summary: { total: 1 }, patterns: [{ name: 'Pat', result: 'OK', required: true }] });
  for (const v of ['PASS', 'NONE', 'GAME-CALL']) assert.equal(scanned(result(v)).status, 0, v);
  const pass = scanned(result('PASS'));
  assert.match(pass.out, /Verdict: PASS[\s\S]*OK Pat/);
  assert.ok(!pass.out.includes('plugin-own-log'), pass.out);
  for (const v of ['FAIL', 'CRASH', 'REFUSED', 'pass']) assert.equal(scanned(result(v)).status, 1, v);
  assert.equal(scanned(result('PASS'), 2).status, 1);
  assert.equal(scanned('not json').status, 1);
  assert.notEqual(scanned(result('PASS'), 0, 'someone/else').status, 0);
});
