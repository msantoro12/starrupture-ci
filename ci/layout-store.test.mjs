import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addField, emit, exportFeed, parse, parseKeys, unionKeys } from './version-map.mjs';
import { planFieldRows } from './field-rows.mjs';
import { renderHeader } from './layout-table.mjs';
import { PUBLISHED, SCHEMA, SDK_TABLES, SDK_TABLE_CHECK, assetName, buildRecord, main, parseDifferences, readRecord, referenceFor, sameLayout } from './layout-store.mjs';

const HEADER = readFileSync(new URL('./fixtures/version-map/loader.h', import.meta.url), 'utf8');
// The fixture header: built for CL-127004, whose build row is public build 25646882.
const BUILT = { cl: 127004, buildid: '25646882', stamp: 1760600498, size: 171909120 };
const SHA = 'a'.repeat(64);

const entry = (key, offset) => ({ key, result: 'OK', offset, size: 8, boolMask: 0 });
const KEYS = [entry('ACrCrafter::CraftComponent', 1752), entry('AFoo::Bar', 16), entry('AFoo::Baz', 24), entry('UWorld::GameState', 0x120)];

const result = (over = {}) => ({
  download: { betaKey: 'public', installed: true, buildid: BUILT.buildid },
  checks: { exe: { cl: String(BUILT.cl), sha256: SHA.toUpperCase(), productVersion: '1.0.0.0-CL-127004' } },
  ...over,
});
const scanner = (over = {}) => ({ exe: { cl: BUILT.cl, imageStamp: BUILT.stamp, imageSize: BUILT.size, ...over } });
const layoutText = (keys = KEYS) => JSON.stringify({ keys });
const make = (over = {}) => buildRecord({ result: result(), scanner: scanner(), layoutText: layoutText(), run: 99, workflowSha: 'f'.repeat(40), at: '2026-11-11T00:00:00Z', ...over });

const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const releaseFor = (text, over = {}) => ({ assets: [{ name: assetName(BUILT.cl), size: Buffer.byteLength(text), uploader: BOT, ...over }] });
const FIELDS = new Set(KEYS.map((k) => k.key));

function ref(over = {}) {
  const text = over.recordText !== undefined ? over.recordText : JSON.stringify(make(), null, 2) + '\n';
  return referenceFor({
    headerText: HEADER, recordText: text, release: over.release ?? releaseFor(text ?? ''), targetCl: BUILT.cl, targetSha256: SHA, fields: FIELDS, sdkCheck: 'enforcing', ...over.args,
  });
}
const refuses = (over, re) => assert.throws(() => ref(over), re);

// ---- record ------------------------------------------------------------------

test('record: an installed public build becomes a record keyed by its CL and exe', () => {
  const r = make();
  assert.equal(r.schema, SCHEMA);
  assert.equal(r.cl, 127004);
  assert.equal(r.buildid, '25646882');
  assert.equal(r.branch, 'public');
  assert.equal(r.exeSha256, SHA);
  assert.equal(r.imageStamp, BUILT.stamp);
  assert.equal(r.imageSize, BUILT.size);
  assert.deepEqual(r.keys.map((k) => k.key), ['ACrCrafter::CraftComponent', 'AFoo::Bar', 'AFoo::Baz', 'UWorld::GameState']);
});

test('record: refuses a build that is not an installed public one', () => {
  assert.throws(() => make({ result: result({ download: { betaKey: 'beta', installed: true, buildid: '1' } }) }), /only an installed public build/);
  assert.throws(() => make({ result: result({ download: { betaKey: 'public', installed: false, buildid: '1' } }) }), /only an installed public build/);
  assert.throws(() => make({ result: result({ download: { betaKey: 'public', installed: true, buildid: '' } }) }), /no Steam build id/);
});

test('record: refuses a missing or malformed exe hash, CL or image identity', () => {
  assert.throws(() => make({ result: result({ checks: { exe: { cl: '127004', sha256: 'abc' } } }) }), /no exe sha256/);
  assert.throws(() => make({ result: result({ checks: { exe: { cl: '', sha256: SHA } } }) }), /exe.cl/);
  assert.throws(() => make({ scanner: scanner({ cl: 128000 }) }), /measured CL-128000/);
  assert.throws(() => make({ scanner: { exe: undefined } }), /no exe section/);
  assert.throws(() => make({ scanner: scanner({ imageSize: 0 }) }), /imageSize/);
  assert.throws(() => make({ layoutText: layoutText([]) }), /no keys/);
  assert.throws(() => make({ layoutText: 'nope' }), /not JSON/);
});

const stored = (record, over = {}) => { const text = JSON.stringify(record); return { text, release: releaseFor(text, over) }; };

test('record: the same exe again adds keys and keeps the stored ones; another exe is refused', () => {
  const first = make();
  const more = make({ layoutText: layoutText([...KEYS, entry('AFoo::New', 40)]), existing: stored(first) });
  assert.deepEqual(more.keys.map((k) => k.key), ['ACrCrafter::CraftComponent', 'AFoo::Bar', 'AFoo::Baz', 'AFoo::New', 'UWorld::GameState']);
  const fewer = make({ layoutText: layoutText([KEYS[0]]), existing: stored(more) });
  assert.equal(fewer.keys.length, 5, 'a later run with fewer keys loses none');
  assert.throws(() => make({ result: result({ checks: { exe: { cl: '127004', sha256: 'b'.repeat(64) } } }), existing: stored(first) }), /another exe.*exeSha256/);
  assert.throws(() => make({ result: result({ download: { betaKey: 'public', installed: true, buildid: '1' } }), existing: stored(first) }), /another exe.*buildid/);
  assert.throws(() => make({ scanner: scanner({ imageStamp: 1 }), existing: stored(first) }), /another exe.*imageStamp/);
  assert.throws(() => make({ layoutText: layoutText([entry('AFoo::Bar', 99)]), existing: stored(first) }), /another result for AFoo::Bar/);
  assert.throws(() => make({ layoutText: layoutText([{ ...entry('AFoo::Bar', 16), size: 4 }]), existing: stored(first) }), /another result for AFoo::Bar/);
});

test('record: a register-sized FTransform member now sized from reflection replaces the stored entry', () => {
  const keys = ['FTransform::Scale3D', 'FTransform::Translation'];
  const at = (size, offset = 32) => layoutText(keys.map((key) => ({ ...entry(key, offset), size })));
  const first = make({ layoutText: at(32) });
  const next = make({ layoutText: at(24), existing: stored(first) });
  assert.deepEqual(next.keys.map((k) => [k.key, k.offset, k.size]), keys.map((k) => [k, 32, 24]));
  assert.equal(sameLayout(readRecord(JSON.stringify(first)), next), false, 'the new sizes are uploaded');
  assert.throws(() => make({ layoutText: at(24, 64), existing: stored(first) }), /another result for FTransform::Scale3D/);
  assert.throws(() => make({ layoutText: at(16), existing: stored(first) }), /another result for FTransform::Scale3D/);
  assert.throws(() => make({ layoutText: at(32), existing: stored(next) }), /another result for FTransform::Scale3D/);
  const other = (size) => layoutText([{ ...entry('AFoo::Bar', 16), size }]);
  assert.throws(() => make({ layoutText: other(24), existing: stored(make({ layoutText: other(32) })) }), /another result for AFoo::Bar/);
});

test('record: a key stored unread and now measured replaces the stored entry, never the other way', () => {
  const unread = make({ layoutText: layoutText([{ key: 'AFoo::Bar', result: 'NOTYPE' }, KEYS[0]]) });
  const read = make({ layoutText: layoutText([entry('AFoo::Bar', 16)]), existing: stored(unread) });
  assert.deepEqual(read.keys.map((k) => [k.key, k.result]), [['ACrCrafter::CraftComponent', 'OK'], ['AFoo::Bar', 'OK']], 'a stored key not scanned this run is kept');
  assert.throws(() => make({ layoutText: layoutText([{ key: 'AFoo::Bar', result: 'NOMEMBER' }]), existing: stored(unread) }), /another result for AFoo::Bar/);
  assert.throws(() => make({ layoutText: layoutText([{ key: 'AFoo::Bar', result: 'NOTYPE' }]), existing: stored(read) }), /another result for AFoo::Bar/);
});

test('record: a stored asset an Actions job did not upload is not carried forward', () => {
  const first = make();
  assert.throws(() => make({ existing: stored(first, { uploader: { login: 'someone', type: 'User' } }) }), /uploaded by someone \(User\).*not trusted/);
  assert.throws(() => make({ existing: stored(first, { uploader: null }) }), /uploaded by unknown/);
  assert.throws(() => make({ existing: { text: JSON.stringify(first), release: { assets: [] } } }), /lists no layout-CL-127004.json/);
  assert.throws(() => make({ existing: stored(first, { size: 5 }) }), /not the asset the release lists/);
});

test('record: sameLayout tells a run that adds nothing from one that adds a key', () => {
  const first = make();
  assert.equal(sameLayout(readRecord(JSON.stringify(first)), make({ run: 100, at: '2026-12-01T00:00:00Z', existing: stored(first) })), true);
  assert.equal(sameLayout(readRecord(JSON.stringify(first)), make({ layoutText: layoutText([...KEYS, entry('AFoo::New', 40)]), existing: stored(first) })), false);
});

// ---- reference ---------------------------------------------------------------

test('reference: a record of the built CL, bound to the header build and uploaded by the Actions bot, is the base', () => {
  const out = ref();
  assert.equal(out.cl, 127004);
  assert.deepEqual(out.keys.map((k) => k.key), ['ACrCrafter::CraftComponent', 'AFoo::Bar', 'AFoo::Baz', 'UWorld::GameState']);
});

test('reference: accepts a record whose upload was long ago (nothing about the recorded run is looked up)', () => {
  const text = JSON.stringify({ ...make(), run: 1, workflowSha: '0'.repeat(40), at: '2020-01-01T00:00:00Z' });
  assert.equal(ref({ recordText: text, release: releaseFor(text) }).cl, 127004);
});

