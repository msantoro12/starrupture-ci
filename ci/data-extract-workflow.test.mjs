// Tests for the data-extract workflow (.github/workflows/sr-data-extract.yml) and for how the
// client rig relates to it.
//
//   node --test ci/data-extract-workflow.test.mjs
//
// Reads the workflows and the launch script as text: the rig never runs a payload, the
// pull_request trigger reaches only the secret-free build job, the Steam job is never started
// by a pull request, and the payload path is checked before anything is installed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(here, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const extract = read('.github', 'workflows', 'sr-data-extract.yml');
const rig = read('.github', 'workflows', 'sr-client-rig.yml');
// The launch script without its comment lines: a call that is commented out must not count.
const launch = read('ci', 'client-rig-launch.ps1').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const noComments = (s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const at = extract.indexOf('\njobs:\n');
const header = noComments(extract.slice(0, at));
const jobs = noComments(extract.slice(at));
const buildAt = jobs.indexOf('\n  build:\n');
const extractAt = jobs.indexOf('\n  extract:\n');
assert.ok(buildAt >= 0 && extractAt > buildAt, 'the workflow has a build job, then an extract job');
const buildJob = jobs.slice(buildAt, extractAt);
const diffAt = jobs.indexOf('\n  sdk-diff:\n');
assert.ok(diffAt > extractAt, 'the parameter diff job comes after the extract job');
const extractJob = jobs.slice(extractAt, diffAt);
const diffJob = jobs.slice(diffAt);

test('the client rig workflow never passes -PayloadScript', () => {
  assert.ok(!/-Payload/i.test(rig), 'sr-client-rig.yml must not pass -PayloadScript (or an abbreviation of it)');
  assert.match(rig, /client-rig-launch\.ps1/, 'the rig still runs the launch script');
});

test('only the data-extract workflow passes -PayloadScript, and only in its extract job', () => {
  assert.ok(!/PayloadScript/.test(buildJob), 'the build job does not launch anything');
  assert.match(extractJob, /-Phase Launch [^\n]*-PayloadScript \.\/ci\/data\/dump-usmap\.ps1/);
  assert.equal(extractJob.match(/-PayloadScript/g).length, 1, 'one launch with a payload');
});

test('the launch script checks the payload path against the workspace before anything runs', () => {
  assert.match(launch, /function Resolve-PayloadScript\b/);
  assert.match(launch, /Resolve-PayloadScript \$PayloadScript \$env:GITHUB_WORKSPACE/);
  // The call sits inside the try, ahead of the Install / Launch switch.
  const call = launch.indexOf('Resolve-PayloadScript $PayloadScript $env:GITHUB_WORKSPACE');
  const sw = launch.indexOf('switch ($Phase)');
  assert.ok(call > 0 && sw > call, 'resolved before the phase runs');
  assert.ok(launch.lastIndexOf('\ntry {', call) > launch.lastIndexOf('\nfunction ', call), 'inside the try block');
  // The validator refuses what the owner named: URLs, paths outside the workspace, links.
  const fn = launch.slice(launch.indexOf('function Resolve-PayloadScript'), launch.indexOf('function Find-GameDialog'));
  assert.match(fn, /\[A-Za-z\]\[A-Za-z0-9\+\.-\]\+:/, 'a URL scheme is refused');
  assert.match(fn, /StartsWith\(\$base \+/, 'a path outside the workspace is refused');
  assert.match(fn, /LinkType/, 'a link is refused');
  assert.match(fn, /ReparsePoint/, 'a junction or symlink in a parent directory is refused');
  assert.match(fn, /\.ps1/, 'only a .ps1 is accepted');
  // And the -Check run exercises it.
  assert.match(launch, /the payload path '\$bad' was accepted/);
  assert.match(launch, /a path through a junction was accepted/);
});

test('triggers: pull_request only for the build-only check, never pull_request_target or push', () => {
  const on = header.slice(header.indexOf('\non:\n'), header.indexOf('\npermissions:'));
  assert.match(on, /\n {2}pull_request:\n/);
  assert.match(on, /\n {2}workflow_dispatch:\n/);
  assert.match(on, /\n {2}workflow_call:\n/);
  for (const bad of ['pull_request_target', 'push', 'schedule', 'workflow_run', 'issue_comment']) {
    assert.ok(!new RegExp(`\\n {2}${bad}:`).test(on), `no ${bad} trigger`);
  }
  assert.match(on, /pull_request:\n {4}paths:\n(?: {6}- .*\n)+/, 'the pull_request trigger is path-filtered');
});

test('permissions: contents read for the whole workflow, nothing wider anywhere', () => {
  assert.match(header, /\npermissions:\n {2}contents: read\n/);
  const grants = [...jobs.matchAll(/^ +permissions:\n((?: {6,}[a-z-]+: .*\n)+)/gm)].flatMap((m) => m[1].trim().split('\n').map((l) => l.trim()));
  assert.ok(grants.length > 0);
  for (const g of grants) assert.equal(g, 'contents: read', `job grant ${g}`);
  assert.ok(!/^ +[a-z-]+: (write|write-all)\s*$/m.test(header + jobs), 'no write grant');
});

test('the Steam job is never started by a pull request, on top of the environment rule', () => {
  const head = extractJob.slice(0, extractJob.indexOf('\n    steps:\n'));
  assert.match(head, /\n {4}if: github\.event_name != 'pull_request' && !inputs\.build_only\n/);
  assert.match(head, /\n {4}environment: steam-client\n/);
  assert.match(head, /\n {4}needs: build\n/);
  assert.ok(!/\n {4}environment:/.test(buildJob), 'the build job has no environment');
});

test('the build job (the one a pull request runs) reads no secret and no secret reaches it', () => {
  const head = header + buildJob;
  assert.ok(!/\bsecrets\./.test(head), 'no secrets.* expression above the extract job');
  assert.ok(!/\bsecrets:\s*inherit/.test(head), 'no secrets: inherit');
  assert.ok(!/STEAM_(USER|CACHE|CI_)/.test(buildJob), 'no Steam login name in the build job');
  // The one token use is the read-only job token, for the compare call on the public planner repo.
  const tokenSteps = buildJob.split('\n      - ').filter((s) => /\bGITHUB_TOKEN\b|github\.token/.test(s));
  assert.equal(tokenSteps.length, 1, 'one step is given the job token');
  assert.ok(tokenSteps[0].startsWith('name: Check the extractor is on planner main\n'), 'and it is the reachability check');
  assert.ok(!/\bsecrets\b/.test(buildJob.replace(/#.*$/gm, '')), 'the build job never names the secrets context');
  // The secrets are read only in the extract job, and only for the login-holding steps.
  assert.ok(/\bsecrets\.STEAM_CI_LOGIN_CACHE\b/.test(extractJob));
  // Every checkout drops its credentials.
  const checkouts = buildJob.match(/actions\/checkout@/g).length;
  assert.equal(buildJob.match(/persist-credentials: false/g).length, checkouts);
});

test('the extractor runs only after a successful cleanup', () => {
  const s = extractJob.split('\n      - ').find((x) => x.startsWith('name: Run the extractor\n'));
  assert.ok(s, 'the extractor step exists');
  assert.match(s, /\n {8}if: always\(\) && steps\.usmap\.outputs\.ok == 'true' && steps\.cleanup\.outcome == 'success'\n/);
  assert.ok(extractJob.indexOf('id: cleanup') < extractJob.indexOf('id: extract'), 'cleanup comes first');
});

test('step order: login removal, extractor, leak gate, upload, then the folder removal', () => {
  const names = [...extractJob.matchAll(/\n {6}- name: (.*)\n/g)].map((m) => m[1]);
  const at = (n) => { const i = names.indexOf(n); assert.ok(i >= 0, `step ${n} exists`); return i; };
  const order = ['Launch the game and dump', 'Remove Steam and the login from the runner', 'Run the extractor', 'Leak gate', 'Upload the usmap and the extract', 'Remove the Steam folder', 'Outputs and result'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'steps run in that order');
  // The login step is the fatal one and only removes the login; the folder step is warn-only and always runs.
  const login = stepOf(extractJob, 'Remove Steam and the login from the runner');
  assert.match(login, /\n {8}if: always\(\)\n/);
  assert.match(login, /steam-cleanup\.ps1 -InstallDir \$env:INSTALL_DIR -Phase Login\n\s+exit \$LASTEXITCODE/);
  const folder = stepOf(extractJob, 'Remove the Steam folder');
  assert.match(folder, /\n {8}if: always\(\)\n/);
  assert.match(folder, /steam-cleanup\.ps1 -InstallDir \$env:INSTALL_DIR -Phase Folder\n\s+exit 0\n?$/);
  assert.ok(!/continue-on-error/.test(login), 'a failed login removal fails the step');
});

test('the cleanup script: the login part is fatal and verified, the folder part retries and only warns', () => {
  const c = read('ci', 'steam-cleanup.ps1').replace(/^\s*#.*$/gm, '');
  assert.match(c, /ValidateSet\('All', 'Login', 'Folder'\)/);
  // Login: ssfn, config.vdf, loginusers.vdf, steamcmd and the registry go; each is checked afterwards; exit 1 on a leftover.
  for (const t of ['ssfn*', 'config.vdf', 'loginusers.vdf', 'C:\\steamcmd', 'HKCU:\\Software\\Valve']) assert.ok(c.includes(t), t);
  assert.match(c, /\$left = @\(Remove-WithRetry \$targets \$LoginRetrySec\)/);
  assert.match(c, /\$LoginRetrySec = 60/);
  // The reason goes to its own file (not the launch's rig-reason.txt) and names the item and the holder.
  assert.match(c, /rig-cleanup-reason\.txt/);
  assert.ok(!/rig-reason\.txt/.test(c), 'the cleanup never writes the launch reason file');
  assert.match(c, /\$heldBy = if \(\$holders\)/);
  assert.match(c, /\$holders = @\(\$roots \| ForEach-Object \{ Get-Locker/);
  // Steam's logs folder holds the account name, not a credential: it is not a Login target, it goes with the folder.
  const loginFn = c.slice(c.indexOf('function Remove-Login'), c.indexOf('function Remove-Folder'));
  assert.ok(!/'logs'/.test(loginFn), 'logs is not removed by the login part');
  assert.match(loginFn, /^function Remove-Login \{\r?\n    Stop-SteamProcesses\r?\n    Start-Sleep/, 'the login part stops every process first');
  // Both parts stop the client, its helpers, the service, the error reporter, the overlay, the game and the
  // redistributable helper, then anything whose image is under the Steam folder; retries; warns with the holder; exits 0.
  const stopFn = c.slice(c.indexOf('function Stop-SteamProcesses'), c.indexOf('function Remove-WithRetry'));
  for (const p of ['steam', 'gameoverlayui', 'StarRupture', 'vctip', 'Steam Client Service', 'net.exe stop', 'Wait-Process']) assert.ok(stopFn.includes(p), p);
  assert.match(stopFn, /\$_\.Path\.StartsWith\("\$steamDir\\"/, 'any process under the Steam folder');
  assert.match(c, /Stop-SteamProcesses\r?\n    \}\r?\n\}/, 'the processes are stopped again between tries');
  assert.match(c, /Start-Sleep -Seconds \$wait/);
  assert.match(c, /\$FolderRetrySec = 60/);
  assert.match(c, /::warning::[^\n]*held by: \$\(Get-Locker/);
  assert.ok(!/::error::[^\n]*Steam folder|exit 1[^\n]*Remove-Folder/.test(c));
  assert.match(c, /if \(\$Phase -eq 'Folder'\) \{ Remove-Folder \}\nif \(\$Phase -eq 'All'\) \{ Remove-Folder \}\nexit 0\s*$/);
  assert.match(c, /if \(-not \(Remove-Login\)\) \{[\s\S]*?exit 1\n    \}/);
});

test('the build steps that compile pinned sources have a timeout', () => {
  for (const name of ['Build Dumper-7', 'Build the extractor']) {
    const s = buildJob.split('\n      - ').find((x) => x.startsWith(`name: ${name}\n`));
    assert.ok(s, `step ${name} exists`);
    assert.match(s, /\n {8}timeout-minutes: \d+\n/, `${name} has a step timeout`);
  }
  assert.match(buildJob, /\n {4}timeout-minutes: \d+\n/, 'the build job has a timeout');
});

// ---- S1: the extractor must be reachable from planner main -------------------------------------

const stepOf = (job, name) => {
  const s = job.split('\n      - ').find((x) => x.startsWith(`name: ${name}\n`));
  assert.ok(s, `step ${name} exists`);
  return s;
};
// The text of a step's `run: |` block, de-indented.
const runBlock = (s) => s.slice(s.indexOf('run: |\n') + 'run: |\n'.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');

test('no default extractor sha for a run that holds the login; callers must pass one', () => {
  const dispatch = header.slice(header.indexOf('\n  workflow_dispatch:'), header.indexOf('\n  workflow_call:'));
  const call = header.slice(header.indexOf('\n  workflow_call:'));
  for (const [name, block] of [['dispatch', dispatch], ['call', call]]) {
    const inp = block.slice(block.indexOf('extractor_ref:'), block.indexOf('\n', block.indexOf('required:', block.indexOf('extractor_ref:'))) + 1 || undefined);
    assert.match(inp, /required: true/, `${name}: extractor_ref is required`);
    assert.ok(!/default:/.test(inp.split('\n').slice(0, 5).join('\n')), `${name}: extractor_ref has no default`);
  }
  // The only place a sha is written down is the pull-request compile check, guarded by the event.
  const shas = [...(buildJob + extractJob).matchAll(/'([0-9a-f]{40})'/g)].map((m) => m[1]);
  assert.deepEqual(shas, ['ffc6eebd98b589bc53942de29ef3e76bebda9521']);
  assert.match(buildJob, /EXTRACTOR_REF: \$\{\{ inputs\.extractor_ref \|\| \(github\.event_name == 'pull_request' && 'ffc6eebd98b589bc53942de29ef3e76bebda9521' \|\| ''\) \}\}/);
  assert.ok(!/ffc6eebd/.test(extractJob), 'the extract job never names a sha');
});

test('the build job checks the extractor against planner main, failing closed, before it checks it out', () => {
  const s = stepOf(buildJob, 'Check the extractor is on planner main');
  assert.match(s, /\n {8}if: env\.BUILD_ONLY != 'true'\n/, 'every run that can hold the login is checked');
  assert.match(s, /compare\/\$\(\$env:EXTRACTOR_REF\)\.\.\.main/, 'base is the sha, head is main');
  assert.match(s, /-notin 'identical', 'ahead'/, 'accepted: identical or ahead');
  assert.match(s, /\$LASTEXITCODE -ne 0 -or -not \$status\) \{ throw /, 'an API error stops the run');
  assert.ok(buildJob.indexOf('Check the extractor is on planner main') < buildJob.indexOf('Check out the extractor'), 'checked before checkout');
  assert.ok(buildJob.indexOf('Check the inputs') < buildJob.indexOf('Check the extractor is on planner main'));
});

test('the workflow is honest about the secrets: trust comes from the reachability check', () => {
  assert.ok(!/no secret in reach/i.test(extract), 'no claim that no secret is in reach');
  assert.match(extract, /# TRUST\./);
  assert.match(extract, /stay\n# in its memory for the whole job/);
});

// ---- S2: a re-run of only the failed extract job ------------------------------------------------

test('the tools artifact is named by the run id alone and handed on as a build output', () => {
  assert.ok(!/github\.run_attempt/.test(extract), 'no attempt number in any name');
  // The run id is the top-level run's: the name also carries the call's branch and build.
  assert.match(buildJob, /TOOLS_ARTIFACT: sr-data-tools-\$\{\{ github\.run_id \}\}-\$\{\{ inputs\.branch \}\}-\$\{\{ inputs\.buildid \}\}\n/);
  assert.match(stepOf(extractJob, 'Check the built tools'), /tools\.json/);
  assert.match(buildJob, /tools_artifact: \$\{\{ steps\.pins\.outputs\.tools_artifact \}\}/);
  assert.match(extractJob, /TOOLS_ARTIFACT: \$\{\{ needs\.build\.outputs\.tools_artifact \}\}/);
  assert.match(extractJob, /EXTRACTOR_REF: \$\{\{ needs\.build\.outputs\.extractor_ref \}\}/);
  assert.match(extractJob, /DUMPER7_COMMIT: \$\{\{ needs\.build\.outputs\.dumper7_commit \}\}/);
  // A re-run of all jobs uploads the same name again: replace it.
  assert.match(stepOf(buildJob, 'Hand the binaries to the extract job'), /overwrite: true/);
});

test('the Dumper-7.dll is kept alone for 90 days, build-only runs included', () => {
  const step = stepOf(buildJob, 'Keep the built Dumper-7.dll');
  assert.match(step, /uses: actions\/upload-artifact@[0-9a-f]{40}/);
  assert.match(step, /name: sr-dumper-\$\{\{ github\.run_id \}\}-\$\{\{ inputs\.branch \}\}-\$\{\{ inputs\.buildid \}\}\n/);
  assert.match(step, /path: stage-tools\/dumper\/Dumper-7\.dll\n/);
  assert.match(step, /retention-days: 90\n/);
  assert.match(step, /if-no-files-found: error/);
  assert.ok(!/\n\s*if:/.test(step), 'not gated: build_only runs keep it too');
  assert.ok(!/secrets\.|env\.[A-Z_]*(TOKEN|PASSWORD|KEY)/.test(step), 'no secret');
  // The existing tools artifact is unchanged.
  const tools = stepOf(buildJob, 'Hand the binaries to the extract job');
  assert.match(tools, /if: env\.BUILD_ONLY != 'true'/);
  assert.match(tools, /path: stage-tools\n/);
  assert.match(tools, /retention-days: 3\n/);
});

// ---- S3: a Steam sign-in failure has its own status ---------------------------------------------

test('login failures leave a marker in the launch script and surface as login-failed', () => {
  assert.match(launch, /function Stop-WithLogin\b/);
  assert.match(launch, /rig-login-failed\.txt/);
  for (const m of ['Steam rejected the saved CI login', 'Steam asked for a Guard code', 'The Steam client did not sign in', 'Steam rate-limited the CI login']) {
    assert.match(launch, new RegExp(`Stop-WithLogin [^\\n]*${m}`), `${m} is a login failure`);
  }
  // Both sign-in sites of the Install phase (steamcmd) and the three of the Launch phase use the marker.
  assert.equal(launch.match(/Stop-WithLogin '|Stop-WithLogin "/g).length, 5);
  assert.ok(!/throw '[^']*(saved CI login|Guard code|rate-limited the CI login)/.test(launch), 'no login failure is a plain throw');
  assert.match(extract, /ok \| login-failed \| usmap-failed \| cleanup-failed \| extract-failed/);
  assert.match(extract, /ok, login-failed, usmap-failed, cleanup-failed or extract-failed/);
});

// ---- the runtime overrides: a pinned outside script on the fresh dump --------------------------

test('the overrides script comes from one pinned full commit sha, with only the files it needs', () => {
  assert.equal(extract.match(/^\s+GAME_SDK_OVERRIDES_REF: .*$/gm).length, 1, 'the pin is set in one place');
  assert.match(extractJob, /\n {6}GAME_SDK_OVERRIDES_REF: [0-9a-f]{40}\n/);
  const get = stepOf(extractJob, 'Fetch the runtime overrides script');
  assert.match(get, /repository: StarRupture-ModLoader\/StarRupture-Game-SDK\n\s+ref: \$\{\{ env\.GAME_SDK_OVERRIDES_REF \}\}\n/);
  assert.match(get, /persist-credentials: false/);
  assert.match(get, /sparse-checkout: \|\n\s+\/tools\/apply-runtime-overrides\.mjs\n\s+\/Server\/SDK\/$/m);
});

test('the overrides run after the login is removed, with no secret, before the gate and the upload', () => {
  const names = [...extractJob.matchAll(/\n {6}- name: (.*)\n/g)].map((m) => m[1]);
  const order = ['Remove Steam and the login from the runner', 'Find the SDK', 'Fetch the runtime overrides script', 'Apply the runtime overrides', 'Leak gate', 'Upload the SDK'].map((n) => { assert.ok(names.includes(n), n); return names.indexOf(n); });
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const get = stepOf(extractJob, 'Fetch the runtime overrides script');
  const run = stepOf(extractJob, 'Apply the runtime overrides');
  assert.match(get, /if: always\(\) && steps\.sdk\.outputs\.ok == 'true' && steps\.cleanup\.outcome == 'success'\n/);
  assert.match(run, /if: always\(\) && steps\.overridesrc\.outcome == 'success'\n/);
  for (const s of [get, run]) assert.ok(!/secrets\.|\n\s+env:|continue-on-error|token:/.test(s));
  assert.match(stepOf(extractJob, 'Upload the SDK'), /steps\.overrides\.outcome == 'success'/, 'an SDK that was not processed is not uploaded');
});

// Runs the "Apply the runtime overrides" step with a stand-in script (null: no script at all).
function applyOverrides(script) {
  const work = mkdtempSync(join(tmpdir(), 'sr-over-'));
  try {
    mkdirSync(join(work, 'out', 'sdk'), { recursive: true });
    writeFileSync(join(work, 'out', 'sdk', 'SDK.hpp'), 'dumped');
    mkdirSync(join(work, 'game-sdk-overrides', 'Server'), { recursive: true });
    writeFileSync(join(work, 'game-sdk-overrides', 'Server', 'server.txt'), 'server');
    if (script !== null) {
      mkdirSync(join(work, 'game-sdk-overrides', 'tools'));
      writeFileSync(join(work, 'game-sdk-overrides', 'tools', 'apply-runtime-overrides.mjs'), script);
    }
    writeFileSync(join(work, 'step.ps1'), `$ErrorActionPreference = 'Stop'\n${runBlock(stepOf(extractJob, 'Apply the runtime overrides'))}`);
    for (const exe of ['pwsh', 'powershell']) {
      const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(work, 'step.ps1')], { encoding: 'utf8', cwd: work, windowsHide: true });
      if (r.error) continue;
      const sdk = join(work, 'out', 'sdk', 'SDK.hpp');
      return { code: r.status, out: r.stdout + r.stderr, sdk: existsSync(sdk) ? readFileSync(sdk, 'utf8') : null };
    }
    return null;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('the overrides step edits the dump in place, and a failed or missing script fails it with the dump back', (t) => {
  const edits = "import { readFileSync, writeFileSync } from 'node:fs';\nconst r = process.argv[2];\nreadFileSync(r + '/Server/server.txt');\nwriteFileSync(r + '/Client/SDK.hpp', 'overridden');\n";
  const ok = applyOverrides(edits);
  if (!ok) return t.skip('no PowerShell here');
  assert.equal(ok.code, 0, ok.out);
  assert.equal(ok.sdk, 'overridden');
  for (const bad of ['process.exitCode = 1;\n', null]) {
    const r = applyOverrides(bad);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /::error title=sdk::/);
    assert.equal(r.sdk, 'dumped');
  }
});

// Runs the "Outputs and result" step for a made-up state; returns its status output and exit code.
function finalStatus({ login = false, boot = null, usmapOk = '', upload = '', sdkUpload = 'success', stage = '', cleanup = 'success', reasonFile = '', cleanupReasonFile = '', extractReasonFile = '' }) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-final-'));
  try {
    const temp = join(dir, 'tmp');
    const work = join(dir, 'work');
    mkdirSync(temp);
    mkdirSync(join(work, 'out'), { recursive: true });
    if (login) writeFileSync(join(temp, 'rig-login-failed.txt'), 'login');
    if (reasonFile) writeFileSync(join(temp, 'rig-reason.txt'), reasonFile);
    if (cleanupReasonFile) writeFileSync(join(temp, 'rig-cleanup-reason.txt'), cleanupReasonFile);
    if (extractReasonFile) writeFileSync(join(temp, 'rig-extract-reason.txt'), extractReasonFile);
    if (boot !== null) writeFileSync(join(work, 'out', 'boot.json'), JSON.stringify(boot));
    const outFile = join(dir, 'output.txt');
    writeFileSync(outFile, '');
    const env = { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: join(dir, 'summary.md'), BUILDID: '123', STAGE_STATUS: stage, CLEANUP: cleanup, USMAP_OK: usmapOk, UPLOAD: upload, SDK_UPLOAD: sdkUpload };
    const script = runBlock(stepOf(extractJob, 'Outputs and result'));
    writeFileSync(join(dir, 'step.ps1'), script);
    for (const exe of ['pwsh', 'powershell']) {
      const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-File', join(dir, 'step.ps1')], { encoding: 'utf8', env, cwd: work, windowsHide: true });
      if (r.error) continue;
      // Windows PowerShell 5.1 appends UTF-16; pwsh 7 (the runner's) appends UTF-8.
      const raw = readFileSync(outFile);
      const written = (raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8')).replace(/\r|﻿/g, '');
      const status = /^status=(.*)$/m.exec(written)?.[1];
      return { code: r.status, status, out: r.stdout + r.stderr, written, summary: existsSync(join(dir, 'summary.md')) ? readFileSync(join(dir, 'summary.md'), 'utf8') : '' };
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the status step: login-failed, usmap-failed, extract-failed, ok, and empty before the game started', (t) => {
  const probe = finalStatus({});
  if (!probe) return t.skip('no PowerShell on this machine');
  assert.equal(probe.status, '', 'nothing happened: empty');
  assert.equal(probe.code, 1);
  // A sign-in failure is its own status, whatever else is on disk.
  assert.equal(finalStatus({ login: true }).status, 'login-failed');
  assert.equal(finalStatus({ login: true, boot: { process_found: true } }).status, 'login-failed');
  // The game ran but no usmap: usmap-failed (evidence: boot.json saw the process).
  assert.equal(finalStatus({ boot: { process_found: true }, usmapOk: 'false' }).status, 'usmap-failed');
  // Launch failed before the game started (no process seen): empty, not usmap-failed.
  assert.equal(finalStatus({ boot: { process_found: false }, usmapOk: 'false' }).status, '');
  // A usmap, then the upload or the extractor failing.
  assert.equal(finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'failure', stage: 'ok' }).status, 'extract-failed');
  assert.equal(finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'success', stage: 'extract-failed' }).status, 'extract-failed');
  const ok = finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'success', stage: 'ok' });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.code, 0);
  assert.match(ok.written, /^sdk_artifact_name=sr-sdk--123$/m, 'the SDK artifact is named when it was uploaded');
  // The usmap went up but the SDK did not (missing, empty, or its upload failed): the run fails, the usmap output stays.
  const noSdk = finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'success', sdkUpload: 'skipped', stage: 'ok' });
  assert.equal(noSdk.status, 'extract-failed');
  assert.equal(noSdk.code, 1);
  assert.match(noSdk.written, /^artifact_name=sr-data--123$/m, 'the usmap artifact is still reported');
  assert.match(noSdk.written, /^sdk_artifact_name=$/m, 'no SDK artifact is reported');
  // The login could not be removed: the extractor never ran, whatever else happened.
  const cf = finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'success', stage: 'cleanup-failed', cleanup: 'failure' });
  assert.equal(cf.status, 'cleanup-failed');
  assert.equal(cf.code, 1);
  assert.equal(finalStatus({ boot: { process_found: true }, usmapOk: 'false', cleanup: 'failure' }).status, 'cleanup-failed', 'even with no usmap');
  assert.equal(finalStatus({ login: true, cleanup: 'failure' }).status, 'login-failed', 'a sign-in failure stays login-failed');
  // The reason text is never empty for a status that is not ok, and a recorded reason wins.
  for (const st of [{ login: true }, { boot: { process_found: true }, usmapOk: 'false' }, { boot: { process_found: true }, usmapOk: 'true', upload: 'success', stage: 'extract-failed' }, { boot: { process_found: true }, usmapOk: 'true', cleanup: 'failure' }, {}]) {
    const r = finalStatus(st);
    assert.match(r.summary, /\n\n\S/, `a reason follows the status line for ${JSON.stringify(st)}`);
    assert.match(r.out, /::error title=Data extract::status '[^']*'\. \S/);
  }
  // Each status shows the reason of its own stage: the cleanup's for cleanup-failed (with the extractor note),
  // never the launch's, and the other way round.
  const own = finalStatus({ boot: { process_found: true }, usmapOk: 'true', cleanup: 'failure', cleanupReasonFile: 'The Steam login could not be removed from the runner after 60 s (config; held by: vctip (pid 1)).', reasonFile: 'Attempt 1 ended: launch text' });
  assert.match(own.out, /status 'cleanup-failed'\. The Steam login could not be removed from the runner after 60 s \(config; held by: vctip \(pid 1\)\)\. The extractor did not run\./);
  assert.ok(!/launch text/.test(own.out), 'the launch reason is not shown for cleanup-failed');
  const launchOnly = finalStatus({ boot: { process_found: true }, usmapOk: 'false', reasonFile: 'the game exited early', cleanupReasonFile: 'cleanup text' });
  assert.match(launchOnly.out, /status 'usmap-failed'\. the game exited early/);
  assert.ok(!/cleanup text/.test(launchOnly.out), 'the cleanup reason is not shown for usmap-failed');
  // A sign-in failure with a leftover login says both, in that order.
  const both = finalStatus({ login: true, cleanup: 'failure', reasonFile: 'Steam rejected the login', cleanupReasonFile: 'cleanup text' });
  assert.match(both.out, /status 'login-failed'\. Steam rejected the login The login also could not be removed from the runner: cleanup text/);
  // The extractor's reason is shown only when the extractor failed, not for a leak-gate or upload failure.
  assert.match(finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'success', stage: 'extract-failed', extractReasonFile: 'extractor text' }).out, /extractor text/);
  const upl = finalStatus({ boot: { process_found: true }, usmapOk: 'true', upload: 'failure', stage: 'ok', extractReasonFile: 'extractor text', reasonFile: 'launch text' });
  assert.ok(!/extractor text|launch text/.test(upl.out), 'an upload failure shows neither');
  assert.match(upl.out, /the SDK copy, its runtime overrides, the leak gate or an upload failed/);
});

