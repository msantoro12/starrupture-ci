// Tests for ci/layout-scan.mjs and the text of .github/workflows/sr-layout-scan.yml.
//
//   node --test ci/layout-scan.test.mjs
//
// The key list and the build check run on text and a made-up install folder; the workflow is
// checked as text: its trigger, its permissions, the Steam session, and that the two inputs only
// ever reach a step through its environment.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_INPUT, MAX_KEY, MAX_KEYS, artifactName, checkBuild, isKey, parseBuildId, parseKeys, renderSummary, summarize } from './layout-scan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'layout-scan.mjs');

// ---- the key list ------------------------------------------------------------------------------

test('isKey: a class, a member, a namespaced name, a name with a template argument list', () => {
  for (const k of ['FIntPoint', 'FIntPoint::X', 'UCrBuildingComponent::PlacementLocation', 'SDK::FVector', 'TClassMap<EClassRepNodeMapping>::Map',
    'TMap<FName, int32>::Pairs', 'TArray<UObject*>', 'TMap<FName, TArray<FString>>::Pairs', 'TSubclassOf<A::B>', '_Hidden::_x1']) {
    assert.equal(isKey(k), true, k);
  }
});

test('isKey: nothing else, so no shell or markup character gets through', () => {
  for (const k of ['', ' ', '1Foo', 'Foo:Bar', 'Foo:::Bar', 'Foo::', '::Foo', 'Foo::1', 'Foo Bar', 'Foo, Bar', 'Foo*', 'Foo>', 'Foo<Bar', 'A<B>>', '<A>',
    'Foo;rm -rf /', 'Foo$(id)', 'Foo`id`', 'Foo|bar', 'Foo&bar', 'Foo"bar', "Foo'bar", 'Foo\\Bar', 'Foo/Bar', 'Foo%0A', 'Foo\tBar', 'Foo\u00e9', 'A<B,  C>', 'Foo.Bar',
    'Foo-Bar', 'Foo=1', 'Foo{', '${{ secrets.X }}', '$(Get-Process)', 'Foo::Bar #x']) {
    assert.equal(isKey(k), false, JSON.stringify(k));
  }
  assert.equal(isKey('A'.repeat(MAX_KEY)), true);
  assert.equal(isKey('A'.repeat(MAX_KEY + 1)), false, 'too long');
});

test('parseKeys: one per line, comments and blank lines skipped, repeats once, order kept', () => {
  const text = '# the keys\nFIntPoint\r\n\n  UFoo::Bar  # a member\nFIntPoint\nTClassMap<EClassRepNodeMapping>::Map\n';
  assert.deepEqual(parseKeys(text), ['FIntPoint', 'UFoo::Bar', 'TClassMap<EClassRepNodeMapping>::Map']);
});

test('parseKeys: a bad line fails the list with its number, and shows it shortened and quoted', () => {
  assert.throws(() => parseKeys('A\nB\nrm -rf /\n'), /line 3 is not a key.*"rm -rf \/"/);
  const e = (() => { try { parseKeys(`A\n${'x;'.repeat(100)}`); } catch (err) { return err.message; } })();
  assert.ok(e.length < 300, 'the shown part is cut');
});

test('parseKeys: empty, only comments, more than the cap, and too long are refused', () => {
  assert.throws(() => parseKeys(''), /no key/);
  assert.throws(() => parseKeys(undefined), /no key/);
  assert.throws(() => parseKeys('# nothing\n\n'), /no key/);
  const many = (n) => Array.from({ length: n }, (_, i) => `UFoo::M${i}`).join('\n');
  assert.equal(parseKeys(many(MAX_KEYS)).length, MAX_KEYS);
  assert.throws(() => parseKeys(many(MAX_KEYS + 1)), /601 keys, at most 600/);
  assert.throws(() => parseKeys('A'.repeat(MAX_INPUT + 1)), /longer than/);
});

