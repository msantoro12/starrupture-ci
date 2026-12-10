// Reads the layouts of a list of classes and members from the PDB of the current public build of
// the game client, with sr-aobscan --layout. Run by .github/workflows/sr-layout-scan.yml; the
// Steam download and cleanup are the other jobs' scripts (ci/client-rig-launch.ps1,
// ci/steam-cleanup.ps1), and the scan itself is one sr-aobscan-client.exe call in the workflow.
//
//   node ci/layout-scan.mjs check     validate KEYS and BUILDID, write OUT_DIR/keys.txt and the step outputs
//   node ci/layout-scan.mjs build     check the install (INSTALL_DIR) is the requested build, write the step outputs
//   node ci/layout-scan.mjs summary   write the run summary from OUT_DIR/layout-target.json
//
// The key list is data: it is validated line by line against a strict pattern and read from the
// environment, never put on a command line. Exit codes: 0 done, 1 failed, 2 usage.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './layout-diff.mjs';
import { parseLayoutReport } from './layout-table.mjs';
import { clOf, findExe, parseManifest, productVersion } from './symbol-lookup.mjs';

export const MAX_KEYS = 600;
export const MAX_KEY = 200;
export const MAX_INPUT = 65536;
const BRANCH = 'public';
const BUILDID_RX = /^\d{1,20}$/;

// ---- the inputs -------------------------------------------------------------------------------

// One key: `Class`, `Class::Member`, a namespace-qualified one, or one with a template argument
// list (`TClassMap<EClassRepNodeMapping>::Map`). Letters, digits and underscore, `::` between
// names; `<`, `>`, `,`, `*` and single spaces only inside a balanced <...>.
export function isKey(key) {
  if (key.length > MAX_KEY || !/^[A-Za-z_][A-Za-z0-9_:<>, *]*$/.test(key)) return false;
  if (/ {2}|:::|, ,|\s$/.test(key)) return false;
  let depth = 0;
  for (let i = 0; i < key.length; i++) {
    const c = key[i];
    if (c === '<') depth++;
    else if (c === '>') { if (--depth < 0) return false; }
    else if (depth === 0 && (c === ',' || c === '*' || c === ' ')) return false;
    else if (c === ':') {
      if (key[i + 1] !== ':') return false;
      if (!/[A-Za-z_]/.test(key[i + 2] ?? '') || i === 0 || !/[A-Za-z0-9_>]/.test(key[i - 1])) return false;
      i++;
    }
  }
  return depth === 0;
}

const shown = (s) => JSON.stringify(String(s).slice(0, 60));

// The keys of a pasted list, in order, without repeats. `#` starts a comment; blank lines are skipped.
export function parseKeys(text) {
  const raw = String(text ?? '');
  if (raw.length > MAX_INPUT) throw new Error(`keys is longer than ${MAX_INPUT} characters`);
  const keys = new Set();
  raw.split(/\r?\n/).forEach((line, i) => {
    const key = line.replace(/#.*$/, '').trim();
    if (key === '') return;
    if (!isKey(key)) throw new Error(`keys line ${i + 1} is not a key (a class, Class::Member, or a name with a <...> argument list): ${shown(key)}`);
    keys.add(key);
  });
  if (keys.size === 0) throw new Error('keys holds no key');
  if (keys.size > MAX_KEYS) throw new Error(`keys holds ${keys.size} keys, at most ${MAX_KEYS}`);
  return [...keys];
}

// Blank is "any build"; anything else must be a Steam build id.
export function parseBuildId(text) {
  const s = String(text ?? '').trim();
  if (s !== '' && !BUILDID_RX.test(s)) throw new Error(`buildid must be digits (got ${shown(s)})`);
  return s;
}

export const artifactName = (buildid) => `layout-scan-${buildid}`;

// ---- the install ------------------------------------------------------------------------------

// The build the install holds, the exe and its CL. A requested build id that is not the installed
// one fails here, before the scan.
export function checkBuild({ installDir, want = '', branch = BRANCH, appId = '1631270' }, io = {}) {
  const manifestPath = join(installDir, 'steamapps', `appmanifest_${appId}.acf`);
  if (!existsSync(manifestPath)) throw new Error('the install has no Steam manifest');
  const manifest = parseManifest(readFileSync(manifestPath, 'utf8'));
  if (!manifest.buildid || manifest.betaKey !== branch) throw new Error(`the install is build ${manifest.buildid || '?'} of branch ${JSON.stringify(manifest.betaKey)}, not branch ${branch}`);
  if (want && want !== manifest.buildid) throw new Error(`Steam installed build ${manifest.buildid}, not the requested build ${want}`);
  const exe = (io.findExe ?? findExe)(installDir);
  const pv = (io.productVersion ?? productVersion)(exe);
  const cl = clOf(pv);
  if (!cl) throw new Error(`the exe has no CL in its product version (${shown(pv)})`);
  return { buildid: manifest.buildid, cl, exe, productVersion: pv };
}

// ---- the result -------------------------------------------------------------------------------

// Counts and the keys that did not resolve, from an sr-aobscan --layout --json report.
export function summarize(reportText) {
  const keys = parseLayoutReport(reportText, 'layout-target.json');
  const failing = keys.filter((k) => k.result !== 'OK').map((k) => ({ key: k.key, result: k.result }));
  return { keys: keys.length, resolved: keys.length - failing.length, unresolved: failing.length, failing };
}

export function renderSummary({ buildid, cl, counts }) {
  const lines = [
    '### Layout scan',
    '',
    `build ${buildid}, CL-${cl}: ${counts.keys} keys, ${counts.resolved} resolved, ${counts.unresolved} unresolved`,
  ];
  if (counts.failing.length) {
    lines.push('', '| key | result |', '| --- | --- |', ...counts.failing.slice(0, MAX_KEYS).map((f) => `| \`${f.key}\` | ${f.result} |`));
  }
  return `${lines.join('\n')}\n`;
}

// ---- the command line -------------------------------------------------------------------------

const oneLine = (s) => String(s).replace(/\s+/g, ' ').slice(0, 400);

function fail(e) {
  console.log(`::error title=Layout scan::${oneLine(e.message)}`);
  process.exitCode = 1;
}

function setOutputs(pairs) {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join(''));
}

if (isMain(import.meta.url)) {
  const env = process.env;
  const cmd = process.argv[2];
  try {
    if (cmd === 'check') {
      const keys = parseKeys(env.KEYS);
      const want = parseBuildId(env.BUILDID);
      const outDir = env.OUT_DIR || 'out';
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'keys.txt'), `${keys.join('\n')}\n`, 'ascii');
      setOutputs({ key_count: keys.length, want_build: want });
      console.log(`${keys.length} keys, ${want ? `build ${want}` : 'the build Steam installs'}`);
    } else if (cmd === 'build') {
      const r = checkBuild({ installDir: env.INSTALL_DIR, want: parseBuildId(env.BUILDID) });
      setOutputs({ buildid: r.buildid, cl: r.cl, exe: r.exe, artifact_name: artifactName(r.buildid) });
      console.log(`Build ${r.buildid}, CL-${r.cl} (${r.productVersion})`);
    } else if (cmd === 'summary') {
      const outDir = env.OUT_DIR || 'out';
      const counts = summarize(readFileSync(join(outDir, 'layout-target.json'), 'utf8'));
      const text = renderSummary({ buildid: env.BUILD_ID, cl: env.BUILD_CL, counts });
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
      console.log(text);
    } else {
      console.error('usage: layout-scan.mjs check | build | summary');
      process.exitCode = 2;
    }
  } catch (e) {
    fail(e);
  }
}
