// Tests for the server file's publish gate (ci/server-publish-gate.mjs).
//
//   node --test ci/server-publish-gate.test.mjs

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportFeed, parseKeys } from './version-map.mjs';
import { LOADER_TABLES, REQUIRED_ROWS, blobId, gateReasons, loadTables, main, parseTable, scannedExe } from './server-publish-gate.mjs';

const source = readFileSync(LOADER_TABLES[0].path, 'utf8').replaceAll('\r\n', '\n');
const tables = loadTables();
const [real] = tables;
const required = parseKeys(readFileSync(REQUIRED_ROWS, 'utf8'), REQUIRED_ROWS);
const OWN = { cl: 127004, stamp: 0x2E3595FF, size: 0x0E2A8000 };
const REBUILT = { ...OWN, stamp: 0x11111111 };
const NEW_CL = { cl: 135000, stamp: 0x22222222, size: 0x0F000000 };

const builtIn = (exe) => ({
  functions: real.functions.map((r) => ({ ...r, cl: exe.cl, owners: null })),
  fields: real.fields.map((r) => ({ ...r, cl: exe.cl })),
});
const feedFor = (exe, { functions = [], fields = [] } = {}) => exportFeed({
  flavour: 'server', builtCL: null, absentFields: [],
  builds: [{ cl: exe.cl, stamp: exe.stamp, size: exe.size, source: 'server steam_build 1' }],
  functions, fields,
});
const NEW_FIELD = { key: 'UZed::NewMember', cl: OWN.cl, offset: 0x10, size: 8, mask: 0, member: null };
const judge = (exe, rows, against = tables) => gateReasons(feedFor(exe, rows), exe, against, required);

// The rows a file for a build the loader does not know needs: the loader's four fields and three globals.
const requiredRows = (exe) => ({
  functions: builtIn(exe).functions.filter((r) => required.functions.has(r.key)),
  fields: [...required.fields].map((key) => ({ key, cl: exe.cl, offset: 0x10, size: 8, mask: 0, member: null })),
});

test('table: the vendored v1.27.0 table is read whole, the last row of every array included', () => {
  assert.deepEqual([real.ref, real.builds.length, real.functions.length, real.fields.length, real.absentFields.length], ['v1.27.0', 1, 30, 110, 0]);
  assert.deepEqual(real.builds[0], OWN);
  assert.deepEqual(real.fields.at(-1), { key: 'UWorld::UnpausedTimeSeconds', cl: 127004, offset: 0x840, size: 8, mask: 0, member: null });
  const last = '{ 127004, 0x840, 0x8, 0x00, nullptr },\n}};';
  assert.ok(source.includes(last));
  assert.deepEqual(parseTable(source.replace(last, '{ 127004, 0x840, 0x8, 0x00, nullptr }\n}};')).fields, parseTable(source).fields);
});

test('table: refused when the rows read cannot be trusted', () => {
  const last = '\t{ 127004, 0x840, 0x8, 0x00, nullptr },\n';
  assert.throws(() => parseTable(source.replace(last, '')), /109 rows read, 110 declared/);
  assert.throws(() => parseTable(source.replace(last, '\tROW(127004),\n')), /not a FieldRow record/);
  assert.throws(() => parseTable(source.replace('{ "UWorld::UnpausedTimeSeconds", 109, 1 },', '{ "UWorld::UnpausedTimeSeconds", 108, 1 },')), /already named/);
  assert.throws(() => parseTable(source.replace('kServerFieldRows = {{', 'kOtherRows = {{')), /found 0 times/);
});

test('table: an unreadable or edited file is refused; a CRLF checkout is not an edit', () => {
  assert.equal(blobId(source.replaceAll('\n', '\r\n')), LOADER_TABLES[0].blob);
  assert.throws(() => loadTables([{ ...LOADER_TABLES[0], path: join(tmpdir(), 'no-such-table.h') }]), /ENOENT/);
  assert.throws(() => loadTables([{ ...LOADER_TABLES[0], blob: '0'.repeat(40) }]), /is not the v1\.27\.0 table/);
  assert.throws(() => loadTables([]), /no built-in table/);
});

test('scanned exe: an unknown build, stamp or size is refused', () => {
  const good = { cl: 127004, imageStamp: '0x2E3595FF', imageSize: '0x0E2A8000' };
  assert.deepEqual(scannedExe(good), OWN);
  for (const [name, bad] of [['cl', { cl: 0 }], ['cl', { cl: null }], ['stamp', { imageStamp: '' }], ['stamp', { imageStamp: '0x00000000' }], ['size', { imageSize: undefined }]]) {
    assert.throws(() => scannedExe({ ...good, ...bad }), new RegExp(`${name} is unknown`));
  }
});