test('reference: refuses a release asset uploaded by anyone but the Actions bot', () => {
  const text = JSON.stringify(make());
  refuses({ recordText: text, release: releaseFor(text, { uploader: { login: 'someone', type: 'User' } }) }, /uploaded by someone \(User\).*not trusted/);
  refuses({ recordText: text, release: releaseFor(text, { uploader: { login: 'github-actions[bot]', type: 'User' } }) }, /not trusted/);
  refuses({ recordText: text, release: releaseFor(text, { uploader: { login: 'other[bot]', type: 'Bot' } }) }, /not trusted/);
  refuses({ recordText: text, release: releaseFor(text, { uploader: null }) }, /uploaded by unknown/);
});

test('reference: refuses a release that does not list the asset, or lists another size', () => {
  const text = JSON.stringify(make());
  refuses({ recordText: text, release: { assets: [] } }, /lists no layout-CL-127004.json/);
  refuses({ recordText: text, release: {} }, /lists no layout-CL-127004.json/);
  refuses({ recordText: text, release: releaseFor(text, { size: 5 }) }, /not the asset the release lists/);
});

test('reference: refuses when nothing is stored for the built CL', () => {
  refuses({ recordText: null, release: { assets: [] } }, /no stored layout for CL-127004.*has no layout-CL-127004.json/);
});

test('reference: says so when the asset is listed but could not be downloaded', () => {
  refuses({ recordText: null, release: releaseFor('x') }, /layout-CL-127004.json is listed on release vmap-layouts but could not be downloaded/);
});

test('reference: refuses a record for an older or a newer CL than the header was built for', () => {
  for (const cl of [126000, 128786]) {
    const text = JSON.stringify({ ...make(), cl });
    refuses({ recordText: text, release: releaseFor(text) }, new RegExp(`stored layout is for CL-${cl}, the header was built for CL-127004`));
  }
});

test('reference: refuses a record that is not the header build (stamp, size); another Steam build id of the same exe is accepted', () => {
  const same = JSON.stringify({ ...make(), buildid: '1' });
  assert.equal(ref({ recordText: same, release: releaseFor(same) }).cl, 127004);
  for (const [field, value, re] of [['imageStamp', 5, /another image stamp or size/], ['imageSize', 7, /another image stamp or size/]]) {
    const text = JSON.stringify({ ...make(), [field]: value });
    refuses({ recordText: text, release: releaseFor(text) }, re);
  }
});

test('reference: for the same CL the exe sha256 must be the stored one', () => {
  refuses({ args: { targetSha256: 'c'.repeat(64) } }, /stored for the exe aaaaaaaaaaaa, the build scanned now has cccccccccccc/);
  refuses({ args: { targetSha256: undefined } }, /no sha256/);
  // A later CL has another exe by definition: the sha is not compared.
  assert.equal(ref({ args: { targetCl: 128786, targetSha256: 'c'.repeat(64) } }).cl, 127004);
});

// A record of KEYS and the first `stored` of `listed` keys Q::k0, Q::k1, ...; the reader gets all `listed` as the keys now listed.
const lacking = (listed, stored) => {
  const names = Array.from({ length: listed }, (_, i) => `Q::k${i}`);
  const text = JSON.stringify(make({ layoutText: layoutText([...KEYS, ...names.slice(0, stored).map((k) => entry(k, 8))]) }), null, 2) + '\n';
  return { recordText: text, release: releaseFor(text), args: { fields: new Set(names) } };
};

test('reference: a record that lacks a few reflected keys now listed is still the base, and lists them', () => {
  const one = ref({ args: { fields: new Set([...FIELDS, 'Z::a']) } });
  assert.deepEqual(one.missing, ['Z::a']);
  assert.equal(one.keys.length, 4);
  const ten = Array.from({ length: 10 }, (_, i) => `Y::k${i}`);
  const out = ref({ args: { fields: new Set([...FIELDS, ...ten]) } });
  assert.deepEqual(out.missing, [...ten].sort());
  assert.deepEqual(ref().missing, []);
});

test('reference: more than 10 missing keys, and more than 1 in 20 of those listed, refuses and names the first ones', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => `Y::k${i}`);
  refuses({ args: { fields: new Set([...FIELDS, ...eleven]) } }, /no entry for 11 reflected keys \(Y::k0, Y::k1, Y::k10, Y::k2, Y::k3, \+6 more\) now listed, more than the 10 always allowed and more than 1 in 20 of the 15 listed/);
});

test('reference: the cap is 5% of the listed keys, never below 10', () => {
  assert.equal(ref(lacking(300, 285)).missing.length, 15, '15 of 300 is exactly 5%');
  refuses(lacking(300, 284), /no entry for 16 reflected keys .* of the 300 listed/);
  assert.equal(ref(lacking(100, 90)).missing.length, 10, '10 of 100 is over 5% and still allowed');
  refuses(lacking(100, 89), /no entry for 11 reflected keys/);
  assert.equal(ref(lacking(2000, 1900)).missing.length, 100, '100 of 2000 is exactly 5%');
  refuses(lacking(2000, 1899), /no entry for 101 reflected keys/);
});

// ---- keys of other kinds with no entry in the record --------------------------

// A class key (a struct's own size), an FTransform key (its PDB size is the register's) and a key the loader
// itself reads, each listed but absent from the record.
const KINDS = ['ACrCrafter', 'FTransform::Translation', 'UWorld::NetDriver'];
const ok = (key, offset, size) => ({ key, result: 'OK', offset, size, boolMask: 0 });
const gone = (key) => ({ key, result: 'NOMEMBER' });
const plan = (listed, nextRows) => planFieldRows(unionKeys([parseKeys(listed.map((k) => `field ${k}`).join('\n') + '\n')]), nextRows, ref({ args: { fields: new Set([...FIELDS, ...listed]) } }).keys, 130000);

test('reference: a class key, an FTransform key and a loader key with no entry are listed as missing and count against the allowance', () => {
  const out = ref({ args: { fields: new Set([...FIELDS, ...KINDS]) } });
  assert.deepEqual(out.missing, [...KINDS].sort());
  assert.equal(out.keys.length, 4, 'the reference gets no entry for them');
  // Seven others make ten, still allowed; an eleventh refuses, whatever kind it is.
  const seven = Array.from({ length: 7 }, (_, i) => `Y::k${i}`);
  assert.equal(ref({ args: { fields: new Set([...FIELDS, ...KINDS, ...seven]) } }).missing.length, 10);
  for (const kind of KINDS) {
    const eight = Array.from({ length: 8 }, (_, i) => `Y::k${i}`);
    refuses({ args: { fields: new Set([...FIELDS, ...KINDS.filter((k) => k !== kind), ...eight, kind]) } }, /no entry for 11 reflected keys/);
  }
});

test('field rows: a class key or an FTransform key with no entry that the new build resolves is a note, with no row', () => {
  const out = plan(['ACrCrafter', 'FTransform::Translation'], [ok('ACrCrafter', 0, 0x70), ok('FTransform::Translation', 0x20, 0x20)]);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.rows, []);
  assert.ok(out.notes.includes('ACrCrafter: new on this build; the reference has no entry for it'));
  assert.ok(out.notes.includes('FTransform::Translation: new on this build; the reference has no entry for it'));
});

test('field rows: a loader key with no entry that the new build resolves gets its row and a note', () => {
  const out = plan(['UWorld::NetDriver'], [ok('UWorld::NetDriver', 0x38, 8)]);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.rows.map((r) => [r.key, r.offset, r.size]), [['UWorld::NetDriver', 0x38, 8]]);
  assert.ok(out.notes.some((n) => n.startsWith('UWorld::NetDriver: new on this build; the reference has no entry for it, so the row is the new build\'s')));
});

test('field rows: any of the three with no entry that the new build does not resolve holds the run', () => {
  for (const key of KINDS) {
    const out = plan([key], [gone(key)]);
    assert.deepEqual(out.problems, [`${key}: the saved layout has no entry for it and the new build does not resolve it`]);
  }
});

// ---- cross-check against the header's field rows ------------------------------

const hrow = (key, offset, size, mask = 0) => ({ key, cl: BUILT.cl, offset, size, mask, member: null });
// The fixture header with its CL-127004 field rows replaced by `rows`.
const headerWith = (rows) => {
  const map = parse(HEADER);
  map.fields = [...map.fields.filter((r) => r.cl !== BUILT.cl), ...rows];
  return emit(map);
};
const rec = (keys) => { const text = JSON.stringify(make({ layoutText: layoutText(keys) }), null, 2) + '\n'; return { recordText: text, release: releaseFor(text) }; };
const RECS = [entry('AFoo::Bar', 16), { key: 'UCrBig', result: 'OK', size: 0x40 }, { key: 'FTransform::Translation', result: 'OK', offset: 0x20, size: 0x20, boolMask: 0 },
  { key: 'UCrFlag::bOn', result: 'OK', offset: 0x565, size: 1, boolMask: 0x10 }];
const HROWS = [hrow('AFoo::Bar', 16, 8), hrow('UCrBig', 0, 0x40), hrow('FTransform::Translation', 0x20, 0x18), hrow('UCrFlag::bOn', 0x565, 1, 0x10)];
const cross = (rows, recs = RECS, over = {}) => ref({ ...rec(recs), args: { headerText: headerWith(rows), fields: new Set(), ...over } });
const swap = (key, patch) => RECS.map((k) => (k.key === key ? { ...k, ...patch } : k));

test('cross-check: equal data passes, the register size exception is honoured, a header key the record lacks is ignored', () => {
  assert.equal(cross(HROWS).cl, 127004);
  assert.equal(cross([...HROWS, hrow('AFoo::NotInRecord', 8, 8)]).cl, 127004);
});

