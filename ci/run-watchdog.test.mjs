// Tests for the run watchdog (ci/run-watchdog.mjs, sr-watchdog.yml, ci/run-watchdog-limits.json).
//
//   node --test ci/run-watchdog.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ageMinutes, alertBody, alertTitle, holdsPublish, jobStarted, loadLimits, qualifying, realIo, runningMinutes, sweep, workflowFile } from './run-watchdog.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-12-09T12:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();
const LIMITS = { 'sr-layout-refresh.yml': 75, 'sr-watch.yml': 480, 'sr-data-extract.yml': 240 };
const mk = (id, file, ageMin, over = {}) => ({ id, name: `name of ${file}`, path: `.github/workflows/${file}`, status: 'in_progress', event: 'schedule', run_started_at: minutesAgo(ageMin), created_at: minutesAgo(ageMin), html_url: `https://github.com/o/r/actions/runs/${id}`, ...over });

test('the run age is counted from the start of the run, the workflow file from the path', () => {
  assert.equal(ageMinutes(mk(1, 'sr-watch.yml', 90), NOW), 90);
  assert.equal(ageMinutes({ created_at: minutesAgo(10) }, NOW), 10, 'no start time: the creation time');
  assert.equal(ageMinutes({}, NOW), 0);
  assert.equal(workflowFile('.github/workflows/sr-watch.yml'), 'sr-watch.yml');
  assert.equal(workflowFile('.github/workflows/sr-watch.yml@refs/heads/main'), 'sr-watch.yml');
});

test('which runs qualify: in progress, listed, past the limit, and not this one', () => {
  const runs = [
    mk(1, 'sr-layout-refresh.yml', 90),                                   // the hung refresh
    mk(2, 'sr-layout-refresh.yml', 70),                                   // inside its limit
    mk(3, 'sr-layout-refresh.yml', 90, { status: 'queued' }),            // a victim waiting, not the cause
    mk(4, 'sr-layout-refresh.yml', 90, { status: 'waiting' }),
    mk(5, 'sr-layout-refresh.yml', 90, { status: 'completed' }),
    mk(6, 'engine-test.yml', 9999),                                       // not in the table
    mk(7, 'sr-watchdog.yml', 9999),                                       // this workflow, never
    mk(8, 'sr-watch.yml', 500),                                           // past 480
    mk(9, 'sr-layout-refresh.yml', 200),                                  // this run itself (by id)
    mk(10, 'sr-watch.yml', 480),                                          // exactly at the limit is not past it
  ];
  const q = qualifying({ runs, limits: { ...LIMITS, 'sr-watchdog.yml': 1 }, now: NOW, selfRunId: '9' });
  assert.deepEqual(q.map((x) => x.run.id), [8, 1], 'oldest first; own workflow and own run left out even when listed');
  assert.deepEqual(q.map((x) => [x.age, x.limit]), [[500, 480], [90, 75]]);
  assert.deepEqual(qualifying({ runs: null, limits: LIMITS, now: NOW }), []);
});

test('a started publish or sign job holds the run; queued, waiting and skipped ones do not', () => {
  const j = (name, over = {}) => ({ name, status: 'in_progress', conclusion: null, started_at: minutesAgo(5), ...over });
  assert.equal(holdsPublish([j('poll'), j('client-check (public) / publish the feed')]), true);
  assert.equal(holdsPublish([j('server-check (public) / server-publish', { status: 'completed', conclusion: 'success' })]), true, 'a finished publish job has started too');
  assert.equal(holdsPublish([j('catalog-publish'), j('mod-index-publish')]), true);
  assert.equal(holdsPublish([j('sign the feed')]), true);
  assert.equal(holdsPublish([j('client-check (public) / store the public layout')]), true, 'a release upload that replaces the stored layout');
  assert.equal(holdsPublish([j('client-check (public) / push the map rows to the loader fork')]), true);
  assert.equal(holdsPublish([j('client-check (public) / delete the rehearsal loader branch')]), true);
  assert.equal(holdsPublish([j('publish the feed', { status: 'queued', started_at: null })]), false);
  assert.equal(holdsPublish([j('publish the feed', { status: 'waiting', started_at: minutesAgo(1) })]), false, 'waiting for an approval');
  assert.equal(holdsPublish([j('publish the feed', { status: 'completed', conclusion: 'skipped' })]), false);
  assert.equal(holdsPublish([j('poll'), j('refresh the public layout')]), false);
  assert.equal(holdsPublish([]), false);
  assert.equal(jobStarted(j('x')), true);
});