// ---- S4: one cleanup and one leak gate, shared with the rig -------------------------------------

test('the rig and the data extract call the same cleanup and leak-gate scripts', () => {
  for (const [name, wfText] of [['rig', rig], ['extract', extract]]) {
    assert.match(wfText, /\.\/ci\/steam-cleanup\.ps1 -InstallDir \$env:INSTALL_DIR/, `${name}: cleanup script`);
    assert.match(wfText, /\.\/ci\/leak-gate\.ps1 -Path (out -AllowMissing|\$paths -Strict)/, `${name}: leak-gate script`);
    assert.ok(!/Stop-Service|HKCU:\\Software\\Valve|rig-gate-terms/.test(noComments(wfText)), `${name}: no inline copy of either`);
  }
  assert.match(extract, /leak-gate\.ps1 -Path \$paths -Strict/, 'the extract uses the strict mode');
  assert.ok(!/-Strict/.test(rig), 'the rig keeps its own matching');
  const pr = header.slice(header.indexOf('pull_request:'), header.indexOf('workflow_dispatch:'));
  assert.match(pr, /- ci\/steam-cleanup\.ps1/);
  assert.match(pr, /- ci\/leak-gate\.ps1/);
});

// ---- the artifact is named by branch and build -------------------------------------------------

test('the artifact is sr-<branch>-<buildid>, the branch is validated first, and pipeline.json records the run', () => {
  assert.match(extractJob, /name: sr-data-\$\{\{ env\.BRANCH \}\}-\$\{\{ env\.BUILDID \}\}\n/);
  assert.match(extractJob, /"sr-data-\$env:BRANCH-\$env:BUILDID"/);
  assert.ok(!/sr-data-\$\{\{ env\.BUILDID \}\}|sr-data-\$env:BUILDID/.test(extract), 'no name without the branch');
  assert.match(stepOf(extractJob, 'Upload the usmap and the extract'), /overwrite: true/, 'a re-run of the failed job may upload again');
  // The branch is checked in the build job (which the extract job needs) before it is used in a name.
  assert.match(stepOf(buildJob, 'Check the inputs'), /\$env:BRANCH -notmatch '\^\[A-Za-z0-9_-\]\{1,64\}\$'/);
  const stage = stepOf(extractJob, 'Assemble the artifact');
  for (const k of ['buildid', 'branch', 'run_id', 'run_attempt', 'workflow_ref', 'workflow_sha', 'extractor_ref', 'dumper7_commit', 'status']) {
    assert.match(stage, new RegExp(`${k} = `), `pipeline.json records ${k}`);
  }
  assert.match(stage, /run_id = \$env:GITHUB_RUN_ID/);
  assert.match(stage, /workflow_ref = \$env:GITHUB_WORKFLOW_REF/);
});