test('cross-check: a wrong offset, size or mask refuses and names the key with both values', () => {
  assert.throws(() => cross(HROWS, swap('AFoo::Bar', { offset: 24 })), /disagrees.*1 of 4 keys.*AFoo::Bar: header 0x10\/0x8\/0x0, record 0x18\/0x8\/0x0/);
  assert.throws(() => cross(HROWS, swap('AFoo::Bar', { size: 4 })), /AFoo::Bar: header 0x10\/0x8\/0x0, record 0x10\/0x4\/0x0/);
  assert.throws(() => cross(HROWS, swap('UCrFlag::bOn', { boolMask: 0x20 })), /UCrFlag::bOn: header 0x565\/0x1\/0x10, record 0x565\/0x1\/0x20/);
  assert.throws(() => cross(HROWS, swap('UCrBig', { size: 0x48 })), /UCrBig: header 0x0\/0x40\/0x0, record 0x0\/0x48\/0x0/);
  assert.throws(() => cross(HROWS, swap('UCrBig', { result: 'NOTYPE' })), /UCrBig: header 0x0\/0x40\/0x0, record NOTYPE/);
});

test('cross-check: many mismatches are counted and only the first few named', () => {
  const rows = Array.from({ length: 5 }, (_, i) => hrow(`X::k${i}`, 8, 8));
  const recs = rows.map((r) => entry(r.key, 16));
  assert.throws(() => cross(rows, recs), /5 of 5 keys.*X::k0.*X::k1.*X::k2.*\+2 more/);
});