test('lines: every line must carry the scanned exe, and there is a build line', () => {
  assert.deepEqual(judge(OWN, { fields: [NEW_FIELD] }), []);
  const good = feedFor(OWN, { ...builtIn(OWN) });
  const refused = (text, pattern) => assert.match(gateReasons(text, OWN, tables, required).join('\n'), pattern);
  refused(feedFor(REBUILT, { fields: [NEW_FIELD] }), /line 2: not the scanned exe's build, stamp and size.*0x11111111/);
  refused(feedFor({ ...OWN, size: 0x0F000000 }), /line 2: not the scanned exe/);
  refused(good.replace('0x2E3595FF\t0x0E2A8000\t1', '0x11111111\t0x0E2A8000\t1'), /line 3: not the scanned exe.*function/);
  refused(`${good}field\tUZed::Other\t135000\t0x10\t0x8\t0x00\t-\n`, /not the scanned exe.*135000/);
  // A two-build file is refused.
  refused(good.replace('\nfunction', '\nbuild\t135000\t0x22222222\t0x0F000000\tserver steam_build 2\nfunction'), /line 3: not the scanned exe's build.*135000/);
  refused(`${good}vtable\tx\n`, /not a build, function, absent or field line/);
  refused('format\t1\n', /no build line/);
});

test('same exe: built-in rows repeated exactly and new names pass', () => {
  const rows = builtIn(OWN);
  assert.deepEqual(judge(OWN, { functions: rows.functions, fields: [...rows.fields, NEW_FIELD] }), []);
});

test('same exe: the gatherable rows of the extra layout keys pass', () => {
  const rows = [
    { key: 'FCrMinedResource', cl: OWN.cl, offset: 0, size: 16, mask: 0, member: null },
    { key: 'FCrMinedResource::Count', cl: OWN.cl, offset: 0, size: 4, mask: 0, member: null },
  ];
  const built = builtIn(OWN);
  assert.ok(!built.fields.some((f) => f.key.startsWith('FCrMinedResource')), 'no built-in row has either name');
  assert.deepEqual(judge(OWN, { functions: built.functions, fields: [...built.fields, ...rows] }), []);
});

test('same exe: a built-in name with another value, fingerprint or kind is refused by name', () => {
  const rows = builtIn(OWN);
  const field = rows.fields.at(-1);
  assert.match(judge(OWN, { fields: [{ ...field, offset: field.offset + 8 }] }).join('\n'), /^field UWorld::UnpausedTimeSeconds: differs from the v1\.27\.0 built-in row/);
  assert.match(judge(OWN, { fields: [{ ...field, member: 'Other' }] }).join('\n'), /UnpausedTimeSeconds/);
  const global = rows.functions.find((r) => r.fp === 0);
  assert.match(judge(OWN, { functions: [{ ...global, rva: global.rva + 16 }] }).join('\n'), /^function .*differs from/);
  const scoped = rows.functions.find((r) => r.fp !== 0);
  assert.match(judge(OWN, { functions: [{ ...scoped, fp: scoped.fp + 1 }] }).join('\n'), /GObjects.*differs from/);
  assert.match(judge(OWN, { functions: [{ ...global, kind: global.kind === 1 ? 4 : 1 }] }).join('\n'), /^function .*differs from/);
});

test('same exe: filling a name the table marks absent is refused', () => {
  const marked = [{ ...real, absentFields: [{ key: NEW_FIELD.key, cl: OWN.cl }] }];
  assert.match(judge(OWN, { fields: [NEW_FIELD] }, marked).join('\n'), /field UZed::NewMember: differs from/);
});

test('rebuilt exe: every built-in field must be replaced; address-only function rows need not be', () => {
  const rows = builtIn(REBUILT);
  assert.deepEqual(judge(REBUILT, { fields: rows.fields.map((r) => ({ ...r, offset: r.offset + 8 })) }), []);
  assert.deepEqual(judge(REBUILT, { fields: rows.fields.slice(0, -1) }),
    ["field UWorld::UnpausedTimeSeconds: the v1.27.0 built-in row is not replaced, so it would be served from the old exe's measurements"]);
});

test('rebuilt exe: a built-in pattern or absent function row must be replaced under its own fingerprint', () => {
  const fields = builtIn(REBUILT).fields;
  const row = { key: 'ModLoader/Site', cl: OWN.cl, kind: 3, fp: 5, absent: false, pattern: '48 8B', resultOffset: 0, followRel32At: -1, followRipDispAt: -1, rva: 0x1000, owners: null };
  for (const builtRow of [row, { ...row, pattern: null, absent: true }]) {
    const patterned = [{ ...real, functions: [...real.functions, builtRow] }];
    assert.match(judge(REBUILT, { fields }, patterned).join('\n'), /function ModLoader\/Site \(fp 0x00000005\).*not replaced/);
  }
  const patterned = [{ ...real, functions: [row] }];
  assert.match(gateReasons(feedFor(REBUILT, { fields }), REBUILT, patterned, required).join('\n'), /ModLoader\/Site/);
});

test('required rows: the seven loader rows are in the list the server-map job checks', () => {
  assert.equal(required.fields.size + required.functions.size, 7);
  assert.ok(required.fields.has('UWorld::NetDriver') && required.functions.has('GWorld'));
});

test('new build: a complete file of another build number passes, though the table holds none of it', () => {
  assert.deepEqual(judge(NEW_CL, requiredRows(NEW_CL)), []);
  // Rows beyond the required ones are free, the built-in function rows among them.
  const rows = requiredRows(NEW_CL);
  assert.deepEqual(judge(NEW_CL, { functions: builtIn(NEW_CL).functions, fields: [...rows.fields, { ...NEW_FIELD, cl: NEW_CL.cl }] }), []);
});

test('new build: a file without a required row is refused, each missing row named', () => {
  const rows = requiredRows(NEW_CL);
  const gone = ['UWorld::LineBatchers', 'GWorld'];
  const reasons = judge(NEW_CL, { functions: rows.functions.filter((r) => !gone.includes(r.key)), fields: rows.fields.filter((r) => !gone.includes(r.key)) });
  assert.equal(reasons.length, 2);
  assert.match(reasons.join('\n'), /^field UWorld::LineBatchers: no row for CL-135000, and loader v1\.27\.0 needs it/);
  assert.match(reasons.join('\n'), /function GWorld: no row for CL-135000/);
  assert.equal(judge(NEW_CL).length, 7, 'a file with no rows lacks all seven');
});

test('new build: a line of another build is refused, however complete the file is', () => {
  const rows = requiredRows(NEW_CL);
  const good = feedFor(NEW_CL, rows);
  assert.deepEqual(gateReasons(good, NEW_CL, tables, required), []);
  const carried = good.replace('\nfunction', '\nbuild\t127004\t0x2E3595FF\t0x0E2A8000\tserver steam_build 1\nfunction') + 'field\tUZed::Old\t127004\t0x10\t0x8\t0x00\t-\n';
  const reasons = gateReasons(carried, NEW_CL, tables, required);
  assert.equal(reasons.length, 2);
  assert.match(reasons.join('\n'), /line 3: not the scanned exe's build, stamp and size \(CL-135000 .*127004/);
  assert.match(reasons.join('\n'), /UZed::Old/);
});

test('new build: a function row with a pattern is refused', () => {
  const good = feedFor(NEW_CL, requiredRows(NEW_CL));
  const lines = good.split('\n');
  const at = lines.findIndex((l) => l.startsWith('function\tGWorld\t'));
  const cells = lines[at].split('\t');
  cells[7] = '48 8B 05 ?? ?? ?? ??';
  lines[at] = cells.join('\t');
  const reasons = gateReasons(lines.join('\n'), NEW_CL, tables, required);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], new RegExp(`^line ${at + 1}: function GWorld carries a pattern, and a server row is address-only`));
  // It is refused on the exe the table holds as well.
  const own = feedFor(OWN, builtIn(OWN)).split('\n');
  const row = own.findIndex((l) => l.startsWith('function\t'));
  const parts = own[row].split('\t');
  parts[7] = '48 8B';
  own[row] = parts.join('\t');
  assert.match(gateReasons(own.join('\n'), OWN, tables, required).join('\n'), /carries a pattern/);
});

test('build number: a file of CL-127004 passes without the seven loader rows, which its built-in table has', () => {
  assert.deepEqual(judge(OWN, { fields: [NEW_FIELD] }), []);
});

test('every listed table is judged', () => {
  const other = { ...real, ref: 'v9.9.9', fields: [{ ...NEW_FIELD, offset: 0x20 }] };
  assert.match(judge(OWN, { fields: [NEW_FIELD] }, [real, other]).join('\n'), /v9\.9\.9/);
});

test('command: exit 0 passes, 3 refuses naming the row, 2 when it cannot judge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const result = put('server-result.json', '\uFEFF{"cl":127004,"imageStamp":"0x2E3595FF","imageSize":"0x0E2A8000"}');
  const newResult = put('new-result.json', '{"cl":135000,"imageStamp":"0x22222222","imageSize":"0x0F000000"}');
  const said = [];
  t.mock.method(process.stdout, 'write', (s) => { said.push(String(s)); return true; });
  const field = builtIn(OWN).fields[0];
  const codes = [
    main([put('good.txt', feedFor(OWN, { fields: [field] })), '--result', result]),
    main([put('bad.txt', feedFor(OWN, { fields: [{ ...field, size: 4 }] })), '--result', result]),
    main([put('broken.txt', `${feedFor(OWN)}field\tA::B\t127004\t16\t0x8\t0x00\t-\n`), '--result', result]),
    main([join(dir, 'good.txt'), '--result', put('empty.json', '{}')]),
    main([join(dir, 'good.txt'), '--result', result], [{ ...LOADER_TABLES[0], path: join(dir, 'gone.h') }]),
    main([put('new.txt', feedFor(NEW_CL, requiredRows(NEW_CL))), '--result', newResult]),
    main([put('new-bare.txt', feedFor(NEW_CL)), '--result', newResult]),
    main([join(dir, 'good.txt'), '--result', result], LOADER_TABLES, join(dir, 'no-such-rows.txt')),
  ];
  t.mock.restoreAll();
  assert.deepEqual(codes, [0, 3, 2, 2, 2, 0, 3, 2]);
  assert.match(said.join(''), /::error::server publish gate: field ACrGameStateBase::WaveTimerActor: differs/);
  assert.match(said.join(''), /::error::server publish gate: function GWorld: no row for CL-135000/);
  assert.match(said.join(''), /server publish gate: passed for CL-135000 stamp 0x22222222 size 0x0F000000 against v1\.27\.0/);
});