// ---- the CppSDK is kept beside the usmap ---------------------------------------------------------

const dumpScript = read('ci', 'data', 'dump-usmap.ps1');

test('the payload copies the CppSDK and build_cl.txt while the game is up, before the login is removed', () => {
  assert.match(dumpScript, /Copy-CppSdk \$dump \(Join-Path \$OutDir 'sdk'\) \$cl/);
  assert.match(dumpScript, /VersionInfo\.ProductVersion/);
  assert.ok(dumpScript.includes("'StarRuptureGameSteam-Win64-Shipping.exe', 'StarRuptureServerEOS-Win64-Shipping.exe'"), 'the CL is read from the client exe, else the server exe');
  assert.ok(dumpScript.includes("'CL-(\\d+)$'"), 'the CL is the number the ProductVersion ends in');
  assert.match(dumpScript, /'build_cl\.txt'/);
  // The usmap is copied first, so a failed SDK copy still leaves it.
  assert.ok(dumpScript.indexOf('Copy-Item -LiteralPath $u.FullName') < dumpScript.indexOf('Copy-CppSdk $dump (Join-Path'), 'usmap copy comes first');
  // A missing or empty CppSDK, and an unknown CL, throw.
  for (const m of ['wrote no CppSDK folder', 'has no SDK.hpp', 'CppSDK folder is empty', 'changelist is unknown']) assert.ok(dumpScript.includes(m), m);
  assert.ok(extractJob.indexOf('-PayloadScript ./ci/data/dump-usmap.ps1') < extractJob.indexOf('id: cleanup'), 'the payload runs in the launch step, ahead of the cleanup');
});