test('cross-check: refuses when fewer than half of the header rows could be compared', () => {
  const more = (n) => Array.from({ length: n }, (_, i) => hrow(`M::k${i}`, 8, 8));
  assert.throws(() => cross([...HROWS, ...more(5)]), /entry for only 4 of the header's 9 field rows.*too few/);
  assert.equal(cross([...HROWS, ...more(4)]).cl, 127004, 'exactly half is enough');
});

test('cross-check: a header row for a renamed member is not compared and does not count', () => {
  const renamed = { ...hrow('AFoo::Old', 8, 8), member: 'Renamed' };
  assert.equal(cross([...HROWS, renamed], [...RECS, { key: 'AFoo::Old', result: 'NOMEMBER', size: 0 }]).cl, 127004);
});

// ---- cross-check against the published version map ------------------------------

// A published file as the publish job writes it: the export, a seq line after the format line and a sig line last.
const published = (rows) => {
  const map = parse(HEADER);
  map.builtCL = null;
  map.functions = [];
  map.fields = rows;
  const lines = exportFeed(map).split('\n');
  const text = [lines[0], 'seq\t1', ...lines.slice(1, -1), `sig\tk2\t${'A'.repeat(86)}==`, ''].join('\n');
  return { text, release: { assets: [{ name: PUBLISHED.asset, size: Buffer.byteLength(text), uploader: BOT }] } };
};
const listed = (text, over = {}) => ({ text, release: { assets: [{ name: PUBLISHED.asset, size: Buffer.byteLength(text), uploader: BOT, ...over }] } });
const wide = (pub, recs = RECS2) => ref({ ...rec(recs), args: { headerText: headerWith(HROWS), fields: new Set(), published: pub } });
const PROWS = [...HROWS, hrow('AFoo::Baz', 24, 8)];
const RECS2 = [...RECS, entry('AFoo::Baz', 24)];
const patched = (key, patch) => RECS2.map((k) => (k.key === key ? { ...k, ...patch } : k));

test('published cross-check: equal data passes with nothing skipped, and a row the record lacks is ignored', () => {
  assert.equal(wide(published(PROWS)).skipped, null);
  assert.equal(wide(published([...PROWS, hrow('AFoo::NotInRecord', 8, 8)])).skipped, null);
});

test('published cross-check: a wrong offset, size or mask in the record refuses and names the key', () => {
  const pub = published(PROWS);
  assert.throws(() => wide(pub, patched('AFoo::Baz', { offset: 32 })), /disagrees with the version map's field rows.*1 of 5 keys.*AFoo::Baz: version map 0x18\/0x8\/0x0, record 0x20\/0x8\/0x0/);
  assert.throws(() => wide(pub, patched('AFoo::Baz', { size: 4 })), /AFoo::Baz: version map 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0/);
  const flagged = (mask) => [...RECS2, { key: 'UCrFlag2::bOn', result: 'OK', offset: 0x10, size: 1, boolMask: mask }];
  assert.throws(() => wide(published([...PROWS, hrow('UCrFlag2::bOn', 0x10, 1, 0x4)]), flagged(0x8)), /UCrFlag2::bOn: version map 0x10\/0x1\/0x4, record 0x10\/0x1\/0x8/);
});

test('published cross-check: a renamed member is not compared and does not count', () => {
  const renamed = { ...hrow('AFoo::Old', 8, 8), member: 'Renamed' };
  assert.equal(wide(published([...PROWS, renamed]), [...RECS2, { key: 'AFoo::Old', result: 'NOMEMBER', size: 0 }]).skipped, null);
});

test('published cross-check: fewer than half of its rows in the record refuses', () => {
  const more = Array.from({ length: 6 }, (_, i) => hrow(`M::k${i}`, 8, 8));
  assert.throws(() => wide(published([...PROWS, ...more])), /entry for only 5 of the version map's 11 field rows.*too few/);
});

test('published cross-check: a file that is absent, unreadable, without rows for the built CL or not the bot\'s is skipped with a reason, and the header still checks', () => {
  const good = published(PROWS);
  const skip = (pub, re) => { const r = wide(pub); assert.match(r.skipped, re); assert.equal(r.cl, 127004); };
  skip(null, /no published version map was given/);
  skip({ text: null, release: good.release }, /no version-map-client.v1.txt was downloaded from release vmap-feed/);
  skip({ ...good, release: null }, /release vmap-feed lists no version-map-client.v1.txt/);
  skip(listed(good.text, { uploader: { login: 'someone', type: 'User' } }), /uploaded by someone \(User\).*not trusted/);
  skip(listed(good.text, { size: 3 }), /not the asset the release lists/);
  skip(listed('not a version map\n'), /no seq or sig line/);
  skip(listed(good.text.replace('field\tAFoo::Bar\t127004', 'field\tAFoo::Bar\tx127004')), /^version-map-client.v1.txt: /);
  skip(published(PROWS.map((r) => ({ ...r, cl: 128786 }))), /has no field rows for CL-127004/);
  // The header's check does not depend on the published file: a bad record still refuses when the file is unusable.
  assert.throws(() => ref({ ...rec(swap('AFoo::Bar', { offset: 24 })), args: { headerText: headerWith(HROWS), fields: new Set(), published: { text: null, release: null } } }), /disagrees with the header's field rows/);
});

// ---- cross-check against the SDK tables -------------------------------------------

// A table as `layout-table.mjs gen` writes it for a run on another build: kBuiltCL is that build's, not the SDK's.
const trow = (member, offset, size, mask = 0) => ({ member, offset, size, mask });
const tclass = (name, rows = [], sizeOf = 0, kind = 1, path = '') => ({ name, sizeOf, alignOf: sizeOf ? 8 : 0, kind, path, rows });
const tableText = (classes, over = {}) => renderHeader({ cl: 129402, detail: 1, granularity: 2, classes, ...over });
const SDK_HEADER = (cl = 127004) => `#pragma once\n\n// StarRupture\n// 5.6.1-${cl}+++Earth20+Neon\n\n#include "SDK/Basic.hpp"\n`;
const TCLASSES = [
  tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 24, 8)]), tclass('UCrBig', [], 0x40, 2),
  tclass('UCrFlag', [trow('bOn', 0x565, 1, 0x10)]),
];
// The loader's key list (loader-keys.txt) names a key none of the tables does, as the real one names far more than any table.
const LOADER_KEYS = 'ULoader::Elsewhere\n';
const sdkOf = (classes = TCLASSES, over = {}) => ({ header: SDK_HEADER(), tables: [{ name: 'table-A.h', text: tableText(classes) }], loaderKeys: LOADER_KEYS, ...over });
const viaSdk = (sdk, recs = RECS2) => ref({ ...rec(recs), args: { headerText: headerWith([]), fields: new Set(), sdkTables: sdk } });
const skipsSdk = (sdk, re, recs) => { const r = viaSdk(sdk, recs); assert.match(r.sdkSkipped, re); assert.equal(r.sdkCompared, 0); assert.equal(r.cl, 127004); };

test('SDK cross-check: equal data passes and counts what it compared; a record key the table lacks (native, loader) is ignored', () => {
  const r = viaSdk(sdkOf());
  assert.equal(r.sdkSkipped, null);
  assert.equal(r.sdkCompared, 4, 'AFoo::Bar, AFoo::Baz, UCrBig and UCrFlag::bOn; FTransform::Translation is in the record only');
  assert.equal(viaSdk(sdkOf([...TCLASSES, tclass('AGone', [trow('NotInRecord', 8, 8)])])).sdkCompared, 4, 'a table key the record lacks is not compared');
});

test('SDK cross-check: a wrong offset, size, mask or class size in the record refuses and names the key with both values', () => {
  const sdk = sdkOf();
  assert.throws(() => viaSdk(sdk, patched('AFoo::Baz', { offset: 32 })), /disagrees with the SDK table's field rows.*1 of 4 keys.*AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x20\/0x8\/0x0/);
  assert.throws(() => viaSdk(sdk, patched('AFoo::Baz', { size: 4 })), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0/);
  assert.throws(() => viaSdk(sdk, patched('UCrFlag::bOn', { boolMask: 0x20 })), /UCrFlag::bOn: SDK table 0x565\/0x1\/0x10, record 0x565\/0x1\/0x20/);
  assert.throws(() => viaSdk(sdk, patched('UCrBig', { size: 0x48 })), /UCrBig: SDK table 0x0\/0x40\/0x0, record 0x0\/0x48\/0x0/);
  assert.throws(() => viaSdk(sdk, patched('AFoo::Baz', { result: 'NOMEMBER' })), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record NOMEMBER/);
});

test('SDK cross-check: a class size of 0 and a member size of 0 mean unknown; a nested class name is a class', () => {
  const classes = [...TCLASSES, tclass('ASized', [trow('Unsized', 40, 0)]), tclass('FOuter::FInner', [], 0x10, 2)];
  const recs = [...RECS2, entry('ASized::Unsized', 40), { key: 'FOuter::FInner', result: 'OK', size: 0x10 }];
  assert.equal(viaSdk(sdkOf(classes), recs).sdkCompared, 6);
  assert.throws(() => viaSdk(sdkOf(classes), recs.map((k) => (k.key === 'ASized::Unsized' ? { ...k, offset: 48 } : k))), /ASized::Unsized: SDK table 0x28\/null\/0x0, record 0x30\/0x8\/0x0/);
  assert.throws(() => viaSdk(sdkOf(classes), recs.map((k) => (k.key === 'FOuter::FInner' ? { ...k, size: 0x18 } : k))), /FOuter::FInner: SDK table 0x0\/0x10\/0x0, record 0x0\/0x18\/0x0/);
});

test('SDK cross-check: fewer than half of the table rows in the record refuses', () => {
  const more = (n) => tclass('AMore', Array.from({ length: n }, (_, i) => trow(`k${i}`, 8 * i, 8)));
  assert.throws(() => viaSdk(sdkOf([...TCLASSES, more(5)])), /entry for only 4 of the SDK table's 9 field rows.*too few/);
  assert.equal(viaSdk(sdkOf([...TCLASSES, more(4)])).sdkCompared, 4, 'exactly half is enough');
});

test('SDK cross-check: without tables, with tables of another build or with unusable ones, it is skipped with a reason and never refuses', () => {
  const wrong = patched('AFoo::Baz', { offset: 32 });
  skipsSdk(null, /no SDK tables were given/, wrong);
  skipsSdk({ header: SDK_HEADER(), tables: [] }, /no table-\*\.h file was given/, wrong);
  skipsSdk(sdkOf(TCLASSES, { header: SDK_HEADER(129402) }), /describe CL-129402, the stored layout is CL-127004/, wrong);
  skipsSdk(sdkOf(TCLASSES, { header: null }), /sdk-header.txt is missing or names no SDK build/, wrong);
  skipsSdk(sdkOf(TCLASSES, { header: '// 5.6.1\n' }), /names no SDK build/, wrong);
  skipsSdk({ header: SDK_HEADER(), tables: [{ name: 'table-B.h', text: 'not a table' }] }, /table-B.h: kFormatVersion not found/, wrong);
  skipsSdk({ header: SDK_HEADER(), tables: [{ name: 'table-C.h', text: tableText(TCLASSES, { detail: 0 }) }] }, /table-C.h carries no sizes or masks/, wrong);
  // Skipping is for missing evidence only: the same wrong record is refused when the tables are there.
  assert.throws(() => viaSdk(sdkOf(), wrong), /disagrees with the SDK table's/);
});

test('SDK cross-check: tables of several plugins are merged; a blueprint class is left out; the header rows still check first', () => {
  const second = { name: 'table-B.h', text: tableText([tclass('AFoo', [trow('Bar', 16, 8)]), tclass('UBp_C', [trow('X', 1, 1)], 0, 4)]) };
  const sdk = sdkOf();
  assert.equal(viaSdk({ ...sdk, tables: [...sdk.tables, second] }).sdkCompared, 4, 'AFoo::Bar in both tables counts once, UBp_C is not a key');
  const conflicting = { name: 'table-B.h', text: tableText([tclass('AFoo', [trow('Bar', 20, 8)])]) };
  assert.throws(() => viaSdk({ ...sdk, tables: [...sdk.tables, conflicting] }), /AFoo::Bar: SDK table 0x14\/0x8\/0x0, record 0x10\/0x8\/0x0/);
  assert.throws(() => ref({ ...rec(swap('AFoo::Bar', { offset: 24 })), args: { headerText: headerWith(HROWS), fields: new Set(), sdkTables: sdk } }), /disagrees with the header's field rows/);
});

test('SDK cross-check: the parameters of a Blueprint function are not compared; a native function\'s still refuse', () => {
  const params = (path) => tclass('Fn_Params', [trow('bSet', 0, 1, 0xff)], 1, 3, path);
  const gone = [...RECS2, { key: 'Fn_Params', result: 'NOTYPE' }, { key: 'Fn_Params::bSet', result: 'NOTYPE' }];
  assert.equal(viaSdk(sdkOf([...TCLASSES, params('WBP_Foo.WBP_Foo_C.SetPadding')]), gone).sdkCompared, viaSdk(sdkOf()).sdkCompared);
  const native = sdkOf([...TCLASSES, params('Engine.Actor.SetPadding')]);
  assert.throws(() => viaSdk(native, gone), /Fn_Params: SDK table 0x0\/0x1\/0x0, record NOTYPE/);
  const wrong = [...RECS2, { key: 'Fn_Params', result: 'OK', size: 1 }, { key: 'Fn_Params::bSet', result: 'OK', offset: 4, size: 1, boolMask: 0xff }];
  assert.throws(() => viaSdk(native, wrong), /Fn_Params::bSet: SDK table 0x0\/0x1\/0xff, record 0x4\/0x1\/0xff/);
});

test('reference: refuses malformed records', () => {
  for (const bad of ['not json', '{}', JSON.stringify({ ...make(), schema: 2 }), JSON.stringify({ ...make(), exeSha256: 'zz' }),
    JSON.stringify({ ...make(), keys: 'x' }), JSON.stringify({ ...make(), keys: [{ key: 'A::b', result: 'OK' }] }), JSON.stringify({ ...make(), buildid: 'abc' })]) {
    assert.throws(() => ref({ recordText: bad, release: releaseFor(bad) }), /layout-CL-127004.json/, bad);
  }
  assert.throws(() => readRecord('{}'), /not a layout record/);
});

// ---- command line ------------------------------------------------------------

function inDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'layout-store-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return (name) => join(dir, name);
}

function run(argv, sdkCheck = 'enforcing') {
  return runWith(argv, sdkCheck);
}

// `sdkCheck` undefined is main's own default: SDK_TABLE_CHECK.
function runWith(argv, sdkCheck) {
  let out = '';
  let err = '';
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = (s) => { out += s; return true; };
  process.stderr.write = (s) => { err += s; return true; };
  let code;
  try { code = main(argv, sdkCheck); } finally { process.stdout.write = o; process.stderr.write = e; }
  return { code, out, err };
}

test('command line: record writes the asset, reference writes the base report and refuses with exit 3', () => {
  const p = inDir({
    'result.json': JSON.stringify(result()), 'scanner.json': JSON.stringify(scanner()), 'layout.json': layoutText(),
    'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n', 'header.h': HEADER,
  });
  const rec = run(['record', '--out', p('rec.json'), '--result', p('result.json'), '--scanner', p('scanner.json'), '--layout', p('layout.json'), '--run', '7', '--sha', 'f'.repeat(40)]);
  assert.equal(rec.code, 0, rec.err);
  const text = readFileSync(p('rec.json'), 'utf8');
  writeFileSync(p('release.json'), JSON.stringify(releaseFor(text)));
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json')];
  const ok = run(args);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(readFileSync(p('base.json'), 'utf8')).keys.length, 4);
  const gone = run(args.map((a) => (a === p('rec.json') ? p('missing.json') : a)));
  assert.equal(gone.code, 3);
  assert.match(gone.err, /listed on release vmap-layouts but could not be downloaded/);
  writeFileSync(p('empty.json'), JSON.stringify({ assets: [] }));
  const none = run(args.map((a) => (a === p('release.json') ? p('empty.json') : a === p('rec.json') ? p('missing.json') : a)));
  assert.equal(none.code, 3);
  assert.match(none.err, /no stored layout for CL-127004/);
  assert.equal(run(['bogus']).code, 2);
});

test('command line: reference without the layout step\'s layout-keys.txt says why in one line, not an ENOENT stack', () => {
  const text = JSON.stringify(make(), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '' });
  const r = run(['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json')]);
  assert.equal(r.code, 3);
  assert.match(r.err, /^layout step produced no layout-keys\.txt .*; see the 'Read the used layouts from the PDBs' step\n$/);
});

test('command line: --published names a directory; its file is cross-checked, and a missing one is skipped with one line', () => {
  const pub = published([hrow('ACrCrafter::CraftComponent', 1752, 8), hrow('AFoo::Bar', 16, 8)]);
  const text = JSON.stringify(make(), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n' });
  const sub = mkdtempSync(join(tmpdir(), 'layout-store-pub-'));
  writeFileSync(join(sub, PUBLISHED.asset), pub.text);
  writeFileSync(join(sub, 'release.json'), JSON.stringify(pub.release));
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json')];
  const ok = run([...args, '--published', sub]);
  assert.equal(ok.code, 0, ok.err);
  assert.doesNotMatch(ok.out, /skipped/);
  const none = run([...args, '--published', join(sub, 'nowhere')]);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /wider cross-check against the published version map was skipped: no version-map-client.v1.txt was downloaded/);
  assert.match(run(args).out, /skipped: no published version map was given/);
  writeFileSync(join(sub, 'release.json'), 'not json');
  const bad = run([...args, '--published', sub]);
  assert.equal(bad.code, 0, bad.err);
  assert.match(bad.out, /skipped: release vmap-feed lists no version-map-client.v1.txt/, 'an unreadable release listing is a skip, not a refusal');
  writeFileSync(join(sub, 'release.json'), JSON.stringify(pub.release));
  writeFileSync(join(sub, PUBLISHED.asset), pub.text.replace('AFoo::Bar\t127004\t0x10', 'AFoo::Bar\t127004\t0x18'));
  assert.equal(run([...args, '--published', sub]).code, 3, 'a changed offset in the file refuses');
});

test('command line: --sdk-tables names a directory; its tables are cross-checked, and anything missing there is skipped with one line', () => {
  const text = JSON.stringify(make(), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n' });
  const sub = mkdtempSync(join(tmpdir(), 'layout-store-sdk-'));
  const put = (name, body) => writeFileSync(join(sub, name), body);
  put(SDK_TABLES.header, SDK_HEADER());
  put('table-A.h', tableText([tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 24, 8)]), tclass('UWorld', [trow('GameState', 0x120, 8)])]));
  put('notes.txt', 'ignored');
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json')];
  const ok = run([...args, '--sdk-tables', sub]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /the SDK tables agree with the stored layout on 3 keys/);
  assert.doesNotMatch(run(args).out, /SDK/, 'without the option nothing about it is printed');
  const none = run([...args, '--sdk-tables', join(sub, 'nowhere')]);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /cross-check against the SDK tables was skipped: no table-\*\.h file was given/);
  put(SDK_TABLES.header, SDK_HEADER(129402));
  assert.match(run([...args, '--sdk-tables', sub]).out, /skipped: the SDK tables describe CL-129402/);
  put(SDK_TABLES.header, SDK_HEADER());
  put('table-A.h', tableText([tclass('AFoo', [trow('Bar', 20, 8), trow('Baz', 24, 8)])]));
  const bad = run([...args, '--sdk-tables', sub]);
  assert.equal(bad.code, 3, 'a changed offset in a table refuses');
  assert.match(bad.err, /AFoo::Bar: SDK table 0x14\/0x8\/0x0, record 0x10\/0x8\/0x0/);
});