// Earlier builds carried forward (--published): the next build's file holds the history of the lines already published.
const OLD_FIELD = { key: 'UZed::Old', cl: OWN.cl, offset: 0x10, size: 8, mask: 0, member: null };
const OLD_BUILD = { cl: OWN.cl, stamp: OWN.stamp, size: OWN.size, source: 'server steam_build 1' };
const exportBuilds = (builds, { functions = [], fields = [] }) => exportFeed({ flavour: 'server', builtCL: null, absentFields: [], builds, functions, fields });
const next = requiredRows(NEW_CL);
const nextBuild = { cl: NEW_CL.cl, stamp: NEW_CL.stamp, size: NEW_CL.size, source: 'server steam_build 2' };
const withHistory = (oldFields = [OLD_FIELD]) => exportBuilds([OLD_BUILD, nextBuild], { functions: next.functions, fields: [...oldFields, ...next.fields] });
const publishedHistory = `${exportBuilds([OLD_BUILD], { fields: [OLD_FIELD] })}sig\n`;

test('earlier builds: identical lines of another build pass when the published file holds them', () => {
  assert.deepEqual(gateReasons(withHistory(), NEW_CL, tables, required, publishedHistory), []);
});

test('earlier builds: a changed line of another build is refused', () => {
  const reasons = gateReasons(withHistory([{ ...OLD_FIELD, offset: 0x18 }]), NEW_CL, tables, required, publishedHistory);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /not the scanned exe's build.*UZed::Old.*0x18/);
});

