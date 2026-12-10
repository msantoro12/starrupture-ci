// Tests that a supersede of the server file adds rows and nothing else.
//
//   node --test ci/server-supersede.test.mjs
//
// The server workflow's two checks, run on the same fixtures: `decide.mjs identity --repo ModLoaderServer --supersede`
// lifts only the "already released" hold, and `published-base.mjs preserve` still holds every published line unchanged.
// A candidate passes only when both pass. The workflow's text is pinned in server-check-workflow.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preserveFeed } from './published-base.mjs';
import { exportFeed, parseSignedFeedRows } from './version-map.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const LF = (s) => s.replace(/\r\n/g, '\n');
// The signed TEST-key fixture: CL-128786 and CL-130001, seq 1761900000.
const PUBLISHED = LF(readFileSync(join(here, 'fixtures', 'vmap-sign', 'test-feed-k1.txt'), 'utf8'));
const SEQ = '1761900000';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'server-supersede-'));
  const w = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const published = w('version-map-server.v1.txt', PUBLISHED);
  const history = w('history.json', JSON.stringify({ releases: [{ repo: 'ModLoaderServer', cl: '130001', at: '2026-12-01T00:00:00Z', seq: Number(SEQ) }], attempts: {} }));
  const candidate = (edit) => {
    const m = parseSignedFeedRows(PUBLISHED);
    edit(m);
    return w('candidate.txt', exportFeed(m));
  };
  // The workflow's two calls on a candidate; null reasons mean the check passed.
  const check = (feed, { supersede = SEQ } = {}) => {
    const sup = supersede === null ? [] : ['--supersede', supersede];
    const report = join(dir, 'identity.json');
    const id = spawnSync(process.execPath, [join(here, 'decide.mjs'), 'identity', '--repo', 'ModLoaderServer', '--cl', '130001', '--published', published, ...sup, '--feed', feed, '--history', history, '--report', report], { encoding: 'utf8', windowsHide: true });
    const kept = preserveFeed({ feed, published, extraArgs: ['--allow-test-key'] });
    return { identity: id.status, identityReasons: JSON.parse(readFileSync(report, 'utf8')).reasons ?? [], preserve: kept.ok, preserveReasons: kept.reasons ?? [] };
  };
  return { dir, candidate, check, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const addField = (m) => m.fields.push({ key: 'ATest::Added', cl: 130001, member: null, offset: 0x60, size: 4, mask: 0 });

test('supersede: a candidate that only adds rows passes both checks, and is held without the supersede', () => {
  const s = setup();
  try {
    const feed = s.candidate(addField);
    const r = s.check(feed);
    assert.equal(r.identity, 0, r.identityReasons.join(' | '));
    assert.equal(r.preserve, true, r.preserveReasons.join(' | '));
    const plain = s.check(feed, { supersede: null });
    assert.equal(plain.identity, 3);
    assert.match(plain.identityReasons.join(' | '), /the published version object map already holds CL-130001/);
  } finally { s.done(); }
});

test('supersede: a candidate that changes a published row is refused by the preserve check, however the supersede is named', () => {
  const s = setup();
  try {
    const feed = s.candidate((m) => { addField(m); m.fields[0].offset = 0x58; });
    const r = s.check(feed);
    assert.equal(r.identity, 0, 'the identity check does not judge published lines: the preserve check does');
    assert.equal(r.preserve, false);
    assert.match(r.preserveReasons.join(' | '), /ATest::Native/);
  } finally { s.done(); }
});

test('supersede: a candidate that drops a published row or build line is refused by the preserve check', () => {
  const s = setup();
  try {
    for (const [what, edit] of [['a function row', (m) => { m.functions = []; }], ['a field row', (m) => { m.fields = []; }], ['a build line', (m) => { m.builds = m.builds.filter((b) => b.cl !== 128786); }]]) {
      const r = s.check(s.candidate((m) => { addField(m); edit(m); }));
      assert.equal(r.preserve, false, what);
      assert.match(r.preserveReasons.join(' | '), /missing/, what);
    }
  } finally { s.done(); }
});

test('supersede: it must name the live seq, and an identical candidate changes nothing served', () => {
  const s = setup();
  try {
    const feed = s.candidate(addField);
    for (const bad of ['1761900001', '1761899999']) {
      const r = s.check(feed, { supersede: bad });
      assert.equal(r.identity, 3, bad);
      assert.match(r.identityReasons.join(' | '), /supersede names seq .*the live published version object map is seq 1761900000/, bad);
    }
    const same = s.check(s.candidate(() => {}));
    assert.equal(same.identity, 3);
    assert.match(same.identityReasons.join(' | '), /changes nothing served for CL-130001/);
  } finally { s.done(); }
});