// ---- known differences of the SDK check --------------------------------------------

const ROW = (build, key, field, have, want, reason = 'the scan reports the enclosing struct size') => [build, key, field, have, want, reason].join('\t');
const KNOWN = parseDifferences(ROW(127004, 'AFoo::Baz', 'size', '0x4', '0x8'));
const viaKnown = (recs, list = KNOWN) => ref({ ...rec(recs), args: { headerText: headerWith([]), fields: new Set(), sdkTables: sdkOf(), sdkDifferences: list } });

test('known differences: the exact difference is excused, counted as compared and named in a note', () => {
  const r = viaKnown(patched('AFoo::Baz', { size: 4 }));
  assert.equal(r.sdkCompared, 4);
  assert.deepEqual(r.sdkNotes, ['AFoo::Baz: the size is 0x4 in the stored layout and 0x8 in the SDK table, a known difference (the scan reports the enclosing struct size)']);
  assert.deepEqual(viaKnown(RECS2).sdkNotes, [], 'no difference, no note');
});

test('known differences: another value, field, key or build is not excused', () => {
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 6 })), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x6\/0x0/, 'the same key and field with another record value');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 4, offset: 32 })), /1 of 4 keys.*AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x20\/0x4\/0x0/, 'the excused field plus another one differing on the key');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 4, boolMask: 1 })), /AFoo::Baz/);
  assert.throws(() => viaKnown(patched('AFoo::Bar', { size: 4 })), /AFoo::Bar: SDK table 0x10\/0x8\/0x0, record 0x10\/0x4\/0x0/, 'another key');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { offset: 32 })), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x20\/0x8\/0x0/, 'another field of the key');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 4 }), parseDifferences(ROW(128786, 'AFoo::Baz', 'size', '0x4', '0x8'))), /AFoo::Baz/, 'another build');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 4 }), parseDifferences(ROW(127004, 'AFoo::Baz', 'size', '0x8', '0x4'))), /AFoo::Baz/, 'the values the other way round');
  assert.throws(() => viaKnown(patched('AFoo::Baz', { result: 'NOMEMBER' })), /record NOMEMBER/, 'a key the scan could not find');
});

test('known differences: without a list nothing is excused', () => {
  assert.throws(() => viaSdk(sdkOf(), patched('AFoo::Baz', { size: 4 })), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0/);
  assert.deepEqual(viaSdk(sdkOf()).sdkNotes, []);
});

