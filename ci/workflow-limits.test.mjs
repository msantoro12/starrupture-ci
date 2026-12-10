// Every workflow job has a timeout, and the concurrency groups are a pinned table.
//
//   node --test ci/workflow-limits.test.mjs
//
// 1. Every job sets `timeout-minutes`. A job that calls a reusable workflow (`uses:`) cannot set it;
//    the callee's jobs carry their own, and those are listed in NO_TIMEOUT_CALLERS.
// 2. Every `concurrency` group (workflow level or job level) is a row of GROUPS, with the workflow
//    files that use it. A new group, a changed group name or a new file in a group fails until the
//    table is updated, so a change to what queues behind what is always a visible edit.
// 3. A group whose jobs publish (a job named publish, sign, store or push) has `queue: max`, or its row
//    says why not. Without `queue: max` GitHub keeps one running and one pending run per group, and
//    a newer pending run replaces an older one.
// Reads the files as text, the way the other workflow tests do.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wfDir = join(root, '.github', 'workflows');

// Jobs that call a reusable workflow, which cannot set timeout-minutes. 'file:job' -> why it is fine.
const NO_TIMEOUT_CALLERS = {
  'sr-client-check.yml:rig-branch': 'calls sr-client-rig.yml, whose rig job has timeout-minutes',
  'sr-client-check.yml:rig-other': 'calls sr-client-rig.yml, whose rig job has timeout-minutes',
  'sr-client-check.yml:rig-feed': 'calls sr-client-rig.yml, whose rig job has timeout-minutes',
  'sr-client-check.yml:rig-feed-other': 'calls sr-client-rig.yml, whose rig job has timeout-minutes',
  'sr-client-check.yml:catalog': 'calls sr-plugin-catalog.yml, whose catalog-publish job has timeout-minutes',
  'sr-layout-refresh.yml:refresh': 'calls sr-client-check.yml, whose jobs have timeout-minutes',
  'sr-watch.yml:build': 'calls sr-build-all.yml, whose jobs have timeout-minutes',
  'sr-watch.yml:client-check': 'calls sr-client-check.yml, whose jobs have timeout-minutes',
  'sr-watch.yml:server-check': 'calls sr-server-check.yml, whose jobs have timeout-minutes',
  'sr-watch.yml:mod-index': 'calls sr-mod-index.yml, whose jobs have timeout-minutes',
};

// Every concurrency group as written in the workflow (an expression stays an expression).
//   files        the workflow files that use it
//   queueMax     whether every use sets `queue: max`
//   publishes    whether a job of the group publishes, signs, stores or pushes (by job name)
//   noQueueWhy   for a publishing group without queue max: why that is accepted today
const GROUPS = {
  "${{ inputs.first_publish == true && 'sr-first-publish' || format('sr-run-{0}-{1}-{2}', github.run_id, github.run_attempt, inputs.branch) }}": {
    files: ['sr-client-check.yml'], queueMax: false, publishes: true,
    noQueueWhy: 'a name unique to the run, except the first publish; the publish job itself also waits in vmap-publish, so the group never queues two publishes against each other',
  },
  'sr-client-rig': {
    files: ['sr-client-check.yml', 'sr-client-rig.yml', 'sr-data-extract.yml', 'sr-layout-scan.yml', 'sr-private-check.yml', 'sr-symbol-lookup.yml'],
    queueMax: true, publishes: false,
  },
  "${{ inputs.test_autopilot == true && 'vmap-layouts-rehearsal' || 'vmap-layouts' }}": {
    files: ['sr-client-check.yml'], queueMax: false, publishes: true,
    noQueueWhy: 'the layout-store job adds one asset per build to the layouts release and a replaced pending run is stored again by the next check of that build',
  },
  "${{ inputs.test_autopilot == true && 'vmap-map-mode-rehearsal' || 'vmap-map-mode' }}": {
    files: ['sr-client-check.yml'], queueMax: false, publishes: false,
  },
  'vmap-publish': {
    files: ['sr-client-check.yml', 'sr-mod-index.yml', 'sr-plugin-catalog.yml', 'sr-server-check.yml'],
    queueMax: false, publishes: true,
    noQueueWhy: 'the client, server, mod index and catalog publishes share it without queue max, so a newer pending publish replaces an older pending one',
  },
  'sr-layout-refresh': { files: ['sr-layout-refresh.yml'], queueMax: true, publishes: false },
  'sr-mod-index-auto': { files: ['sr-mod-index-auto.yml'], queueMax: false, publishes: false },
  'sr-server-check': { files: ['sr-server-check.yml'], queueMax: false, publishes: false },
  'sr-server-map': { files: ['sr-server-check.yml'], queueMax: false, publishes: false },
  'sr-watch': { files: ['sr-watch.yml'], queueMax: true, publishes: false },
  'sr-run-watchdog': { files: ['sr-watchdog.yml'], queueMax: false, publishes: false },
};

const PUBLISHING_JOB = /publish|sign|store|push/;

const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