test('the SDK is its own artifact, the leak gate reads it, and the usmap artifact is unchanged', () => {
  const find = stepOf(extractJob, 'Find the SDK');
  assert.match(find, /out\/sdk\/build_cl\.txt/);
  assert.match(find, /out\/sdk\/SDK\.hpp/);
  const names = [...extractJob.matchAll(/\n {6}- name: (.*)\n/g)].map((m) => m[1]);
  const order = ['Remove Steam and the login from the runner', 'Find the SDK', 'Leak gate', 'Upload the SDK', 'Remove the Steam folder'].map((n) => { assert.ok(names.includes(n), n); return names.indexOf(n); });
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the SDK is found after the cleanup, gated, then uploaded');
  const gate = stepOf(extractJob, 'Leak gate');
  assert.match(gate, /\$paths = @\('stage'\)\n\s+if \(\$env:SDK_OK -eq 'true'\) \{ \$paths \+= 'out\/sdk' \}/, 'the gate scans stage and out/sdk');
  assert.match(gate, /SDK_OK: \$\{\{ steps\.sdk\.outputs\.ok \}\}/);
  const up = stepOf(extractJob, 'Upload the SDK');
  assert.match(up, /name: sr-sdk-\$\{\{ env\.BRANCH \}\}-\$\{\{ env\.BUILDID \}\}\n/);
  assert.match(up, /path: out\/sdk\n/);
  assert.match(up, /retention-days: 30/);
  assert.match(up, /overwrite: true/);
  assert.match(up, /if-no-files-found: error/);
  assert.match(up, /steps\.leak\.outcome == 'success'/, 'only after the leak gate passed');
  // The usmap artifact keeps its name, its path and what goes in it; the SDK is not staged into it.
  const usmapUp = stepOf(extractJob, 'Upload the usmap and the extract');
  assert.match(usmapUp, /name: sr-data-\$\{\{ env\.BRANCH \}\}-\$\{\{ env\.BUILDID \}\}\n\s+path: stage\n/);
  assert.ok(!/sdk/i.test(stepOf(extractJob, 'Assemble the artifact')), 'the SDK is not copied into stage');
  // The existing outputs stay; the new one is passed on like artifact_name.
  assert.match(header, /\n {6}artifact_name:\n {8}description: [^\n]*\n {8}value: \$\{\{ jobs\.extract\.outputs\.artifact_name \}\}/);
  assert.match(header, /\n {6}sdk_artifact_name:\n {8}description: [^\n]*\n {8}value: \$\{\{ jobs\.extract\.outputs\.sdk_artifact_name \}\}/);
  assert.match(extractJob, /sdk_artifact_name: \$\{\{ steps\.final\.outputs\.sdk_artifact_name \}\}/);
});