test('only a job that is in progress counts for the running time; waiting and finished jobs do not', () => {
  const j = (status, startedMin, over = {}) => ({ name: 'x', status, conclusion: null, started_at: minutesAgo(startedMin), ...over });
  assert.equal(runningMinutes([j('in_progress', 90), j('in_progress', 10)], NOW), 90);
  assert.equal(runningMinutes([j('queued', 300), j('pending', 300), j('waiting', 300), j('completed', 300, { conclusion: 'success' })], NOW), 0, 'a job that waits for a group or a runner is not running');
  assert.equal(runningMinutes([], NOW), 0);
  assert.equal(runningMinutes(null, NOW), 0);
  assert.equal(runningMinutes([j('in_progress', 5, { started_at: null })], NOW), 0);
});

// A fake for every outside effect of a sweep.
const running = (name, startedMin) => ({ name, status: 'in_progress', conclusion: null, started_at: minutesAgo(startedMin) });
const fakeIo = ({ runs, jobs = {}, refuse = false, alerted = [], failRaise = false, finished }) => {
  const calls = [];
  return {
    calls,
    io: {
      repo: 'o/r',
      ...(finished === undefined ? {} : { finished: (id) => { if (finished instanceof Error) throw finished; calls.push(['reread', id]); return finished; } }),
      runs: () => runs,
      jobs: (id) => { if (jobs[id] instanceof Error) throw jobs[id]; return jobs[id] ?? []; },
      cancel: (id) => { if (refuse) throw new Error('403 not allowed\nsecond line'); calls.push(['cancel', id]); },
      alerted: ({ title }) => alerted.includes(title),
      raise: ({ title, body }) => { if (failRaise) throw new Error('HTTP 500\nbody'); calls.push(['raise', title, body]); },
    },
  };
};
const go = (f, over = {}) => sweep({ io: f.io, limits: LIMITS, owner: 'me', now: NOW, log: () => {}, ...over });

test('the hung refresh is force-cancelled and alerted once, with the workflow, the run and the cause in the title', async () => {
  const f = fakeIo({ runs: [mk(11, 'sr-layout-refresh.yml', 90)], jobs: { 11: [{ name: 'steam is idle', status: 'completed', conclusion: 'success', started_at: minutesAgo(89) }, running('check (public) / refresh the public layout', 85)] } });
  const out = await go(f);
  assert.deepEqual(out.map((d) => [d.id, d.action, d.raised]), [[11, 'cancelled', true]]);
  assert.deepEqual(f.calls.map((c) => c[0]), ['cancel', 'raise']);
  assert.equal(f.calls[1][1], 'SR run watchdog: name of sr-layout-refresh.yml run 11 ran past 75 min and was force-cancelled');
  assert.match(f.calls[1][2], /^<!-- sr-run-watchdog:11 -->\n@me \[name of sr-layout-refresh\.yml run 11\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/11\) of `sr-layout-refresh\.yml` has had a job in progress for 85 minutes\. A job of this workflow is allowed 75 minutes/);
  assert.ok(f.calls[1][2].includes('force-cancelled it'));
});

