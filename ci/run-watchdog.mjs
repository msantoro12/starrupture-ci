#!/usr/bin/env node
// The run watchdog: force-cancels a pipeline run that has been going far longer than its workflow can,
// and raises one alert for it.
//
//   node ci/run-watchdog.mjs --repo <owner/name> --owner <login> [--self-run <id>] [--limits ci/run-watchdog-limits.json] [--dry-run]
//
// Why: a job timeout and a step timeout did not end a layout refresh that hung for about 1.5 hours; a normal cancel
// did not either, and only the force cancel did. A hung run holds its concurrency group and every run behind it.
//
// A run qualifies when all of these hold:
//   - it is in_progress (a queued, waiting or pending run is a victim of a hung run, not the cause; a run that waits
//     for an environment approval is waiting for a person);
//   - its workflow file is in ci/run-watchdog-limits.json (workflow file -> the most minutes ONE JOB of a run of it
//     may be in progress). A workflow that is not listed is never touched, this one included;
//   - one of its jobs has been in_progress for longer than that limit. Time a run or a job spends waiting for a
//     runner or a concurrency group is not counted: only a job that is running counts, so a healthy run that queues
//     behind another is never cancelled for waiting;
//   - it is not this run.
// A qualifying run whose jobs include a job that writes (publish, sign, store, push, delete) that has started is NOT
// cancelled: a cancel in the middle of a write could leave the feed, the stored layout or a branch half written. It is
// alerted only, once. A run whose jobs cannot be read is alerted only, under its own title. Every other qualifying run
// gets the force cancel (POST .../force-cancel, then the normal cancel if that is refused), and an alert whose title
// names the workflow, the run and what was done. A force cancel skips `always()` cleanup steps.
//
// One alert per run: an issue with that title (open or closed) that carries the run's marker is not raised again.
// --dry-run lists what would happen and changes nothing.
// Exit codes: 0 done; 1 the run list could not be read, a cancel failed or an alert could not be raised; 2 usage error.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMain } from './layout-diff.mjs';
import { alreadyRaised, raise } from './pipeline-alert.mjs';

export const SELF_WORKFLOW = 'sr-watchdog.yml';

// A job that writes something a cancel could leave half done. The names in this repository: "publish the feed",
// "server-publish", "mod-index-publish", "catalog-publish", the sign job of vmap-sign.yml, "store the public layout"
// (a release upload that replaces the file), "push the map rows to the loader fork", "delete the feed-path loader" and
// "delete the rehearsal loader branch". A called job is listed as "<caller job> / <job>".
export const PUBLISH_JOB = /publish|sign|store|push|delete/i;

// The workflow file of a run: the last part of its path, without the "@ref" a called run can carry.
export const workflowFile = (path) => String(path ?? '').split('@')[0].split('/').pop();

// Minutes since the run started (the start of its latest attempt, else its creation). This only picks the runs worth
// reading jobs for: a job cannot be older than its run.
export function ageMinutes(run, now) {
  const start = Date.parse(run?.run_started_at ?? run?.created_at ?? '');
  return Number.isFinite(start) ? Math.floor((now - start) / 60000) : 0;
}

// True when a job has really begun: it is not queued, waiting for an approval, pending or skipped.
export const jobStarted = (job) => Boolean(job?.started_at) && !['queued', 'waiting', 'pending', 'requested'].includes(job.status) && job.conclusion !== 'skipped';

// Minutes the longest-running in-progress job has been going; 0 when no job is in progress.
export const runningMinutes = (jobs, now) => Math.max(0, ...(Array.isArray(jobs) ? jobs : [])
  .filter((j) => j?.status === 'in_progress' && Date.parse(j.started_at ?? '') > 0)
  .map((j) => Math.floor((now - Date.parse(j.started_at)) / 60000)));

export const holdsPublish = (jobs) => (Array.isArray(jobs) ? jobs : []).some((j) => PUBLISH_JOB.test(String(j?.name ?? '')) && jobStarted(j));