test('the usmap is also its own 90-day artifact, laid out as usmap/CL<n>/ and read by the leak gate first', () => {
  const names = [...extractJob.matchAll(/\n {6}- name: (.*)\n/g)].map((m) => m[1]);
  const order = ['Lay out the usmap for the Game SDK', 'Leak gate', 'Upload the usmap on its own', 'Remove the Steam folder'].map((n) => { assert.ok(names.includes(n), n); return names.indexOf(n); });
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'laid out, gated, then uploaded');
  const lay = stepOf(extractJob, 'Lay out the usmap for the Game SDK');
  assert.match(lay, /env\.BRANCH == 'public'/, 'public builds only');
  assert.match(lay, /steps\.sdk\.outputs\.ok == 'true'/, 'needs the CL the SDK step checked');
  assert.match(lay, /out\/usmap-sdk\/usmap\/CL\$cl/, "the Game SDK repository's layout");
  assert.match(lay, /Copy-Item -LiteralPath \$env:USMAP -Destination \$dir\//, 'the file keeps the name the dumper wrote');
  assert.match(lay, /steps\.stage\.outcome == 'success'/);
  assert.ok(!/secrets\./.test(lay), 'no secret in the step');
  const fin = stepOf(extractJob, 'Outputs and result');
  assert.match(fin, /USMAP_UPLOAD: \$\{\{ steps\.usmapupload\.outcome \}\}/, 'a failed usmap upload shows in the status');
  assert.match(fin, /\$env:USMAP_UPLOAD -eq 'failure'/);
  assert.match(stepOf(extractJob, 'Leak gate'), /Test-Path out\/usmap-sdk\) \{ \$paths \+= 'out\/usmap-sdk' \}/, 'the gate reads the laid-out folder');
  const up = stepOf(extractJob, 'Upload the usmap on its own');
  assert.match(up, /name: sr-usmap-\$\{\{ env\.BRANCH \}\}-\$\{\{ env\.BUILDID \}\}\n/);
  assert.match(up, /path: out\/usmap-sdk\n/, 'only the laid-out folder');
  assert.match(up, /retention-days: 90/);
  assert.match(up, /overwrite: true/);
  assert.match(up, /if-no-files-found: error/);
  assert.match(up, /steps\.leak\.outcome == 'success'/, 'only after the leak gate passed');
  assert.match(up, /steps\.usmaplayout\.outcome == 'success'/);
  assert.ok(!/secrets\./.test(up), 'no secret in the step');
  assert.match(stepOf(extractJob, 'Upload the SDK'), /path: out\/sdk\n/, 'the SDK artifact is unchanged');
});