test('known differences: the list needs six fields and a reason; decimal and hex values both read, comments and blank lines are skipped', () => {
  assert.equal(parseDifferences('# comment\n\n' + ROW(127004, 'A::b', 'offset', '16', '0x18') + '\r\n').size, 1);
  assert.equal(parseDifferences('').size, 0);
  assert.equal(parseDifferences(ROW(127004, 'A::b', 'offset', '16', '0x18')).reasonFor(127004, 'A::b', 'offset', 16, 24), 'the scan reports the enclosing struct size');
  assert.throws(() => parseDifferences(ROW(127004, 'A::b', 'size', '0x50', '0x18', '')), /list:1: the entry for A::b on CL-127004 has no reason/);
  assert.throws(() => parseDifferences(ROW(127004, 'A::b', 'size', '0x50', '0x18', '  ')), /has no reason/);
  assert.throws(() => parseDifferences('127004\tA::b\tsize\t0x50\t0x18'), /has no reason/, 'a line that ends before the reason');
  assert.throws(() => parseDifferences('127004\tA::b\tsize\t0x50'), /expected "<build CL>/);
  assert.throws(() => parseDifferences(ROW('x', 'A::b', 'size', '0x50', '0x18')), /expected/);
  assert.throws(() => parseDifferences(ROW(127004, 'A::b', 'width', '0x50', '0x18')), /expected/);
  assert.throws(() => parseDifferences(ROW(127004, 'A::b', 'size', 'big', '0x18')), /expected/);
  assert.throws(() => parseDifferences('# ok\n' + ROW(127004, 'A::b', 'size', '0x50', '0x18', '')), /list:2:/, 'the line number is named');
});

test('known differences: the list in the repository starts with the one entry for FEnhancedActionKeyMapping::Key, for any build', () => {
  const real = parseDifferences(readFileSync(new URL('./sdk-table-differences.txt', import.meta.url), 'utf8'), 'ci/sdk-table-differences.txt');
  assert.equal(real.size, 1);
  for (const build of [127004, 128786]) {
    assert.match(real.reasonFor(build, 'FEnhancedActionKeyMapping::Key', 'size', 0x50, 0x18), /^The layout scan reports the enclosing struct's size for this member; the SDK value is right; no row is published for this member; the entry comes out when the scan is fixed\.$/);
  }
  assert.equal(real.reasonFor(127004, 'FEnhancedActionKeyMapping::Key', 'offset', 0x50, 0x18), null);
  assert.equal(real.reasonFor(127004, 'FEnhancedActionKeyMapping::Key', 'size', 0x50, 0x20), null);
  assert.equal(real.reasonFor(127004, 'FEnhancedActionKeyMapping::Other', 'size', 0x50, 0x18), null);
});

// A broken list must not reach main: the committed file is parsed with the real parser, and every entry has a reason.
test('known differences: the committed list parses and every entry has a reason', () => {
  const text = readFileSync(new URL('./sdk-table-differences.txt', import.meta.url), 'utf8');
  const parsed = parseDifferences(text, 'ci/sdk-table-differences.txt');
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() && !l.trimStart().startsWith('#'));
  assert.ok(lines.length >= 1);
  assert.equal(parsed.size, lines.length, 'every entry line is an entry of its own');
  for (const l of lines) {
    const fields = l.split('\t');
    assert.equal(fields.length, 6, `entry has six tab-separated fields: ${l}`);
    assert.notEqual(fields[5].trim(), '', `entry has a reason: ${l}`);
  }
});

test('known differences: a build of * excuses the same difference on any build, and nothing else', () => {
  const any = parseDifferences(ROW('*', 'AFoo::Baz', 'size', '0x4', '0x8'));
  assert.equal(any.size, 1);
  for (const build of [127004, 128786, 1]) assert.equal(any.reasonFor(build, 'AFoo::Baz', 'size', 4, 8), 'the scan reports the enclosing struct size', `build ${build}`);
  for (const build of [127004, 128786]) {
    assert.equal(any.reasonFor(build, 'AFoo::Baz', 'size', 6, 8), null, 'another record value');
    assert.equal(any.reasonFor(build, 'AFoo::Baz', 'size', 4, 16), null, 'another SDK value');
    assert.equal(any.reasonFor(build, 'AFoo::Baz', 'offset', 4, 8), null, 'another field');
    assert.equal(any.reasonFor(build, 'AFoo::Bar', 'size', 4, 8), null, 'another key');
  }
  assert.throws(() => parseDifferences(ROW('*', 'A::b', 'size', '0x50', '0x18', '')), /list:1: the entry for A::b on any build has no reason/);
  assert.throws(() => parseDifferences(ROW('**', 'A::b', 'size', '0x50', '0x18')), /expected/);
  // Through the check: the entry for * excuses the difference of the built CL, and the same entry still refuses another value.
  const r = viaKnown(patched('AFoo::Baz', { size: 4 }), any);
  assert.equal(r.sdkNotes.length, 1);
  assert.throws(() => viaKnown(patched('AFoo::Baz', { size: 6 }), any), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x6\/0x0/);
  assert.throws(() => viaKnown(patched('AFoo::Baz', { offset: 32 }), any), /AFoo::Baz/);
  assert.throws(() => viaKnown(patched('AFoo::Bar', { size: 4 }), any), /AFoo::Bar/);
});

// ---- report-only and enforcing -----------------------------------------------------

const WOULD = /^layout-store: report only: this would hold once the check is enforcing: /m;
const viaMode = (sdkCheck, recs, over = {}) => ref({ ...rec(recs), args: { headerText: headerWith([]), fields: new Set(), sdkTables: sdkOf(), sdkCheck, ...over } });

test('SDK_TABLE_CHECK is one of the two modes', () => {
  assert.ok(['report-only', 'enforcing'].includes(SDK_TABLE_CHECK));
});

test('report-only: a difference and too few keys compared never refuse and are returned as what would hold', () => {
  const wrong = patched('AFoo::Baz', { offset: 32 });
  const r = viaMode('report-only', wrong);
  assert.equal(r.cl, 127004, 'the record is still the reference');
  assert.equal(r.sdkWould.length, 1);
  assert.match(r.sdkWould[0], /^the stored layout of CL-127004 disagrees with the SDK table's field rows for CL-127004 on 1 of 4 keys.*AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x20\/0x8\/0x0/);
  assert.throws(() => viaMode('enforcing', wrong), /disagrees with the SDK table's field rows/, 'the same call enforcing refuses');
  // Every kind of difference.
  for (const recs of [patched('AFoo::Baz', { size: 4 }), patched('UCrFlag::bOn', { boolMask: 0x20 }), patched('UCrBig', { size: 0x48 }), patched('AFoo::Baz', { result: 'NOMEMBER' })]) {
    assert.equal(viaMode('report-only', recs).sdkWould.length, 1);
    assert.throws(() => viaMode('enforcing', recs), /disagrees with the SDK table's/);
  }
  // Too few keys compared.
  const more = tclass('AMore', Array.from({ length: 5 }, (_, i) => trow(`k${i}`, 8 * i, 8)));
  const few = viaMode('report-only', RECS2, { sdkTables: sdkOf([...TCLASSES, more]) });
  assert.match(few.sdkWould[0], /entry for only 4 of the SDK table's 9 field rows.*too few/);
  assert.throws(() => viaMode('enforcing', RECS2, { sdkTables: sdkOf([...TCLASSES, more]) }), /too few/);
});

test('report-only: an error of the check itself is reported, not thrown', () => {
  const broken = { header: SDK_HEADER(), get tables() { throw new Error('boom'); } };
  const r = viaMode('report-only', RECS2, { sdkTables: broken });
  assert.deepEqual(r.sdkWould, ['boom']);
  assert.equal(r.cl, 127004);
  assert.throws(() => viaMode('enforcing', RECS2, { sdkTables: broken }), /boom/);
});

test('report-only: what the other checks hold on still holds, and agreement or a skip reports nothing', () => {
  assert.throws(() => viaMode('report-only', swap('AFoo::Bar', { offset: 24 }), { headerText: headerWith(HROWS) }), /disagrees with the header's field rows/);
  assert.deepEqual(viaMode('report-only', RECS2).sdkWould, []);
  assert.deepEqual(viaMode('report-only', patched('AFoo::Baz', { offset: 32 }), { sdkTables: null }).sdkWould, []);
  const excused = viaMode('report-only', patched('AFoo::Baz', { size: 4 }), { sdkDifferences: KNOWN });
  assert.deepEqual(excused.sdkWould, [], 'a known difference is a note, as before');
  assert.equal(excused.sdkNotes.length, 1);
});

test('command line: --sdk-differences excuses the named difference with a note; a list without a reason is an error; a missing file is an error', () => {
  const keys = KEYS.map((k) => (k.key === 'AFoo::Baz' ? { ...k, size: 4 } : k));
  const text = JSON.stringify(make({ layoutText: layoutText(keys) }), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n', 'known.txt': ROW(127004, 'AFoo::Baz', 'size', '0x4', '0x8') + '\n', 'noreason.txt': ROW(127004, 'AFoo::Baz', 'size', '0x4', '0x8', '') + '\n' });
  const sub = mkdtempSync(join(tmpdir(), 'layout-store-known-'));
  writeFileSync(join(sub, SDK_TABLES.header), SDK_HEADER());
  writeFileSync(join(sub, 'table-A.h'), tableText([tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 24, 8)]), tclass('UWorld', [trow('GameState', 0x120, 8)])]));
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json'), '--sdk-tables', sub];
  const refused = run(args);
  assert.equal(refused.code, 3, 'no list: refused');
  assert.match(refused.err, /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0/);
  const ok = run([...args, '--sdk-differences', p('known.txt')]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /the SDK tables agree with the stored layout on 3 keys, 1 known difference excused\n/);
  assert.match(ok.out, /layout-store: AFoo::Baz: the size is 0x4 in the stored layout and 0x8 in the SDK table, a known difference \(the scan reports the enclosing struct size\)\n/);
  const bad = run([...args, '--sdk-differences', p('noreason.txt')]);
  assert.equal(bad.code, 3);
  assert.match(bad.err, /noreason\.txt:1: the entry for AFoo::Baz on CL-127004 has no reason/);
  const gone = run([...args, '--sdk-differences', p('nowhere.txt')]);
  assert.equal(gone.code, 3);
  assert.match(gone.err, /nowhere\.txt cannot be read: ENOENT/);
});

test('command line, report-only: a difference or a broken list exits 0, writes the base report and says what would hold; enforcing refuses', () => {
  const keys = KEYS.map((k) => (k.key === 'AFoo::Baz' ? { ...k, size: 4 } : k));
  const text = JSON.stringify(make({ layoutText: layoutText(keys) }), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n', 'known.txt': ROW('*', 'AFoo::Baz', 'size', '0x4', '0x8') + '\n', 'noreason.txt': ROW('*', 'AFoo::Baz', 'size', '0x4', '0x8', '') + '\n' });
  const sub = mkdtempSync(join(tmpdir(), 'layout-store-would-'));
  writeFileSync(join(sub, SDK_TABLES.header), SDK_HEADER());
  writeFileSync(join(sub, 'table-A.h'), tableText([tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 24, 8)]), tclass('UWorld', [trow('GameState', 0x120, 8)])]));
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json'), '--sdk-tables', sub];
  // A difference: enforcing refuses, report-only goes on and says what it would have done.
  const hold = run(args, 'enforcing');
  assert.equal(hold.code, 3);
  assert.match(hold.err, /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0/);
  const said = run(args, 'report-only');
  assert.equal(said.code, 0, said.err);
  assert.equal(said.err, '');
  assert.match(said.out, /^layout-store: report only: this would hold once the check is enforcing: the stored layout of CL-127004 disagrees with the SDK table's field rows for CL-127004 on 1 of 3 keys.*AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x18\/0x4\/0x0\)$/m);
  assert.doesNotMatch(said.out, /SDK tables agree/);
  assert.match(said.out, /reference layout = stored CL-127004/);
  assert.equal(JSON.parse(readFileSync(p('base.json'), 'utf8')).keys.length, KEYS.length, 'the base report is written as without the check');
  // A list that excuses it: nothing to report, in either mode.
  for (const mode of ['enforcing', 'report-only']) {
    const ok = run([...args, '--sdk-differences', p('known.txt')], mode);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /the SDK tables agree with the stored layout on 3 keys, 1 known difference excused\n/);
    assert.doesNotMatch(ok.out, WOULD);
  }
  // A broken list: enforcing refuses, report-only reports it (and then reports the difference it no longer excuses).
  assert.equal(run([...args, '--sdk-differences', p('noreason.txt')], 'enforcing').code, 3);
  const broken = run([...args, '--sdk-differences', p('noreason.txt')], 'report-only');
  assert.equal(broken.code, 0, broken.err);
  assert.match(broken.out, /report only: this would hold once the check is enforcing: .*noreason\.txt:1: the entry for AFoo::Baz on any build has no reason\n/);
  assert.match(broken.out, /report only: this would hold once the check is enforcing: the stored layout of CL-127004 disagrees/);
  const gone = run([...args, '--sdk-differences', p('nowhere.txt')], 'report-only');
  assert.equal(gone.code, 0, gone.err);
  assert.match(gone.out, /report only: this would hold once the check is enforcing: .*nowhere\.txt cannot be read: ENOENT/);
  // Tables of a good record: nothing to report. Missing tables: skipped as before.
  assert.doesNotMatch(run([...args.slice(0, -2), '--sdk-tables', join(sub, 'nowhere')], 'report-only').out, WOULD);
  // The default mode is SDK_TABLE_CHECK.
  const dflt = runWith(args, undefined);
  assert.equal(dflt.code, SDK_TABLE_CHECK === 'enforcing' ? 3 : 0);
});

// ---- keys that only a key source asks for ------------------------------------------

// A key source's table is table-ks-<name>.h; a released plugin's is table-<name>.h. FIntPoint is asked for by the key source only.
const KS_CLASSES = [tclass('FIntPoint', [trow('X', 0, 4), trow('Y', 4, 4)])];
const ksTable = (classes = KS_CLASSES, name = 'table-ks-M.h') => ({ name, text: tableText(classes) });
const withKs = (...extra) => ({ ...sdkOf(), tables: [...sdkOf().tables, ...(extra.length ? extra : [ksTable()])] });
const NOTYPE_XY = [...RECS2, { key: 'FIntPoint::X', result: 'NOTYPE' }, { key: 'FIntPoint::Y', result: 'NOTYPE' }];
const KS_X = 'FIntPoint::X: SDK table 0x0/0x4/0x0, record NOTYPE (asked for only by table-ks-M.h)';
const KS_Y = 'FIntPoint::Y: SDK table 0x4/0x4/0x0, record NOTYPE (asked for only by table-ks-M.h)';

test('key source: a NOTYPE record entry on a key only a key source asks for is a warning in both modes, never a hold', () => {
  for (const mode of ['enforcing', 'report-only']) {
    const r = viaMode(mode, NOTYPE_XY, { sdkTables: withKs() });
    assert.deepEqual(r.sdkWarnings, [KS_X, KS_Y], mode);
    assert.deepEqual(r.sdkWould, [], mode);
    assert.equal(r.sdkCompared, 6, 'the two keys were compared');
    assert.equal(r.cl, 127004);
  }
  // A measured value that differs is a warning too, and names the record's offset/size/mask.
  const off = viaMode('enforcing', [...RECS2, entry('FIntPoint::X', 8), entry('FIntPoint::Y', 4)].map((k) => (k.key === 'FIntPoint::Y' ? { ...k, size: 4 } : k)), { sdkTables: withKs() });
  assert.deepEqual(off.sdkWarnings, ['FIntPoint::X: SDK table 0x0/0x4/0x0, record 0x8/0x8/0x0 (asked for only by table-ks-M.h)']);
  // No difference, no warning.
  assert.deepEqual(viaMode('enforcing', [...RECS2, { ...entry('FIntPoint::X', 0), size: 4 }, { ...entry('FIntPoint::Y', 4), size: 4 }], { sdkTables: withKs() }).sdkWarnings, []);
  // Several key-source tables are all named.
  const two = viaMode('enforcing', NOTYPE_XY, { sdkTables: withKs(ksTable(), ksTable(KS_CLASSES, 'table-ks-N.h')) });
  assert.match(two.sdkWarnings[0], /\(asked for only by table-ks-M\.h, table-ks-N\.h\)$/);
  assert.equal(two.sdkWarnings.length, 2);
});

test('key source: a key that a released plugin table also asks for keeps the strict rule, and a NOTYPE entry on a released key is unchanged', () => {
  const plugin = { name: 'table-B.h', text: tableText(KS_CLASSES) };
  for (const tables of [withKs(ksTable(), plugin).tables, [...sdkOf().tables, plugin, ksTable()]]) {
    const sdk = { ...sdkOf(), tables };
    assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: sdk }), /disagrees with the SDK table's field rows.*on 2 of 6 keys.*FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE; FIntPoint::Y: SDK table 0x4\/0x4\/0x0, record NOTYPE\)$/);
    const r = viaMode('report-only', NOTYPE_XY, { sdkTables: sdk });
    assert.equal(r.sdkWould.length, 1);
    assert.deepEqual(r.sdkWarnings, []);
  }
  // Only the name has to match: the plugin table may list the key with other numbers, and both its rows are strict.
  const other = { name: 'table-B.h', text: tableText([tclass('FIntPoint', [trow('X', 8, 4)])]) };
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: withKs(ksTable(), other) }), /FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE/);
  // A name without the exact prefix is a released table, and the same key in a released and a key-source table with the same numbers is one strict row.
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: withKs(ksTable(KS_CLASSES, 'table-ksM.h')) }), /disagrees with the SDK table's/);
  // A NOTYPE entry on a released plugin's key holds, a key-source table next to it changes nothing.
  assert.throws(() => viaMode('enforcing', patched('AFoo::Baz', { result: 'NOTYPE' }), { sdkTables: withKs() }), /1 of 4 keys.*AFoo::Baz: SDK table 0x18\/0x8\/0x0, record NOTYPE\)$/);
  assert.deepEqual(viaMode('report-only', patched('AFoo::Baz', { result: 'NOTYPE' }), { sdkTables: withKs() }).sdkWarnings, []);
  assert.equal(viaMode('report-only', patched('AFoo::Baz', { result: 'NOTYPE' }), { sdkTables: sdkOf() }).sdkWould.length, 1, 'as without the key-source table');
});

