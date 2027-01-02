// Tests for .github/workflows/sr-private-check.yml, the one workflow that fetches and builds a
// private plugin, in a public repository.
//
//   node --test ci/private-check-workflow.test.mjs
//
// Reads the workflows as text, and runs the scripts of the input check, the checkout, the build and the
// scan against stand-ins for git, msbuild and the scanner whose output names things a log must not.

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.deepEqual([...on.matchAll(/^ {10}- (\S+)/gm)].map((m) => m[1]), ['StarRupture-Plugin-BestBuilder', 'sr-perftuner', 'public', 'public_test_branch']);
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
  assert.ok(!/uses:/.test(s), 'no action prints what it checks out');
  assert.ok(s.includes(`SR_TOKEN: \${{ secrets.${TOKEN} }}`));
  assert.match(s, /REPO: \$\{\{ steps\.inputs\.outputs\.repo \}\}/);
  assert.match(s, /REF: \$\{\{ steps\.inputs\.outputs\.ref \}\}/);
  // The token goes to git in the environment: no git command line or URL holds it.
  const gits = s.split('\n').filter((l) => /(^|\{ )\s*git /.test(l));
  assert.equal(gits.length, 3);
  for (const line of gits) assert.ok(!/TOKEN|basic|@/.test(line), line);
  assert.ok(!/submodule/.test(s));
  const naming = readdirSync(wfDir).filter((f) => read(join(wfDir, f)).includes(TOKEN)).sort();
  assert.deepEqual(naming, ['sr-pinned-launch.yml', 'sr-private-check.yml', 'sr-private-read-proof.yml']);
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
  // The scan job names the run summary only to take it away from the plugin's code.
  const rest = scan.replace(/^ +Remove-Item Env:.*$/gm, '');
  assert.ok(!/upload-artifact|actions\/cache|cache:|GITHUB_STEP_SUMMARY|gh (pr|issue|release|api)|git push|outputs:/.test(rest));
  const upload = scanner.slice(scanner.indexOf('upload-artifact'));
  assert.match(upload, /path: loader\/build\/tools\/sr-aobscan-client\.exe\n/);
  assert.equal(code.split('upload-artifact').length - 1, 1);
});