test('the SDK step comments out the unbuildable asserts before the gate and the upload, and a failed edit keeps the SDK from going up', () => {
  const find = stepOf(extractJob, 'Find the SDK');
  assert.match(find, /node ci\/sdk-asserts\.mjs out\/sdk\n\s+if \(\$LASTEXITCODE -eq 0\) \{\n\s+"ok=true" >> \$env:GITHUB_OUTPUT/, 'ok=true only after the edit succeeded');
  assert.match(find, /\} else \{\n\s+"ok=false" >> \$env:GITHUB_OUTPUT\n\s+Write-Host "::error title=sdk::the unbuildable asserts/, 'a failed edit sets ok=false and says why');
  assert.ok(find.indexOf('sdk-asserts.mjs') < find.indexOf('"ok=true"'), 'the edit comes first');
  assert.ok(extractJob.indexOf('id: sdk\n') < extractJob.indexOf('id: leak\n'), 'the edit is done before the leak gate reads out/sdk');
  assert.match(stepOf(extractJob, 'Upload the SDK'), /steps\.sdk\.outputs\.ok == 'true'/, 'the SDK goes up only when the step said ok');
});

test('the parameter diff is report only: it cannot fail or gate the run, and holds no secret', () => {
  assert.match(diffJob, /\n {4}needs: extract\n {4}if: \$\{\{ !cancelled\(\) && needs\.extract\.outputs\.sdk_artifact_name != '' \}\}\n {4}continue-on-error: true\n/);
  assert.ok(!/secrets\.|environment:|token/i.test(diffJob), 'no secret, environment or token');
  assert.ok(!/sdk-diff/.test(header + buildJob + extractJob), 'no output and no job waits on it');
  for (const name of ['Download the new SDK', 'Compare with the previous build', 'Upload the diff report']) {
    assert.match(diffJob.split('\n      - ').find((s) => s.startsWith(`name: ${name}`)), /continue-on-error: true/, name);
  }
});

test('the parameter diff reads the public mods of the catalog list and always writes a report', () => {
  assert.match(diffJob, /StarRupture-ModLoader\/StarRupture-ModLoader \$\(jq -r '[^']*' ci\/plugin-names\.json\)/);
  assert.match(diffJob, /node ci\/sdk-wrapper-param-diff\.mjs --new new-sdk --sdk-repo game-sdk\.git --report sdk-diff\/report\.md/);
  assert.match(diffJob, /\|\| printf '## SDK parameter diff\\n\\nNo result: the diff script stopped/);
  assert.match(diffJob, /(?<!\| )head -c 500000 sdk-diff\/report\.md >> "\$GITHUB_STEP_SUMMARY"/);
});

test('the parameter diff also reads the two server plugins, which the catalog list leaves out', () => {
  const loop = diffJob.split('\n').find((l) => l.trim().startsWith('for repo in '));
  for (const name of ['KeepTicking', 'ServerUtility']) {
    assert.ok(loop.includes(` StarRupture-ModLoader/StarRupture-Plugin-${name}`), name);
    assert.ok(!read('ci', 'plugin-names.json').includes(name), `${name} stays out of the client checks' list`);
  }
});

test('the server parameter diff runs on the same clone and mods, and always writes its own report', () => {
  assert.match(diffJob, /node ci\/sdk-wrapper-param-diff\.mjs --side server --new new-sdk --sdk-repo game-sdk\.git --report sdk-diff\/report-server\.md --json sdk-diff\/report-server\.json "\$\{args\[@\]\}"/);
  assert.match(diffJob, /\|\| printf '## Server SDK parameter diff\\n\\nNo result: the diff script stopped[^\n]*> sdk-diff\/report-server\.md/);
  assert.match(diffJob, /(?<!\| )head -c 500000 sdk-diff\/report-server\.md >> "\$GITHUB_STEP_SUMMARY"/);
});

test('the comments do not call planner main reviewed', () => {
  assert.ok(!/reviewed code|review and merge/i.test(extract));
  assert.match(extract, /main\n# branch protection: today main is unprotected/);
});