test('loader keys: a key the loader reads and only a key source names is strict; the list names keys and is never compared', () => {
  const sdk = { ...withKs(), loaderKeys: 'ULoader::Elsewhere\nFIntPoint::X\n' };
  const strict = /disagrees with the SDK table's field rows.*on 1 of 6 keys \(offset\/size\/mask; first: FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE\)$/;
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: sdk }), (e) => {
    assert.match(e.message, strict);
    assert.deepEqual(e.sdkWarnings, [KS_Y], 'the other key is still only a key source key');
    return true;
  });
  const r = viaMode('report-only', NOTYPE_XY, { sdkTables: sdk });
  assert.equal(r.sdkWould.length, 1);
  assert.match(r.sdkWould[0], strict);
  assert.deepEqual(r.sdkWarnings, [KS_Y]);
  // A class name in the list makes the class row strict too.
  const klass = { ...withKs(ksTable([tclass('FSized', [trow('A', 0, 4)], 0x10, 2)])), loaderKeys: 'FSized\n' };
  assert.throws(() => viaMode('enforcing', [...RECS2, entry('FSized', 0)], { sdkTables: klass }), /FSized: SDK table 0x0\/0x10\/0x0/);
  // The list only says who asks: a key it names that no table has is not compared, whatever the record holds.
  const wild = patched('FTransform::Translation', { offset: 0x99 });
  const plain = viaSdk(sdkOf(), wild);
  const listed = viaSdk(sdkOf(TCLASSES, { loaderKeys: 'FTransform::Translation\nULoader::Elsewhere\n' }), wild);
  assert.equal(listed.sdkCompared, plain.sdkCompared);
  assert.deepEqual(listed.sdkWarnings, []);
  // The real list mixes LF and CRLF lines and may carry spaces: names are trimmed, so both keys are strict here.
  const mixed = { ...withKs(), loaderKeys: 'ULoader::Elsewhere\r\n FIntPoint::X \r\n\r\nFIntPoint::Y\n' };
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: mixed }), /on 2 of 6 keys.*FIntPoint::X: .*FIntPoint::Y: SDK table 0x4\/0x4\/0x0, record NOTYPE\)$/);
});

test('native keys: a key named in ci/native-keys.txt and by a key-source table is strict; the names are never compared', () => {
  const sdk = { ...withKs(), nativeKeys: ['Other::Member', 'FIntPoint::X'] };
  const strict = /disagrees with the SDK table's field rows.*on 1 of 6 keys \(offset\/size\/mask; first: FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE\)$/;
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: sdk }), (e) => {
    assert.match(e.message, strict);
    assert.deepEqual(e.sdkWarnings, [KS_Y], 'the other key is still only a key source key');
    return true;
  });
  const r = viaMode('report-only', NOTYPE_XY, { sdkTables: sdk });
  assert.equal(r.sdkWould.length, 1);
  assert.match(r.sdkWould[0], strict);
  assert.deepEqual(r.sdkWarnings, [KS_Y]);
  // A class name works as well, and the loader's list and the native keys add up.
  const klass = { ...withKs(ksTable([tclass('FSized', [trow('A', 0, 4)], 0x10, 2)])), nativeKeys: ['FSized'] };
  assert.throws(() => viaMode('enforcing', [...RECS2, entry('FSized', 0)], { sdkTables: klass }), /FSized: SDK table 0x0\/0x10\/0x0/);
  const both = { ...withKs(), loaderKeys: 'FIntPoint::X\n', nativeKeys: ['FIntPoint::Y'] };
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: both }), /on 2 of 6 keys/);
  // The names only say who asks: a native key no table has is not compared, whatever the record holds.
  const wild = patched('FTransform::Translation', { offset: 0x99 });
  const plain = viaSdk(sdkOf(), wild);
  const named = viaSdk(sdkOf(TCLASSES, { nativeKeys: ['FTransform::Translation'] }), wild);
  assert.equal(named.sdkCompared, plain.sdkCompared);
  assert.deepEqual(named.sdkWarnings, []);
  // No native keys given (a caller without the file): the key-source rows stay key-source rows.
  assert.deepEqual(viaMode('enforcing', NOTYPE_XY, { sdkTables: { ...withKs(), nativeKeys: undefined } }).sdkWarnings, [KS_X, KS_Y]);
});

test('loader keys: without the list every key is strict and the difference says so', () => {
  const say = "(asked for only by table-ks-M.h; the loader's key list was missing, so it counts as strict)";
  for (const loaderKeys of [null, undefined, '', '\r\n \n']) {
    const sdk = { ...withKs(), loaderKeys };
    assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: sdk }), (e) => {
      assert.ok(e.message.includes(`FIntPoint::X: SDK table 0x0/0x4/0x0, record NOTYPE ${say}`), e.message);
      assert.ok(e.message.includes('on 2 of 6 keys'));
      assert.deepEqual(e.sdkWarnings, []);
      return true;
    });
    const r = viaMode('report-only', NOTYPE_XY, { sdkTables: sdk });
    assert.equal(r.sdkWould.length, 1);
    assert.ok(r.sdkWould[0].includes(say));
    assert.deepEqual(r.sdkWarnings, []);
    // No difference, nothing to say; a released key is judged as ever.
    assert.deepEqual(viaMode('enforcing', [...RECS2, { ...entry('FIntPoint::X', 0), size: 4 }, { ...entry('FIntPoint::Y', 4), size: 4 }], { sdkTables: sdk }).sdkWould, []);
    assert.throws(() => viaMode('enforcing', patched('AFoo::Baz', { result: 'NOTYPE' }), { sdkTables: { ...sdkOf(), loaderKeys } }), /AFoo::Baz: SDK table 0x18\/0x8\/0x0, record NOTYPE\)$/);
  }
});

test('key source: a blueprint class or a size-0 row in a released table still makes the key strict; a size-0 key-source row compares offset and mask only', () => {
  const released = (...classes) => ({ name: 'table-B.h', text: tableText(classes) });
  // The released table names FIntPoint::X only as a member of a blueprint class (which is not compared): the key is still asked for.
  const bp = released(tclass('FIntPoint', [trow('X', 0, 4)], 0, 4));
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: withKs(ksTable(), bp) }), (e) => {
    assert.match(e.message, /on 1 of \d+ keys.*first: FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE\)$/);
    assert.deepEqual(e.sdkWarnings, [KS_Y]);
    return true;
  });
  // A released member row with size 0 (offset and mask only) counts as asked for as well.
  const unsized = released(tclass('FIntPoint', [trow('X', 0, 0)]));
  assert.throws(() => viaMode('enforcing', NOTYPE_XY, { sdkTables: withKs(ksTable(), unsized) }), /FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE/);
  // A key-source row with size 0: offset and mask are compared, the size is not.
  const ks0 = ksTable([tclass('FIntPoint', [trow('X', 0, 0)])]);
  const ok = viaMode('enforcing', [...RECS2, { ...entry('FIntPoint::X', 0), size: 12 }], { sdkTables: withKs(ks0) });
  assert.deepEqual(ok.sdkWarnings, [], 'another size is no difference');
  const moved = viaMode('enforcing', [...RECS2, entry('FIntPoint::X', 8)], { sdkTables: withKs(ks0) });
  assert.deepEqual(moved.sdkWarnings, ['FIntPoint::X: SDK table 0x0/null/0x0, record 0x8/0x8/0x0 (asked for only by table-ks-M.h)']);
});