test('earlier builds: an added line of another build is refused', () => {
  const reasons = gateReasons(withHistory([OLD_FIELD, { ...OLD_FIELD, key: 'UZed::Extra' }]), NEW_CL, tables, required, publishedHistory);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /UZed::Extra/);
});

test('earlier builds: no published file keeps every line on the scanned build', () => {
  assert.equal(gateReasons(withHistory(), NEW_CL, tables, required).length, 2);
  assert.equal(gateReasons(withHistory(), NEW_CL, tables, required, null).length, 2);
});

test('earlier builds: the scanned build must still have its own build line, and a carried one does not stand in', () => {
  const noOwn = withHistory().split('\n').filter((l) => !l.startsWith(`build\t${NEW_CL.cl}\t`)).join('\n');
  assert.match(gateReasons(noOwn, NEW_CL, tables, required, publishedHistory).join('\n'), /no build line for CL-135000/);
});

test('earlier builds: the table rules judge only the scanned build\'s rows', () => {
  // A carried row of a built-in name, unlike the built-in row, is the published history and not this build's row.
  const field = builtIn(OWN).fields[0];
  const old = { ...field, offset: field.offset + 8 };
  const pub = `${exportBuilds([OLD_BUILD], { fields: [old] })}sig\n`;
  assert.deepEqual(gateReasons(withHistory([old]), NEW_CL, tables, required, pub), []);
});

test('command: --published carries identical earlier lines; an unreadable published file is exit 2', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const newResult = put('new-result.json', '{"cl":135000,"imageStamp":"0x22222222","imageSize":"0x0F000000"}');
  const file = put('next.txt', withHistory());
  const published = put('published.txt', publishedHistory);
  t.mock.method(process.stdout, 'write', () => true);
  t.mock.method(process.stderr, 'write', () => true);
  const codes = [
    main([file, '--result', newResult]),
    main([file, '--result', newResult, '--published', published]),
    main([file, '--result', newResult, '--published', join(dir, 'gone.txt')]),
    main([file, '--result', newResult, '--other', published]),
  ];
  t.mock.restoreAll();
  assert.deepEqual(codes, [3, 0, 2, 2]);
});