test('parseBuildId: blank, or digits', () => {
  assert.equal(parseBuildId(''), '');
  assert.equal(parseBuildId(undefined), '');
  assert.equal(parseBuildId(' 27251815 '), '27251815');
  for (const b of ['abc', '27251815\nfoo=bar', '-1', '1.5', '1'.repeat(21), '27251815;x']) assert.throws(() => parseBuildId(b), /buildid must be digits/, JSON.stringify(b));
});

test('artifactName: the build id only', () => {
  assert.equal(artifactName('27251815'), 'layout-scan-27251815');
});

// ---- the install ---------------------------------------------------------------------------------

const acf = (buildid, beta = 'public') => `"AppState"\n{\n\t"appid"\t"1631270"\n\t"buildid"\t"${buildid}"\n\t"MountedConfig"\n\t{\n\t\t"BetaKey"\t"${beta}"\n\t}\n}\n`;

function makeInstall(manifest) {
  const dir = mkdtempSync(join(tmpdir(), 'lscan-'));
  mkdirSync(join(dir, 'steamapps'));
  if (manifest !== null) writeFileSync(join(dir, 'steamapps', 'appmanifest_1631270.acf'), manifest);
  return dir;
}
const io = (pv = '1.0.0.0-CL-131596') => ({ findExe: () => 'X:\\game\\Game-Win64-Shipping.exe', productVersion: () => pv });

test('checkBuild: the installed build, its exe and its CL; a blank want accepts any', () => {
  const dir = makeInstall(acf('27251815'));
  try {
    assert.deepEqual(checkBuild({ installDir: dir }, io()), { buildid: '27251815', cl: '131596', exe: 'X:\\game\\Game-Win64-Shipping.exe', productVersion: '1.0.0.0-CL-131596' });
    assert.equal(checkBuild({ installDir: dir, want: '27251815' }, io()).buildid, '27251815');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkBuild: another build than the requested one fails, before any scan', () => {
  const dir = makeInstall(acf('27251815'));
  try {
    assert.throws(() => checkBuild({ installDir: dir, want: '111' }, io()), /installed build 27251815, not the requested build 111/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkBuild: no manifest, another branch, and an exe with no CL are errors', () => {
  const none = makeInstall(null);
  const other = makeInstall(acf('5', 'other_branch'));
  const ok = makeInstall(acf('5'));
  try {
    assert.throws(() => checkBuild({ installDir: none }, io()), /no Steam manifest/);
    assert.throws(() => checkBuild({ installDir: other }, io()), /not branch public/);
    assert.throws(() => checkBuild({ installDir: ok }, io('1.0.0.0')), /no CL/);
  } finally { for (const d of [none, other, ok]) rmSync(d, { recursive: true, force: true }); }
});

// ---- the result -------------------------------------------------------------------------------------

const report = JSON.stringify({
  summary: { keys: 3, ok: 2, failing: 1 },
  keys: [{ key: 'FIntPoint', result: 'OK', size: 8 }, { key: 'FIntPoint::X', result: 'OK', offset: 0, size: 4 }, { key: 'Foo::Gone', result: 'NOMEMBER' }],
});

test('summarize and renderSummary: counts and the keys that did not resolve', () => {
  const c = summarize(report);
  assert.deepEqual(c, { keys: 3, resolved: 2, unresolved: 1, failing: [{ key: 'Foo::Gone', result: 'NOMEMBER' }] });
  const text = renderSummary({ buildid: '27251815', cl: '131596', counts: c });
  assert.match(text, /build 27251815, CL-131596: 3 keys, 2 resolved, 1 unresolved/);
  assert.match(text, /\| `Foo::Gone` \| NOMEMBER \|/);
  assert.ok(!/\| key \|/.test(renderSummary({ buildid: '1', cl: '2', counts: summarize(JSON.stringify({ keys: [{ key: 'A', result: 'OK', size: 1 }] })) })), 'no table when all resolve');
});

test('summarize: a file that is not a layout report is an error', () => {
  assert.throws(() => summarize('not json'), /not JSON/);
  assert.throws(() => summarize('{}'), /no keys array/);
});

// ---- the command line ---------------------------------------------------------------------------------

function cli(args, env) {
  const dir = mkdtempSync(join(tmpdir(), 'lscli-'));
  const out = join(dir, 'github_output');
  writeFileSync(out, '');
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true, env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, OUT_DIR: join(dir, 'out'), ...env } });
  const result = { ...r, outputs: readFileSync(out, 'utf8'), keysFile: (() => { try { return readFileSync(join(dir, 'out', 'keys.txt'), 'utf8'); } catch { return null; } })() };
  rmSync(dir, { recursive: true, force: true });
  return result;
}