test('actions, the loader and both SDKs are pinned to full commits; no checkout keeps credentials', () => {
  for (const m of code.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/);
  for (const k of ['LOADER_SHA', 'PLUGIN_SDK_SHA', 'GAME_SDK_SHA']) assert.match(code, new RegExp(`^ {2}${k}: [0-9a-f]{40}$`, 'm'));
  const refs = [...code.matchAll(/^ {10}ref: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(refs, ['LOADER_SHA', 'PLUGIN_SDK_SHA', 'GAME_SDK_SHA', 'LOADER_SHA'].map((k) => `\${{ env.${k} }}`));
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
  assert.equal(check('StarRupture-Plugin-BestBuilder', 'feat/build-anywhere'), 0);
  assert.equal(check('sr-perftuner', 'gss/plugin-work', 'public_test_branch'), 0);
  assert.notEqual(check('sr-other', 'main'), 0);
  assert.notEqual(check('sr-bestbuilder', 'main'), 0);
  assert.notEqual(check('StarRupture-Plugin-GoToItem', 'main'), 0);
  assert.notEqual(check('starrupture-plugin-bestbuilder', 'main'), 0);
  assert.notEqual(check('StarRupture-Plugin-BestBuilder', 'a b'), 0);
  assert.notEqual(check('StarRupture-Plugin-BestBuilder', 'main\n'), 0);
  assert.notEqual(check('StarRupture-Plugin-BestBuilder', 'main', 'beta'), 0);
});

// Names a log must never show: a file, identifiers, a path, a pattern, its bytes, a game call, a commit subject.
const SECRETS = /secretFile|SecretClass|secretVar|C:\\secret|SecretPattern|48 8B 05|SecretGameCall|Secret commit subject|secret-path/i;
// What a step redirected to a file: UTF-16 from Windows PowerShell, UTF-8 from pwsh.
const readLog = (p) => {
  const b = readFileSync(p);
  return b.toString(b[0] === 0xff && b[1] === 0xfe ? 'utf16le' : 'utf8');
};

test('the checkout step prints no git output and gives git the token in the environment only', windows, (t) => {
  const dir = workspace(t, {});
  const stub = (exit) => `function git {
  "From secret-path Secret commit subject secretFile.cpp args=$args"
  if ($env:GIT_CONFIG_VALUE_0 -notlike 'AUTHORIZATION: basic *') { cmd /c exit 99; return }
  Write-Error 'error: unable to create file SecretClass.cpp'
  cmd /c exit ${exit}
}
`;
  const checkout = (exit) => run(dir, stub(exit) + script('Check out the private plugin'), { SR_TOKEN: 'tok', REPO: 'o/r', REF: 'main' });
  for (const [exit, status] of [[0, 0], [128, 1]]) {
    const r = checkout(exit);
    assert.equal(r.status, status, r.out);
    assert.ok(!SECRETS.test(r.out), r.out);
  }
  assert.match(readLog(join(dir, 'private-git.log')), /secretFile\.cpp/, 'git writes to the file on the runner');
  assert.match(checkout(128).out, /the plugin checkout failed \(git exit 128\)/);
  const thrown = run(dir, "function git { throw 'secretFile.cpp' }\n" + script('Check out the private plugin'), { SR_TOKEN: 'tok' });
  assert.equal(thrown.status, 1);
  assert.ok(!SECRETS.test(thrown.out), thrown.out);
});

test('the build prints error codes and counts only', windows, (t) => {
  const dir = workspace(t, {
    'private-src/p.sln': '',
    'loader-interface/StarRupture-ModLoader-Core/plugins/plugin_interface.h': 'x',
    'plugin-sdk/include/plugin_interface.h': 'y',
  });
  const stub = (exit, dll) => `function msbuild {
  "C:\\secret\\secretFile.cpp(3): warning C4100: 'secretVar': unreferenced"
  '    int secretVar = SecretGameCall();'
  "::error file=secretFile.cpp::SecretClass"
  "secretFile.cpp(4): error C2065: 'secretVar': undeclared identifier"
  "secretFile.cpp(9): error C2065: 'SecretClass': undeclared identifier"
  'secretFile.obj : error LNK2019: unresolved external symbol SecretGameCall'
  'C:\\secret\\p.vcxproj(5,5): error MSB3073: The command "SecretGameCall" exited with code 1.'
  'secretFile.cpp(5): error SecretClass1234: custom'
  cmd /c "echo SecretClass on stderr 1>&2"
  "GITHUB_STEP_SUMMARY=[$env:GITHUB_STEP_SUMMARY]"
  ${dll ? "New-Item -ItemType File -Force 'build\\Client Release\\Plugins\\secretFile.dll' | Out-Null" : ''}
  cmd /c exit ${exit}
}
`;
  const build = (exit, dll, before = '') => run(dir, before + stub(exit, dll) + script('Build the plugin (Client Release)'), { GITHUB_STEP_SUMMARY: 'summary.md' }, join(dir, 'private-src'));
  const bad = build(1, false);
  assert.equal(bad.status, 1);
  assert.match(bad.out, /msbuild exit 1; error codes: C2065 x2, LNK2019 x1, MSB3073 x1\r?\n/);
  assert.ok(!SECRETS.test(bad.out), bad.out);
  const log = readLog(join(dir, 'private-msbuild.log'));
  assert.match(log, /SecretClass on stderr/);
  assert.match(log, /GITHUB_STEP_SUMMARY=\[\]/, 'no command file reaches the build');
  const good = build(0, true);
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /msbuild exit 0; error codes: /);
  assert.ok(!SECRETS.test(good.out), good.out);
  // A script error quotes paths and source lines: only the fixed message shows.
  const thrown = build(0, false, "function Copy-Item { throw 'C:\\secret\\secretFile.cpp SecretClass' }\n");
  assert.equal(thrown.status, 1);
  assert.match(thrown.out, /the build step failed/);
  assert.ok(!SECRETS.test(thrown.out), thrown.out);
});

test('the scan is green for PASS, NONE and GAME-CALL only, and prints the verdict and counts only', windows, (t) => {
  const dir = workspace(t, {
    'install/Game/Binaries/Win64/Game-Win64-Shipping.exe': '',
    'private-src/build/Client Release/Plugins/p.dll': '',
    'scanner/stub.ps1': "Write-Error 'SecretClass own log'\nGet-Content $env:STUB_JSON -Raw\nexit [int]$env:STUB_EXIT\n",
  });
  const text = script('Scan the plugin').replace('scanner\\sr-aobscan-client.exe', 'scanner\\stub.ps1');
  const scanned = (body, exit = 0, repo = 'StarRupture-ModLoader/StarRupture-Plugin-BestBuilder') => {
    writeFileSync(join(dir, 'result.json'), body);
    return run(dir, text, { INSTALL_DIR: join(dir, 'install'), REPO: repo, STUB_JSON: join(dir, 'result.json'), STUB_EXIT: String(exit) });
  };
  const result = (verdict, summary = { total: 2, ok: 1, missing: 1, ambiguous: 0, failing: 1, SecretClass: 'SecretClass' }) => JSON.stringify({
    verdict, summary, note: 'SecretGameCall stopped',
    patterns: [{ name: 'SecretPattern', result: 'OK', required: true }, { pattern: '48 8B 05', result: 'MISSING' }],
  });
  for (const v of ['PASS', 'NONE', 'GAME-CALL']) assert.equal(scanned(result(v)).status, 0, v);
  const pass = scanned(result('PASS'));
  assert.match(pass.out, /Verdict: PASS \(scanner exit 0\)[\s\S]*Summary: total 2, ok 1, missing 1, ambiguous 0, failing 1\r?\n/);
  assert.ok(!SECRETS.test(pass.out), pass.out);
  for (const v of ['FAIL', 'CRASH', 'REFUSED', 'pass', 'SecretClass']) {
    const r = scanned(result(v, { total: 'SecretClass' }));
    assert.equal(r.status, 1, v);
    assert.ok(!SECRETS.test(r.out), r.out);
  }
  assert.equal(scanned(result('PASS'), 2).status, 1);
  assert.equal(scanned('SecretClass not json').status, 1);
  const refused = scanned(result('PASS'), 0, 'someone/SecretClass');
  assert.equal(refused.status, 1);
  assert.ok(!SECRETS.test(refused.out), refused.out);
});

// Every job that signs in to Steam waits in one group, and no waiting one is replaced.
test('every job given the Steam login is in the group sr-client-rig with queue: max, and nothing around it holds that group', () => {
  const steam = [];
  for (const f of readdirSync(wfDir)) {
    const body = read(join(wfDir, f)).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const [head, jobs] = body.split(/\njobs:\n/);
    assert.ok(!/sr-client-rig(\n|$)/.test(head.match(/\nconcurrency:\n.*/)?.[0] ?? ''), `${f}: a workflow-level group would deadlock its own jobs`);
    for (const j of jobs.split(/\n(?= {2}[A-Za-z][\w-]*:\n)/)) {
      const name = `${f} ${j.match(/^ {2}([\w-]+):/m)?.[1]}`;
      const group = /\n {4}concurrency:\n {6}group: sr-client-rig\n {6}cancel-in-progress: false\n {6}queue: max(\n|$)/.test(j);
      if (/\n {4}uses: /.test(j)) { assert.ok(!/group: sr-client-rig/.test(j), `${name}: a caller holding the group would deadlock the called job`); continue; }
      if (/\$\{\{ secrets\.STEAM_CI_LOGIN_CACHE \}\}/.test(j)) { steam.push(name); assert.ok(group, name); }
      else assert.ok(!/group: sr-client-rig\n/.test(j), `${name} holds the Steam group without the login`);
    }
  }
  assert.deepEqual(steam.sort(), ['sr-client-check.yml check', 'sr-client-rig.yml rig', 'sr-data-extract.yml extract', 'sr-layout-scan.yml scan', 'sr-pinned-launch.yml launch', 'sr-private-check.yml scan', 'sr-symbol-lookup.yml lookup']);
});

test('the final cleanup names nothing it cannot remove', windows, (t) => {
  const dir = workspace(t, { 'private-src/secretFile.cpp': 'x', 'private-msbuild.log': 'SecretClass' });
  const lock = "$held = [IO.File]::Open((Join-Path $PWD 'private-src/secretFile.cpp'), 'Open', 'Read', 'None')\n";
  const r = run(dir, lock + script('Remove the plugin and the Steam folder'));
  assert.equal(r.status, 0, r.out);
  assert.ok(!SECRETS.test(r.out), r.out);
  assert.ok(existsSync(join(dir, 'private-src', 'secretFile.cpp')), 'the removal did fail');
  assert.ok(!existsSync(join(dir, 'private-msbuild.log')));
});