// The jobs of one workflow text, and its concurrency uses.
//   jobs          [{ name, line, timeout, uses }]
//   concurrency   [{ line, level: 'workflow'|'job', job, group, queueMax }]
export function parseWorkflow(text) {
  const lines = text.split('\n');
  const jobs = [];
  const concurrency = [];
  let inJobs = false;
  let job = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^jobs:/.test(l)) { inJobs = true; continue; }
    if (/^[A-Za-z]/.test(l)) inJobs = false;
    let m;
    if (inJobs && (m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l))) { job = { name: m[1], line: i + 1, timeout: false, uses: false }; jobs.push(job); continue; }
    if (inJobs && job) {
      if (/^ {4}timeout-minutes:/.test(l)) job.timeout = true;
      if (/^ {4}uses:/.test(l)) job.uses = true;
    }
    const level = /^concurrency:/.test(l) ? 'workflow' : inJobs && /^ {4}concurrency:/.test(l) ? 'job' : null;
    if (!level) continue;
    const pad = level === 'workflow' ? 2 : 6;
    const inline = /^\s*concurrency:\s*(\S.*)$/.exec(l);
    const use = { line: i + 1, level, job: level === 'job' ? job.name : null, group: inline ? inline[1].trim() : null, queueMax: false };
    for (let k = i + 1; k < lines.length && new RegExp(`^ {${pad}}\\S`).test(lines[k]); k++) {
      const g = /^\s*group:\s*(.*\S)\s*$/.exec(lines[k]);
      if (g) use.group = g[1];
      if (/^\s*queue:\s*max\s*$/.test(lines[k])) use.queueMax = true;
    }
    concurrency.push(use);
  }
  return { jobs, concurrency };
}

const workflows = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => ({ file: f, ...parseWorkflow(read(join(wfDir, f))) }));

test('every job has timeout-minutes, except the listed callers of reusable workflows', () => {
  const missing = [];
  const seen = new Set();
  for (const w of workflows) {
    for (const j of w.jobs) {
      const key = `${w.file}:${j.name}`;
      if (j.timeout) {
        if (key in NO_TIMEOUT_CALLERS) missing.push(`${key} sets a timeout; remove it from NO_TIMEOUT_CALLERS`);
        continue;
      }
      if (key in NO_TIMEOUT_CALLERS) {
        seen.add(key);
        if (!j.uses) missing.push(`${key} is listed as a caller but has no uses:`);
        continue;
      }
      missing.push(`.github/workflows/${w.file}:${j.line}: job ${j.name} has no timeout-minutes${j.uses ? ' (a caller: list it in NO_TIMEOUT_CALLERS)' : ''}`);
    }
  }
  for (const key of Object.keys(NO_TIMEOUT_CALLERS)) if (!seen.has(key)) missing.push(`${key} is in NO_TIMEOUT_CALLERS but is not a caller without a timeout`);
  assert.deepEqual(missing, []);
});

test('the parser finds jobs, timeouts and callers in a sample', () => {
  const w = parseWorkflow('on: x\nconcurrency:\n  group: g\n  queue: max\njobs:\n  a:\n    timeout-minutes: 5\n    concurrency:\n      group: h\n  b:\n    uses: ./x.yml\n');
  assert.deepEqual(w.jobs.map((j) => [j.name, j.timeout, j.uses]), [['a', true, false], ['b', false, true]]);
  assert.deepEqual(w.concurrency.map((c) => [c.level, c.job, c.group, c.queueMax]), [['workflow', null, 'g', true], ['job', 'a', 'h', false]]);
});

// group -> { files, queueMax, publishes } as the workflows say it.
function actualGroups() {
  const out = {};
  for (const w of workflows) {
    for (const c of w.concurrency) {
      assert.ok(c.group, `${w.file}:${c.line}: a concurrency block with no group`);
      const g = (out[c.group] ??= { files: new Set(), queueMax: true, publishes: false });
      g.files.add(w.file);
      if (!c.queueMax) g.queueMax = false;
      const carriers = c.level === 'job' ? w.jobs.filter((j) => j.name === c.job) : w.jobs;
      if (carriers.some((j) => PUBLISHING_JOB.test(j.name))) g.publishes = true;
    }
  }
  return out;
}

test('every concurrency group is a row of the table, with the files that use it', () => {
  const actual = actualGroups();
  const shape = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { files: [...v.files].sort(), queueMax: v.queueMax }]));
  const pinned = Object.fromEntries(Object.entries(GROUPS).map(([k, v]) => [k, { files: [...v.files].sort(), queueMax: v.queueMax }]));
  assert.deepEqual(shape(actual), pinned, 'a concurrency group changed: update GROUPS (and say why in the PR)');
});

test('a group with a publishing job pairs with queue: max or says why not', () => {
  const actual = actualGroups();
  const bad = [];
  for (const [name, row] of Object.entries(GROUPS)) {
    const a = actual[name];
    if (a.publishes !== row.publishes) bad.push(`${name}: publishes is ${a.publishes} in the workflows, ${row.publishes} in GROUPS`);
    if (row.publishes && !row.queueMax && !(row.noQueueWhy && row.noQueueWhy.length > 20)) bad.push(`${name}: publishes without queue: max and no noQueueWhy`);
    if (row.noQueueWhy && !(row.publishes && !row.queueMax)) bad.push(`${name}: has noQueueWhy but is not a publishing group without queue: max`);
  }
  assert.deepEqual(bad, []);
});