test('check: valid inputs write the checked key file and the outputs', () => {
  const r = cli(['check'], { KEYS: '# x\nFIntPoint\nUFoo::Bar\n', BUILDID: '27251815' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.keysFile, 'FIntPoint\nUFoo::Bar\n');
  assert.equal(r.outputs, 'key_count=2\nwant_build=27251815\n');
  assert.equal(cli(['check'], { KEYS: 'A', BUILDID: '' }).outputs, 'key_count=1\nwant_build=\n');
});

test('check: a bad input fails with one error line and writes no key file and no output', () => {
  for (const env of [
    { KEYS: 'A\nB; rm -rf /', BUILDID: '' },
    { KEYS: 'A\n::set-env name=X::y', BUILDID: '' },
    { KEYS: 'A\n$(id)', BUILDID: '' },
    { KEYS: 'A', BUILDID: '1\nfoo=bar' },
    { KEYS: 'A', BUILDID: 'latest' },
    { KEYS: '', BUILDID: '' },
  ]) {
    const r = cli(['check'], env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.equal(r.outputs, '', 'no output written');
    assert.equal(r.keysFile, null, 'no key file written');
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(r.stdout)}`);
    assert.match(lines[0], /^::error title=Layout scan::/);
  }
});

test('an unknown command is a usage error', () => {
  const r = cli(['nope'], {});
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});

// ---- the workflow text -----------------------------------------------------------------------------------

const wfDir = join(here, '..', '.github', 'workflows');
const wfRaw = readFileSync(join(wfDir, 'sr-layout-scan.yml'), 'utf8').replace(/\r\n/g, '\n');
const wf = wfRaw.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const jobText = (name) => {
  const jobs = wf.slice(wf.indexOf('\njobs:\n') + 7).split(/\n(?= {2}[a-z][\w-]*:\n)/);
  const j = jobs.find((t) => t.startsWith(`  ${name}:\n`));
  assert.ok(j, `job ${name}`);
  return j;
};
// The steps of a job as { name, text }, split at the six-space dashes under steps:.
const stepsOf = (job) => jobText(job).slice(jobText(job).indexOf('\n    steps:\n') + 12).split(/\n(?= {6}- )/).map((text) => ({ name: /name: (.*)/.exec(text)?.[1] ?? text.trim().split('\n')[0], text }));
const scanSteps = stepsOf('scan');
const step = (name) => {
  const s = scanSteps.find((x) => x.name === name);
  assert.ok(s, `step "${name}" exists`);
  return s.text;
};
const indexOfStep = (name) => scanSteps.findIndex((x) => x.name === name);

test('workflow: dispatch only, read-only, called by nothing', () => {
  const on = wf.slice(wf.indexOf('\non:\n'), wf.indexOf('\npermissions:'));
  assert.match(on, /^\non:\n {2}workflow_dispatch:\n/);
  assert.ok(!/(pull_request|push|schedule|workflow_call|workflow_run|repository_dispatch)\s*:/.test(on), 'no other trigger');
  assert.deepEqual([...on.matchAll(/\n {6}(\w+):\n/g)].map((m) => m[1]), ['keys', 'buildid'], 'the two inputs and no more');
  assert.match(wf, /\npermissions: \{\}\n/, 'nothing granted at the top');
  assert.deepEqual([...wf.matchAll(/\n {4}permissions:\n {6}contents: read\n/g)].length, 2, 'each of the two jobs reads the repository and nothing else');
  assert.ok(!/^\s+[\w-]+: (?:write|admin)\s*$/m.test(wf), 'no write permission is named');
  assert.equal([...wf.slice(wf.indexOf('\njobs:\n')).matchAll(/\n {2}[a-z][\w-]*:\n/g)].length, 2, 'the scanner job and the scan job');
  assert.match(jobText('scan'), /\n {4}needs: scanner\n/);
  for (const f of ['sr-client-check.yml', 'sr-client-rig.yml', 'sr-data-extract.yml', 'sr-watch.yml', 'sr-build-all.yml', 'sr-layout-refresh.yml']) {
    assert.ok(!/sr-layout-scan/.test(readFileSync(join(wfDir, f), 'utf8')), `${f} does not call or start the scan`);
  }
});

test('workflow: nothing is published: no push, release, tag, comment, issue, dispatch or upload but the result', () => {
  assert.ok(!/\bgit (?:push|tag|commit)\b|\bgh (?:release|pr|issue|api|workflow|run)\b|gh-release|create-pull-request|actions\/github-script|repository_dispatch|vmap-sign|VMAP_SIGN/.test(wf));
  assert.ok(!/(?:contents|issues|pull-requests|actions|checks|packages|id-token): write/.test(wf));
  const uploads = [...wf.matchAll(/uses: actions\/upload-artifact@/g)].length;
  assert.equal(uploads, 2, 'the scanner (1 day, internal) and the result');
  assert.ok(!/secrets\.(?!STEAM_CI_USERNAME|STEAM_CI_LOGIN_CACHE)/.test(wf), 'no other secret');
});

test('workflow: the Steam session is the rig\'s: environment steam-client, concurrency group sr-client-rig, never cancelled', () => {
  const scan = jobText('scan');
  assert.match(scan, /\n {4}environment: steam-client\n/);
  assert.match(scan, /\n {4}concurrency:\n {6}group: sr-client-rig\n {6}cancel-in-progress: false\n {6}queue: max\n/);
  assert.match(scan, /\n {4}runs-on: windows-latest\n/);
  assert.match(scan, /\n {4}timeout-minutes: 90\n/);
  assert.ok(!/concurrency:|environment:|secrets\./.test(jobText('scanner')), 'the scanner job holds no group, environment or secret');
  assert.ok(!/\nconcurrency:/.test(wf), 'no workflow-level group');
});

test('workflow: an input is data: it only ever reaches a step through env, never a run block or a title', () => {
  for (const line of wf.split('\n')) {
    if (!/\$\{\{\s*(?:inputs|github\.event\.inputs)\./.test(line)) continue;
    assert.match(line, /^ {10}(?:KEYS|BUILDID): \$\{\{ inputs\.(?:keys|buildid) \}\}$/, `an input outside the env of the check step: ${line.trim()}`);
  }
  assert.equal(/^run-name: (.*)$/m.exec(wf)[1], 'SR layout scan', 'no input in the run title');
  const check = step('Check the inputs');
  assert.match(check, /KEYS: \$\{\{ inputs\.keys \}\}\n {10}BUILDID: \$\{\{ inputs\.buildid \}\}/);
  assert.match(check, /id: inputs\n/);
  assert.match(check, /run: node ci\/layout-scan\.mjs check\n?$/);
  assert.equal(indexOfStep('Check the inputs'), 2, 'right after the checkout and the node setup');
  for (const j of ['scanner', 'scan']) {
    for (const s of stepsOf(j)) {
      const run = s.text.includes('\n        run: ') ? s.text.slice(s.text.indexOf('\n        run: ')) : '';
      assert.ok(!/\$\{\{/.test(run), `${s.name}: no expression inside a run block`);
    }
  }
  assert.match(step('Check the installed build'), /BUILDID: \$\{\{ steps\.inputs\.outputs\.want_build \}\}/, 'later steps use the checked value');
  assert.match(step('Read the layouts'), /& \$scanner \$env:EXE --layout out\\keys\.txt --json > out\\layout-target\.json/, 'the key list is a file the scanner reads');
});

test('workflow: the key check is the strict one, and runs before the secrets check and any login', () => {
  const at = indexOfStep('Check the inputs');
  assert.ok(at < indexOfStep('Check the Steam login secrets are set'));
  assert.ok(at < indexOfStep('Install the game client'));
  assert.ok(!/secrets\./.test(step('Check the inputs')));
  const src = readFileSync(join(here, 'layout-scan.mjs'), 'utf8');
  assert.match(src, /export const MAX_KEYS = 600;/);
  assert.match(src, /\^\[A-Za-z_\]\[A-Za-z0-9_:<>, \*\]\*\$/, 'a strict character set per key');
  assert.ok(!/child_process|exec\(|spawn|eval\(|new Function/.test(src.replace(/import \{[^}]*\} from '\.\/symbol-lookup\.mjs';/, '')), 'the key check starts no process');
});

test('workflow: the Steam login is given to the secrets check, the install and the leak gate only, by name, and removed before the build is read', () => {
  const holders = scanSteps.filter((s) => /secrets\./.test(s.text)).map((s) => s.name).sort();
  assert.deepEqual(holders, ['Check the Steam login secrets are set', 'Install the game client', 'Leak gate'].sort());
  assert.ok(!/secrets: inherit|toJSON\(secrets\)|\bsecrets\[/.test(wf));
  assert.match(step('Install the game client'), /STEAM_USER: \$\{\{ secrets\.STEAM_CI_USERNAME \}\}\n {10}STEAM_CACHE: \$\{\{ secrets\.STEAM_CI_LOGIN_CACHE \}\}/);
  assert.match(step('Install the game client'), /-Phase Install -Branch \$env:BRANCH/);
  assert.match(wf, /\n {4}env:\n {6}BRANCH: public\n/, 'the public build, by a constant');
  assert.ok(indexOfStep('Install the game client') < indexOfStep('Remove Steam and the login from the runner'));
  assert.ok(indexOfStep('Remove Steam and the login from the runner') < indexOfStep('Check the installed build'));
  assert.ok(indexOfStep('Check the installed build') < indexOfStep('Read the layouts'));
  assert.match(step('Remove Steam and the login from the runner'), /\n {8}if: always\(\)\n/, 'removed on a failed or cancelled run too');
  assert.match(step('Remove Steam and the login from the runner'), /steam-cleanup\.ps1 -InstallDir \$env:INSTALL_DIR -Phase Login/);
  for (const n of ['Check the installed build', 'Read the layouts']) assert.match(step(n), /\n {8}if: steps\.(?:cleanup\.outcome == 'success' && steps\.dl|build)\.outcome == 'success'\n/, `${n}: not run when the login stayed behind or the install failed`);
  for (const n of ['Check the installed build', 'Read the layouts', 'Write the summary']) assert.ok(!/STEAM_|secrets\./.test(step(n)), `${n}: no login`);
});

test('workflow: the requested build is checked right after the install, and its id and CL are printed', () => {
  assert.match(step('Check the installed build'), /run: node ci\/layout-scan\.mjs build\n?$/);
  const src = readFileSync(join(here, 'layout-scan.mjs'), 'utf8');
  assert.match(src, /not the requested build/);
  assert.match(src, /console\.log\(`Build \$\{r\.buildid\}, CL-\$\{r\.cl\}/);
});

test('workflow: the scanner is the one the scanner job hashed; the report goes to the output folder', () => {
  assert.match(step('Read the layouts'), /SCANNER_SHA256: \$\{\{ needs\.scanner\.outputs\.scanner_sha256 \}\}/);
  assert.match(step('Read the layouts'), /ne \$env:SCANNER_SHA256\) \{ throw/);
  assert.match(step('Get the scanner'), /name: sr-aobscan-client-layout-scan\n {10}path: scanner/);
  assert.match(jobText('scanner'), /\/p:Configuration="Client Release"/);
  assert.match(jobText('scanner'), /repository: \$\{\{ env\.LOADER_REPO \}\}\n {10}ref: \$\{\{ env\.LOADER_SHA \}\}\n/, 'the released loader only, by commit');
  assert.match(wf, /\nenv:\n {2}LOADER_REPO: StarRupture-ModLoader\/StarRupture-ModLoader\n {2}LOADER_SHA: [0-9a-f]{40}\n/);
  assert.match(step('Read the layouts'), /exit code: \$code"\n {10}exit 0\n?$/, 'the scanner\'s exit 1 is a result, not the step\'s exit code');
});

test('workflow: the leak gate checks the output folder before it is summarised and uploaded; the Steam folder is removed last, on any outcome', () => {
  assert.match(step('Leak gate'), /leak-gate\.ps1 -Path out -Strict/);
  assert.match(step('Leak gate'), /\n {8}if: always\(\) && steps\.scan\.outcome != 'skipped'\n/);
  const gated = /\n {8}if: steps\.scan\.outcome == 'success' && steps\.leak\.outcome == 'success'\n/;
  assert.match(step('Upload the result'), /\n {8}if: always\(\) && steps\.scan\.outcome == 'success' && steps\.leak\.outcome == 'success'\n/);
  assert.match(step('Write the summary'), gated);
  assert.match(step('Upload the result'), /name: \$\{\{ steps\.build\.outputs\.artifact_name \}\}\n {10}path: out\n/);
  assert.ok(indexOfStep('Leak gate') < indexOfStep('Write the summary'));
  assert.ok(indexOfStep('Leak gate') < indexOfStep('Upload the result'));
  assert.equal(indexOfStep('Remove the Steam folder'), scanSteps.length - 1);
  assert.match(step('Remove the Steam folder'), /\n {8}if: always\(\)\n/);
  assert.match(step('Remove the Steam folder'), /-Phase Folder\n/);
  assert.match(step('Install the game client'), /timeout-minutes: 40\n/);
});

test('workflow: every action is pinned to a commit, and no step runs a file from the downloaded game', () => {
  for (const m of wf.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
  assert.ok(!/\bInstallDir\b.*\.ps1|& \$env:INSTALL_DIR|Invoke-Expression|iex /i.test(wf));
});

test('workflow and scripts: no text names the non-default Steam branch', () => {
  assert.ok(!/test_branch|public_test/i.test(wfRaw));
  assert.ok(!/test_branch|public_test/i.test(readFileSync(script, 'utf8')));
});

test('the Steam-busy checks count a layout scan', () => {
  assert.match(readFileSync(join(wfDir, 'sr-layout-refresh.yml'), 'utf8'), /test\("sr-\(client-check\|client-rig\|data-extract\|symbol-lookup\|layout-scan\|private-check\)\[\.\]yml"\)/);
  assert.match(readFileSync(join(here, 'planner-extract.mjs'), 'utf8'), /STEAM_WORKFLOW = \/sr-\(client-check\|client-rig\|data-extract\|symbol-lookup\|layout-scan\|private-check\|layout-refresh\)\[\.\]yml\//);
});

test('the node tests workflow runs this file', () => {
  assert.match(readFileSync(join(wfDir, 'sr-node-tests.yml'), 'utf8'), /ci\/layout-scan\.test\.mjs/);
});