// The runs that qualify, oldest first: { run, file, age, limit }.
export function qualifying({ runs, limits, now, selfRunId = '' }) {
  return (Array.isArray(runs) ? runs : [])
    .filter((r) => r && r.status === 'in_progress' && String(r.id) !== String(selfRunId))
    .map((r) => ({ run: r, file: workflowFile(r.path), age: ageMinutes(r, now) }))
    .filter((q) => q.file !== SELF_WORKFLOW && Object.hasOwn(limits, q.file))
    .map((q) => ({ ...q, limit: limits[q.file] }))
    .filter((q) => q.age > q.limit)
    .sort((a, b) => b.age - a.age);
}

export const alertTitle = ({ name, id, limit, action }) => {
  const what = {
    cancelled: 'was force-cancelled',
    held: 'is not cancelled: a publish job has started',
    unreadable: 'is not cancelled: its jobs could not be read',
    failed: 'could not be cancelled',
  }[action];
  return `SR run watchdog: ${name} run ${id} ran past ${limit} min and ${what}`;
};

export const marker = (id) => `<!-- sr-run-watchdog:${id} -->`;

export function alertBody({ owner, repo, q, action, error }) {
  const { run, file, age, limit } = q;
  const did = {
    cancelled: 'The watchdog force-cancelled it, so its concurrency group and the runs waiting behind it are free.',
    held: 'It was NOT cancelled: one of its jobs that writes (publish, sign, store, push or delete) has started, and a cancel in the middle of a write could leave a signed file, the stored layout or a branch half written. Check the run by hand and cancel it only if that job is stuck.',
    unreadable: `It was NOT cancelled: the watchdog could not read its jobs (${error || 'no reason given'}), so it cannot tell whether a publish has started. Check the run by hand.`,
    failed: `Neither the force cancel nor the normal cancel was accepted (${error || 'no reason given'}). Cancel it by hand: \`gh api -X POST repos/${repo}/actions/runs/${run.id}/force-cancel\`.`,
  }[action];
  return [marker(run.id),
    `@${owner} [${run.name ?? file} run ${run.id}](${run.html_url}) of \`${file}\` has had a job in progress for ${age} minutes. A job of this workflow is allowed ${limit} minutes (ci/run-watchdog-limits.json).`,
    '', did].join('\n') + '\n';
}

// True when a fresh read shows the run completed. A read that fails, or an io without one, counts as not ended.
function ended(io, id) {
  try { return io.finished?.(id) === true; } catch { return false; }
}

// One sweep. `io` carries every outside effect: runs(), jobs(id), cancel(id) (throws when refused), alerted({title, marker}), raise({title, body}),
// and finished(id), optional: true when a fresh read shows the run completed. A cancel that is refused because the run ended
// since the sweep read it is then logged and not alerted.
// Returns the list of { id, file, age, limit, action } it decided on; `age` is the minutes the longest-running job has been in
// progress. A run that qualified by its start time but has no job past the limit is left out.
export async function sweep({ io, limits, owner, now = Date.now(), selfRunId = '', dryRun = false, log = console.log }) {
  const out = [];
  for (const cand of qualifying({ runs: io.runs(), limits, now, selfRunId })) {
    const { run, file, limit } = cand;
    let action;
    let error = '';
    let jobs = null;
    try { jobs = io.jobs(run.id); } catch (e) { error = String(e.message).split('\n')[0]; }
    const age = jobs === null ? cand.age : runningMinutes(jobs, now);
    if (jobs !== null && age <= limit) { log(`${file} run ${run.id}: no job in progress for more than ${limit} min (longest ${age}), left alone`); continue; }
    const q = { ...cand, age };
    if (jobs === null) action = 'unreadable';
    else if (holdsPublish(jobs)) action = 'held';
    else action = 'cancel';
    log(`${file} run ${run.id}: ${age} min, limit ${limit}: ${{ unreadable: `jobs not readable (${error}), alert only`, held: 'a job that writes has started, alert only', cancel: 'force cancel' }[action]}`);
    if (dryRun) { out.push({ id: run.id, file, age, limit, action: action === 'cancel' ? 'would-cancel' : 'would-alert' }); continue; }
    if (action === 'cancel') {
      try { io.cancel(run.id); action = 'cancelled'; } catch (e) { action = 'failed'; error = String(e.message).split('\n')[0]; }
      if (action === 'failed' && ended(io, run.id)) {
        log(`${file} run ${run.id}: the cancel was refused (${error}) but the run has completed since, no alert`);
        out.push({ id: run.id, file, age, limit, action: 'ended', raised: false, alertFailed: false });
        continue;
      }
    }
    const title = alertTitle({ name: run.name ?? file, id: run.id, limit, action });
    const mark = marker(run.id);
    let raised = false;
    let alertFailed = false;
    try {
      if (!io.alerted({ title, marker: mark })) { io.raise({ title, body: alertBody({ owner, repo: io.repo, q, action, error }) }); raised = true; }
    } catch (e) { alertFailed = true; log(`::error title=Run watchdog::the alert for run ${run.id} (${action}) could not be raised: ${String(e.message).split('\n')[0]}`); }
    out.push({ id: run.id, file, age, limit, action, raised, alertFailed });
  }
  if (!out.length) log('no run is past its limit');
  return out;
}