test('a run with a started write job is alerted and not cancelled; a run whose jobs cannot be read is alerted under its own title', async () => {
  const f = fakeIo({
    runs: [mk(21, 'sr-watch.yml', 600), mk(22, 'sr-watch.yml', 700)],
    jobs: { 21: [running('client-check (public) / publish the feed', 30), running('poll', 500)], 22: new Error('HTTP 502\nbody') },
  });
  const out = await go(f);
  assert.deepEqual(out.map((d) => [d.id, d.action]), [[22, 'unreadable'], [21, 'held']]);
  assert.ok(!f.calls.some((c) => c[0] === 'cancel'), 'nothing is cancelled');
  const titles = f.calls.filter((c) => c[0] === 'raise').map((c) => c[1]);
  assert.deepEqual(titles, [
    'SR run watchdog: name of sr-watch.yml run 22 ran past 480 min and is not cancelled: its jobs could not be read',
    'SR run watchdog: name of sr-watch.yml run 21 ran past 480 min and is not cancelled: a publish job has started',
  ]);
  const bodies = f.calls.filter((c) => c[0] === 'raise').map((c) => c[2]);
  assert.ok(bodies[0].includes('could not read its jobs (HTTP 502)'));
  assert.ok(bodies[1].includes('NOT cancelled') && bodies[1].includes('publish, sign, store, push or delete'));
});

test('one alert per run: a title that is already raised is not raised again, and the run is cancelled once', async () => {
  const title = alertTitle({ name: 'name of sr-layout-refresh.yml', id: 31, limit: 75, action: 'failed' });
  const jobs = { 31: [running('check (public) / refresh the public layout', 85)] };
  const f = fakeIo({ runs: [mk(31, 'sr-layout-refresh.yml', 90)], jobs, refuse: true, alerted: [title] });
  const out = await go(f);
  assert.deepEqual(out.map((d) => [d.action, d.raised]), [['failed', false]], 'a refused cancel is reported and not alerted twice');
  assert.deepEqual(f.calls, []);
  const g = fakeIo({ runs: [mk(31, 'sr-layout-refresh.yml', 90)], jobs, refuse: true });
  await go(g);
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0][1], title);
  assert.match(g.calls[0][2], /Neither the force cancel nor the normal cancel was accepted \(403 not allowed\)\. Cancel it by hand: `gh api -X POST repos\/o\/r\/actions\/runs\/31\/force-cancel`/);
});

test('dry run lists the runs and changes nothing', async () => {
  const lines = [];
  const f = fakeIo({ runs: [mk(41, 'sr-layout-refresh.yml', 90), mk(42, 'sr-watch.yml', 600)], jobs: { 41: [running('check (public) / refresh the public layout', 80)], 42: [running('server-publish', 500)] } });
  const out = await go(f, { dryRun: true, log: (l) => lines.push(l) });
  assert.deepEqual(out.map((d) => [d.id, d.action]), [[42, 'would-alert'], [41, 'would-cancel']]);
  assert.deepEqual(f.calls, []);
  assert.ok(lines.some((l) => l.includes('sr-layout-refresh.yml run 41: 80 min, limit 75: force cancel')));
});

test('nothing past its limit: nothing happens', async () => {
  const f = fakeIo({ runs: [mk(51, 'sr-layout-refresh.yml', 10)] });
  assert.deepEqual(await go(f), []);
  assert.deepEqual(f.calls, []);
});

test('a run that only waits is left alone: no job in progress past the limit, however old the run is', async () => {
  const lines = [];
  const f = fakeIo({
    runs: [mk(52, 'sr-layout-refresh.yml', 200), mk(53, 'sr-layout-refresh.yml', 300), mk(54, 'sr-layout-refresh.yml', 120)],
    jobs: {
      52: [{ name: 'check (public) / x', status: 'queued', conclusion: null, started_at: minutesAgo(190) }],   // waits in the Steam group
      53: [{ name: 'idle', status: 'completed', conclusion: 'success', started_at: minutesAgo(290) }, running('check (public) / x', 20)], // waited long, running 20 min
      54: [],                                                                                                  // just started, no job yet
    },
  });
  assert.deepEqual(await go(f, { log: (l) => lines.push(l) }), []);
  assert.deepEqual(f.calls, []);
  assert.equal(lines.filter((l) => l.includes('left alone')).length, 3);
});