test('key source: both kinds at once hold on the strict one and still list the warnings', () => {
  const recs = patched('AFoo::Baz', { offset: 32 }).concat(NOTYPE_XY.slice(RECS2.length));
  const strict = /disagrees with the SDK table's field rows.*on 1 of 6 keys \(offset\/size\/mask; first: AFoo::Baz: SDK table 0x18\/0x8\/0x0, record 0x20\/0x8\/0x0\)$/;
  assert.throws(() => viaMode('enforcing', recs, { sdkTables: withKs() }), (e) => {
    assert.match(e.message, strict);
    assert.doesNotMatch(e.message, /FIntPoint/, 'the warnings are not part of the hold message');
    assert.deepEqual(e.sdkWarnings, [KS_X, KS_Y]);
    return true;
  });
  const r = viaMode('report-only', recs, { sdkTables: withKs() });
  assert.equal(r.sdkWould.length, 1);
  assert.match(r.sdkWould[0], strict);
  assert.deepEqual(r.sdkWarnings, [KS_X, KS_Y]);
});

test('key source: the known-differences list still excuses a key-source key whose record is measured', () => {
  const list = parseDifferences(ROW(127004, 'FIntPoint::X', 'offset', '0x8', '0x0'));
  const r = viaMode('enforcing', [...RECS2, entry('FIntPoint::X', 8), { key: 'FIntPoint::Y', result: 'NOTYPE' }].map((k) => (k.key === 'FIntPoint::X' ? { ...k, size: 4 } : k)), { sdkTables: withKs(), sdkDifferences: list });
  assert.equal(r.sdkNotes.length, 1);
  assert.deepEqual(r.sdkWarnings, [KS_Y]);
});

test('key source, command line: the warnings are log lines with a count, both modes exit 0; with a hold they follow the hold message', () => {
  const text = JSON.stringify(make({ layoutText: layoutText([...KEYS, ...NOTYPE_XY.slice(RECS2.length)]) }), null, 2) + '\n';
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': [...FIELDS].join('\n') + '\n' });
  const sub = mkdtempSync(join(tmpdir(), 'layout-store-ks-'));
  writeFileSync(join(sub, SDK_TABLES.header), SDK_HEADER());
  writeFileSync(join(sub, 'table-A.h'), tableText([tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 24, 8)]), tclass('UWorld', [trow('GameState', 0x120, 8)])]));
  writeFileSync(join(sub, 'table-ks-M.h'), tableText(KS_CLASSES));
  writeFileSync(join(sub, SDK_TABLES.loaderKeys), LOADER_KEYS);
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json'), '--sdk-tables', sub];
  for (const mode of ['enforcing', 'report-only']) {
    const o = run(args, mode);
    assert.equal(o.code, 0, o.err);
    assert.match(o.out, /the SDK tables agree with the stored layout on 3 keys\n/, 'the two warned keys are not counted as agreeing');
    assert.match(o.out, new RegExp(`layout-store: key source only: ${KS_X.replace(/[().\/]/g, '\\$&')}\n`));
    assert.match(o.out, new RegExp(`layout-store: key source only: ${KS_Y.replace(/[().\/]/g, '\\$&')}\n`));
    assert.match(o.out, /layout-store: 2 differences on keys only a key source asks for: warnings, never a hold\n/);
    assert.doesNotMatch(o.out, WOULD);
  }
  // One warned key: singular count line.
  writeFileSync(join(sub, 'table-ks-M.h'), tableText([tclass('FIntPoint', [trow('X', 0, 4)])]));
  assert.match(run(args, 'enforcing').out, /layout-store: 1 difference on keys only a key source asks for: a warning, never a hold\n/);
  // Without the loader's key list the key-source keys are strict: a hold in enforcing, a would-hold line in report-only, both saying why.
  unlinkSync(join(sub, SDK_TABLES.loaderKeys));
  const noList = run(args, 'enforcing');
  assert.equal(noList.code, 3);
  assert.match(noList.err, /FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE \(asked for only by table-ks-M\.h; the loader's key list was missing, so it counts as strict\)/);
  assert.doesNotMatch(noList.err, /a warning, never a hold/);
  const noListSaid = run(args, 'report-only');
  assert.equal(noListSaid.code, 0, noListSaid.err);
  assert.match(noListSaid.out, /report only: this would hold once the check is enforcing: .*the loader's key list was missing/);
  // The list the check job writes is read from the folder, and names a key without comparing it.
  writeFileSync(join(sub, SDK_TABLES.loaderKeys), 'ULoader::Elsewhere\nFIntPoint::X\n');
  const named = run(args, 'enforcing');
  assert.equal(named.code, 3);
  assert.match(named.err, /FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE\)/);
  writeFileSync(join(sub, SDK_TABLES.loaderKeys), LOADER_KEYS);
  // A key named in ci/native-keys.txt is strict whichever table names it.
  writeFileSync(p('native-keys.txt'), 'P FIntPoint::X\n');
  const nativeStrict = run(args, 'enforcing');
  assert.equal(nativeStrict.code, 3);
  assert.match(nativeStrict.err, /on 1 of \d+ keys .*FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE\)/);
  writeFileSync(p('native-keys.txt'), '');
  // A hold on a released key: the hold message first, then the warnings.
  writeFileSync(join(sub, 'table-A.h'), tableText([tclass('AFoo', [trow('Bar', 16, 8), trow('Baz', 32, 8)]), tclass('UWorld', [trow('GameState', 0x120, 8)])]));
  const held = run(args, 'enforcing');
  assert.equal(held.code, 3);
  assert.match(held.err, /^the stored layout of CL-127004 disagrees with the SDK table's field rows .*AFoo::Baz.*\nlayout-store: key source only: FIntPoint::X: SDK table 0x0\/0x4\/0x0, record NOTYPE \(asked for only by table-ks-M\.h\)\nlayout-store: 1 difference on keys only a key source asks for: a warning, never a hold\n$/);
  const said = run(args, 'report-only');
  assert.equal(said.code, 0, said.err);
  assert.match(said.out, WOULD);
  assert.match(said.out, /key source only: FIntPoint::X/);
});

test('command line: keys the stored layout lacks are written without a reference and named in one line', () => {
  const text = JSON.stringify(make(), null, 2) + '\n';
  const listed = [...FIELDS, 'Z::a', 'Z::b'];
  const p = inDir({ 'header.h': HEADER, 'rec.json': text, 'release.json': JSON.stringify(releaseFor(text)), 'native-keys.txt': '', 'layout-keys.txt': listed.join('\n') + '\n' });
  const args = ['reference', p('header.h'), '--record', p('rec.json'), '--release', p('release.json'), '--cl', '127004', '--sha256', SHA, '--native-keys', p('native-keys.txt'), '--layout-keys', p('layout-keys.txt'), '--out', p('base.json')];
  const out = run(args);
  assert.equal(out.code, 0, out.err);
  assert.equal(out.out.split('\n').filter((l) => /no entry for/.test(l)).length, 1);
  assert.match(out.out, /the stored layout has no entry for 2 reflected keys \(Z::a, Z::b\) now listed; their rows come from the new build/);
  assert.equal(JSON.parse(readFileSync(p('base.json'), 'utf8')).keys.length, 4);
});

test('command line: record against a stored asset writes nothing when it adds nothing, and refuses a hand upload', () => {
  const p = inDir({ 'result.json': JSON.stringify(result()), 'scanner.json': JSON.stringify(scanner()), 'layout.json': layoutText() });
  const base = ['record', '--out', p('rec.json'), '--result', p('result.json'), '--scanner', p('scanner.json'), '--layout', p('layout.json'), '--run', '8', '--sha', 'f'.repeat(40)];
  assert.equal(run(base).code, 0);
  const text = readFileSync(p('rec.json'), 'utf8');
  writeFileSync(p('stored.json'), text);
  writeFileSync(p('release.json'), JSON.stringify(releaseFor(text)));
  writeFileSync(p('hand.json'), JSON.stringify(releaseFor(text, { uploader: { login: 'someone', type: 'User' } })));
  const again = ['record', '--out', p('rec2.json'), ...base.slice(3), '--existing', p('stored.json')];
  const same = run([...again, '--release', p('release.json')]);
  assert.equal(same.code, 0, same.err);
  assert.match(same.out, /nothing to upload/);
  assert.throws(() => readFileSync(p('rec2.json')), /ENOENT/);
  const hand = run([...again, '--release', p('hand.json')]);
  assert.equal(hand.code, 3);
  assert.match(hand.err, /not trusted/);
  assert.equal(run(base.concat(['--existing', p('stored.json')])).code, 3, '--existing needs --release');
});

const PARMS = { key: 'AssetRegistry_GetAssetsByClass', result: 'OK', size: 40, parmsEnd: 34 };

test('record: parmsEnd is kept when a later run lacks it, and a newly measured one counts as a change', () => {
  const first = make({ layoutText: layoutText([...KEYS, PARMS]) });
  const { parmsEnd, ...without } = PARMS;
  const again = make({ layoutText: layoutText([...KEYS, without]), existing: stored(first) });
  assert.equal(again.keys.find((k) => k.key === PARMS.key).parmsEnd, parmsEnd);
  const old = make({ layoutText: layoutText([...KEYS, without]) });
  assert.equal(sameLayout(readRecord(JSON.stringify(old)), make({ layoutText: layoutText([...KEYS, PARMS]), existing: stored(old) })), false);
});

test('reference: a params struct row may hold the size or the parmsEnd, no other struct row may', () => {
  const header = (key, size) => {
    const map = parse(HEADER);
    addField(map, { key, cl: BUILT.cl, offset: 0, size });
    return emit(map);
  };
  const recordText = JSON.stringify(make({ layoutText: layoutText([...KEYS, PARMS, { key: 'AActor', result: 'OK', size: 680 }]) }));
  const check = (key, size) => ref({ recordText, args: { headerText: header(key, size) } });
  check(PARMS.key, 40);
  check(PARMS.key, 34);
  assert.throws(() => check(PARMS.key, 48), /AssetRegistry_GetAssetsByClass/);
  check('AActor', 680);
  assert.throws(() => check('AActor', 34), /AActor/);
});