export const loadLimits = (file) => JSON.parse(readFileSync(file, 'utf8'));

// ---- the command line: the real effects ------------------------------------------------------

const exec = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const jsonLines = (text) => String(text ?? '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

export function realIo({ repo, owner, run = exec }) {
  const alertCall = (a) => run(a[0] === 'label' || a[0] === 'issue' ? [...a, '-R', repo] : a);
  return {
    repo,
    runs: () => jsonLines(run(['api', `repos/${repo}/actions/runs?status=in_progress&per_page=100`, '--paginate', '--jq',
      '.workflow_runs[] | {id, name, path, status, event, run_started_at, created_at, html_url}'])),
    jobs: (id) => jsonLines(run(['api', `repos/${repo}/actions/runs/${id}/jobs?per_page=100`, '--paginate', '--jq',
      '.jobs[] | {name, status, conclusion, started_at}'])),
    // The force cancel ends a run that ignores the normal one; when it is refused, the normal cancel is tried.
    cancel: (id) => {
      try { run(['api', '-X', 'POST', `repos/${repo}/actions/runs/${id}/force-cancel`]); } catch (e) {
        try { run(['api', '-X', 'POST', `repos/${repo}/actions/runs/${id}/cancel`]); } catch (e2) { throw new Error(`${String(e.stderr || e.message).trim().split('\n')[0]}; ${String(e2.stderr || e2.message).trim().split('\n')[0]}`); }
      }
    },
    finished: (id) => run(['api', `repos/${repo}/actions/runs/${id}`, '--jq', '.status']).trim() === 'completed',
    alerted: ({ title, marker: m }) => alreadyRaised({ title, marker: m, repo, call: alertCall }),
    raise: ({ title, body }) => {
      const file = join(mkdtempSync(join(tmpdir(), 'run-watchdog-')), 'alert.md');
      writeFileSync(file, body);
      raise({ title, bodyFile: file, owner, call: alertCall });
    },
  };
}

function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') { out.dryRun = true; continue; }
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`bad argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[++i];
  }
  for (const k of ['repo', 'owner']) if (!out[k]) throw new Error(`--${k} is required`);
  return out;
}

if (isMain(import.meta.url)) {
  let a;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`${e.message}\nusage: run-watchdog.mjs --repo <owner/name> --owner <login> [--self-run id] [--limits file] [--dry-run]`);
    process.exit(2);
  }
  try {
    const limits = loadLimits(a.limits ?? 'ci/run-watchdog-limits.json');
    const done = await sweep({ io: realIo({ repo: a.repo, owner: a.owner }), limits, owner: a.owner, selfRunId: a['self-run'] ?? '', dryRun: a.dryRun });
    if (done.some((d) => d.action === 'failed' || d.alertFailed)) process.exitCode = 1;
  } catch (e) {
    const why = String(e.stderr || e.message).trim().split('\n')[0];
    console.error(`run-watchdog: ${why}`);
    console.log(`::error title=Run watchdog::${why}`);
    process.exitCode = 1;
  }
}