test('an alert that cannot be raised after a cancel is reported as a failure, not swallowed', async () => {
  const lines = [];
  const f = fakeIo({ runs: [mk(55, 'sr-layout-refresh.yml', 90)], jobs: { 55: [running('x', 85)] }, failRaise: true });
  const out = await go(f, { log: (l) => lines.push(l) });
  assert.deepEqual(out.map((d) => [d.action, d.raised, d.alertFailed]), [['cancelled', false, true]]);
  assert.deepEqual(f.calls, [['cancel', 55]]);
  assert.ok(lines.some((l) => l.startsWith('::error title=Run watchdog::') && l.includes('run 55')));
});

test('a refused cancel on a run that has completed since is not alerted; a run still going, or a failed re-read, is', async () => {
  const jobs = { 71: [running('check (public) / refresh the public layout', 85)] };
  const f = fakeIo({ runs: [mk(71, 'sr-layout-refresh.yml', 90)], jobs, refuse: true, finished: true });
  assert.deepEqual((await go(f)).map((d) => [d.action, d.raised, d.alertFailed]), [['ended', false, false]]);
  assert.deepEqual(f.calls, [['reread', 71]], 'no alert is raised');
  const still = fakeIo({ runs: [mk(71, 'sr-layout-refresh.yml', 90)], jobs, refuse: true, finished: false });
  assert.deepEqual((await go(still)).map((d) => [d.action, d.raised]), [['failed', true]]);
  const broken = fakeIo({ runs: [mk(71, 'sr-layout-refresh.yml', 90)], jobs, refuse: true, finished: new Error('HTTP 502') });
  assert.deepEqual((await go(broken)).map((d) => [d.action, d.raised]), [['failed', true]]);
  const none = fakeIo({ runs: [mk(71, 'sr-layout-refresh.yml', 90)], jobs, refuse: true });
  assert.deepEqual((await go(none)).map((d) => d.action), ['failed'], 'an io without a re-read keeps the alert');
});

test('realIo.finished reads the run status', () => {
  const io = (out) => realIo({ repo: 'o/r', owner: 'me', run: () => out });
  assert.equal(io('completed\n').finished(5), true);
  assert.equal(io('in_progress\n').finished(5), false);
});

test('the alert body of a refused cancel and of a held run say what to do', () => {
  const q = { run: mk(61, 'sr-watch.yml', 600), file: 'sr-watch.yml', age: 600, limit: 480 };
  assert.ok(alertBody({ owner: 'me', repo: 'o/r', q, action: 'held' }).includes('Check the run by hand'));
});

test('realIo.cancel: the force cancel first; the normal cancel only when it is refused; both refused throws', () => {
  const calls = [];
  const io = realIo({ repo: 'o/r', owner: 'me', run: (a) => { calls.push(a.join(' ')); return ''; } });
  io.cancel(5);
  assert.deepEqual(calls, ['api -X POST repos/o/r/actions/runs/5/force-cancel']);
  calls.length = 0;
  const refuse = (which) => realIo({ repo: 'o/r', owner: 'me', run: (a) => { calls.push(a.join(' ')); if (which.some((w) => a.at(-1).endsWith(w))) throw new Error('refused'); return ''; } });
  refuse(['/force-cancel']).cancel(6);
  assert.deepEqual(calls, ['api -X POST repos/o/r/actions/runs/6/force-cancel', 'api -X POST repos/o/r/actions/runs/6/cancel']);
  assert.throws(() => refuse(['/force-cancel', '/cancel']).cancel(7), /refused; refused/);
});

test('realIo reads only in-progress runs and the jobs of one run', () => {
  const calls = [];
  const io = realIo({ repo: 'o/r', owner: 'me', run: (a) => { calls.push(a.join(' ')); return '{"id":1,"name":"x","status":"in_progress"}\n'; } });
  assert.deepEqual(io.runs().map((r) => r.id), [1]);
  io.jobs(1);
  assert.ok(calls[0].startsWith('api repos/o/r/actions/runs?status=in_progress&per_page=100 --paginate'));
  assert.ok(calls[1].startsWith('api repos/o/r/actions/runs/1/jobs?per_page=100 --paginate'));
});

// ------------------------------------------------------------ the limits file and the workflow

const wfDir = join(here, '..', '.github', 'workflows');
// The job timeouts of a workflow, including the workflows its jobs call.
const timeoutsOf = (file, seen = new Set()) => {
  if (seen.has(file)) return [];
  seen.add(file);
  const text = readFileSync(join(wfDir, file), 'utf8');
  const called = [...text.matchAll(/^\s+uses: \.\/\.github\/workflows\/([\w.-]+\.yml)/gm)].map((m) => m[1]).filter((c) => existsSync(join(wfDir, c)));
  return [...[...text.matchAll(/^\s+timeout-minutes: (\d+)/gm)].map((m) => Number(m[1])), ...called.flatMap((c) => timeoutsOf(c, seen))];
};
// The one limit set below the job timeouts on purpose: a healthy layout refresh takes under 45 minutes, so 75 catches the
// 90-minute hang the watchdog was written for, while its check job's timeout (the called workflow's) is 120.
const BELOW_TIMEOUT = new Set(['sr-layout-refresh.yml']);

test('limits: whole minutes, one per existing workflow, never the watchdog, and each above the longest job timeout of its workflow and the workflows it calls', () => {
  const limits = loadLimits(join(here, 'run-watchdog-limits.json'));
  assert.ok(Object.keys(limits).length >= 10);
  for (const [file, minutes] of Object.entries(limits)) {
    assert.ok(Number.isInteger(minutes) && minutes > 0, file);
    assert.ok(existsSync(join(wfDir, file)), `${file} exists`);
    assert.notEqual(file, 'sr-watchdog.yml');
    if (!BELOW_TIMEOUT.has(file)) assert.ok(minutes >= Math.max(...timeoutsOf(file)) + 30, `${file}: ${minutes} min leaves 30 min over its longest job timeout`);
  }
  // The hung layout refresh ran about 90 minutes; its limit must catch that.
  assert.ok(limits['sr-layout-refresh.yml'] < 90 && limits['sr-layout-refresh.yml'] >= 60);
});

test('sr-watchdog.yml: schedule, dry-run input, narrow permissions, a group of its own, and the self run passed', () => {
  const wf = readFileSync(join(wfDir, 'sr-watchdog.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(wf, /\n {4}- cron: '27,57 \* \* \* \*'\n/);
  assert.match(wf, /\n {2}workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n(?: {8}[^\n]*\n)*? {8}type: boolean\n {8}default: true\n/);
  assert.match(wf, /\npermissions: \{\}\n/);
  assert.match(wf, /\n {4}permissions:\n {6}contents: read\n {6}actions: write[^\n]*\n {6}issues: write[^\n]*\n {4}[a-z]/);
  assert.match(wf, /\nconcurrency:\n {2}group: sr-run-watchdog\n {2}cancel-in-progress: false\n/);
  assert.ok(!/group: sr-watch\n/.test(wf) && !wf.includes('sr-client-rig'), 'not in a group a hung run could hold');
  assert.match(wf, /\n {4}timeout-minutes: \d+\n/);
  assert.ok(!/secrets\.|environment:/.test(wf.replace(/^ *#.*\n/gm, '')));
  assert.match(wf, /DRY_RUN: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.dry_run == true && '--dry-run' \|\| '' \}\}/);
  assert.ok(wf.includes('node ci/run-watchdog.mjs --repo "$GH_REPO" --owner "$OWNER" --self-run "$GITHUB_RUN_ID" $DRY_RUN'));
  // A free cron minute: no other workflow runs at 27 or 57.
  for (const f of ['sr-watch.yml', 'sr-layout-refresh.yml', 'sr-build-all.yml', 'sr-keepalive.yml', 'vmap-watchdog.yml', 'sr-mod-index-auto.yml', 'sr-client-check.yml']) {
    for (const m of readFileSync(join(wfDir, f), 'utf8').matchAll(/- cron: '([^ ']+)/g)) assert.ok(!m[1].split(',').some((x) => x === '27' || x === '57'), f);
  }
});
