// Tests for server-scan-rows.mjs.
//
//   node --test ci/server-scan-rows.test.mjs
//
// fixtures/version-map/server-scan-127004.json is what sr-aobscan-server.exe --json wrote for the 127004
// server exe (50 rows). The loader's own server header holds the same rows by hand; EXPECTED below is that
// header's kind, fp and rva for the six keys of ci/server-function-keys.txt the scanner finds.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapError, parseHeld, parseKeys } from './version-map.mjs';
import { serverMode } from './map-mode.mjs';
import { convertServerScan, liveRefusal, parseExtraRows, parseNameAliases, planExtraRows, scanRowsFile, summaryOf } from './server-scan-rows.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = join(here, 'server-scan-rows.mjs');
const KEYS_FILE = join(here, 'server-function-keys.txt');
const scanFixture = () => JSON.parse(readFileSync(join(here, 'fixtures', 'version-map', 'server-scan-127004.json'), 'utf8'));
const functionKeys = () => parseKeys(readFileSync(KEYS_FILE, 'utf8'), KEYS_FILE).functions;
const RESULT = { cl: 127004, imageStamp: '0x2E3595FF', imageSize: '0x0E2A8000', buildId: '25642172' };

const GO = 'ModLoader/GObjects (GUObjectArray.ObjObjects)';
// kind: 1 function start, 4 data, 6 any.
const EXPECTED = [
  { key: 'FName::AppendString', kind: 1, fp: 0, rva: 0x0142A250 },
  { key: 'GNames (NamePoolData)', kind: 4, fp: 0, rva: 0x0D2BD600 },
  { key: 'GWorld', kind: 4, fp: 0, rva: 0x0D50EE38 },
  { key: GO, kind: 6, fp: 0xD7B4F6BF, rva: 0x0D3A1A50 },
  { key: 'UMassSignalSubsystem::SignalEntity', kind: 1, fp: 0, rva: 0x05D7E6C0 },
  { key: 'UObject::ProcessEvent', kind: 1, fp: 0, rva: 0x016F4C00 },
];

const convert = (scan = scanFixture(), result = RESULT) => convertServerScan(scan, result, { functionKeys: functionKeys() });
// The fixture with one listed key's row changed (or dropped when `edit` returns null).
const edited = (key, edit) => {
  const scan = scanFixture();
  scan.patterns = scan.patterns.flatMap((r) => (r.key === key ? [edit(r)].filter(Boolean) : [r]));
  return scan;
};

test('the recorded 127004 scan makes the six rows of the hand-made header: kind, fp and rva', () => {
  const out = convert();
  assert.deepEqual(out.rows, EXPECTED);
  assert.deepEqual(out.notOk, []);
  assert.equal(out.skipped.length, 44, 'the 44 scanner-only rows are left out');
  assert.ok(out.skipped.every((k) => !functionKeys().has(k)));
});

test('the rows make the same server rows as the header, with no client feed', () => {
  const rows = scanRowsFile(convert().rows);
  const build = { cl: 127004, stamp: '0x2E3595FF', size: '0x0E2A8000', buildId: '25642172' };
  const out = serverMode(null, { build, layout: null, scan: rows.patterns });
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.notes, []);
  assert.deepEqual(out.added, { builds: 1, fields: 0, functions: 6 });
  const got = out.map.functions.map((r) => ({ key: r.key, kind: r.kind, fp: r.fp, rva: r.rva })).sort((a, b) => (a.key < b.key ? -1 : 1));
  assert.deepEqual(got, EXPECTED);
  assert.ok(out.map.functions.every((r) => r.cl === 127004 && !r.absent && r.pattern === null));
});

test('a listed key that is MISSING, AMBIGUOUS or WRONGKIND gets no row and is listed', () => {
  const scan = scanFixture();
  const change = { 'UObject::ProcessEvent': { result: 'MISSING', matches: 0 }, GWorld: { result: 'AMBIGUOUS', matches: 3 }, 'FName::AppendString': { result: 'WRONGKIND', matches: 1 } };
  scan.patterns = scan.patterns.map((r) => ({ ...r, ...(change[r.key] ?? {}) }));
  const out = convert(scan);
  assert.deepEqual(out.rows.map((r) => r.key), EXPECTED.map((r) => r.key).filter((k) => !(k in change)));
  assert.deepEqual(out.notOk.map((n) => [n.key, n.result, n.matches]), [
    ['FName::AppendString', 'WRONGKIND', 1], ['GWorld', 'AMBIGUOUS', 3], ['UObject::ProcessEvent', 'MISSING', 0],
  ]);
  const md = summaryOf(out, 127004);
  assert.match(md, /3 function and global rows/);
  assert.match(md, /no row: GWorld \(the scan result is AMBIGUOUS, 3 matches\)/);
  assert.match(md, /no row: UObject::ProcessEvent \(the scan result is MISSING, 0 matches\)/);
});

test('a missing or ambiguous row stays out of the header (the required-rows check sees the gap)', () => {
  const out = convert(edited('GWorld', (r) => ({ ...r, result: 'AMBIGUOUS', matches: 2 })));
  const build = { cl: 127004, stamp: '0x2E3595FF', size: '0x0E2A8000', buildId: '25642172' };
  const made = serverMode(null, { build, layout: null, scan: scanRowsFile(out.rows).patterns });
  assert.equal(made.map.functions.some((r) => r.key === 'GWorld'), false);
  assert.equal(made.added.functions, 5);
});

test('an OK row of a kind a server file does not take is listed, not written', () => {
  const out = convert(edited('GWorld', (r) => ({ ...r, kind: 'infunction' })));
  assert.deepEqual(out.rows.map((r) => r.key), EXPECTED.map((r) => r.key).filter((k) => k !== 'GWorld'));
  assert.match(out.notOk[0].reason, /kind infunction is not one a server file takes/);
  // The scoped key is kind any only: any other non-global kind under that key is not taken either.
  assert.equal(convert(edited(GO, (r) => ({ ...r, kind: 'code' }))).notOk[0].key, GO);
});

test('a report of another exe is refused: CL, PE stamp and image size must each match', () => {
  assert.throws(() => convert(scanFixture(), { ...RESULT, cl: 130000 }), /another exe than the server being checked.*CL-127004.*CL-130000/s);
  assert.throws(() => convert(scanFixture(), { ...RESULT, imageStamp: '0x2E3599AA' }), /another exe/);
  assert.throws(() => convert(scanFixture(), { ...RESULT, imageSize: '0x0E300000' }), /another exe/);
  const scan = scanFixture();
  scan.exe = { ...scan.exe, imageStamp: '0x2E3599AA' };
  assert.throws(() => convert(scan), MapError);
  // Hex case and padding do not matter, only the number does.
  assert.equal(convert(scanFixture(), { ...RESULT, imageStamp: '0x2e3595ff' }).rows.length, 6);
});

test('a report that has no server target is refused with a clear message', () => {
  const client = { ...scanFixture(), target: 'client' };
  assert.throws(() => convert(client), /not the server's \(target "client"/);
  const old = scanFixture();
  delete old.target;
  assert.throws(() => convert(old), /not the server's \(target undefined.*Server Release/s);
  assert.throws(() => convert({ target: 'server', exe: scanFixture().exe }), /no patterns array/);
  assert.throws(() => convert(null), MapError);
});

test('a listed key found twice, an OK row with no address and a wrong fp are refused', () => {
  const dup = scanFixture();
  dup.patterns.push(dup.patterns.find((r) => r.key === 'GWorld'));
  assert.throws(() => convert(dup), /GWorld: the scan report has two rows/);
  assert.throws(() => convert(edited('GWorld', (r) => ({ ...r, rva: undefined }))), /GWorld: rva/);
  assert.throws(() => convert(edited('GWorld', (r) => ({ ...r, rva: '0x0' }))), /GWorld: rva/);
  assert.throws(() => convert(edited('GWorld', (r) => ({ ...r, fp: '0x00000012' }))), /a global row has fp 0/);
  assert.throws(() => convert(edited(GO, (r) => ({ ...r, fp: '0x00000000' }))), /scoped row has no fp/);
});

// ---- the command ---------------------------------------------------------------------------------

const run = (dir, scanPath, resultObj = RESULT) => {
  const resultPath = join(dir, 'server-result.json');
  writeFileSync(resultPath, JSON.stringify(resultObj));
  const out = join(dir, 'rows.json');
  const summary = join(dir, 'summary.md');
  const r = spawnSync(process.execPath, [TOOL, scanPath, '--result', resultPath, '--keys', KEYS_FILE, '--out', out, '--summary', summary], { encoding: 'utf8', windowsHide: true });
  return { ...r, out, summary };
};
const fixturePath = join(here, 'fixtures', 'version-map', 'server-scan-127004.json');

test('command: writes the rows file and a summary the header step reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-'));
  const r = run(dir, fixturePath);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(readFileSync(r.out, 'utf8'));
  assert.equal(rows.patterns.length, 6);
  assert.deepEqual(rows.patterns.find((p) => p.key === GO), { key: GO, kind: 6, result: 'OK', fp: '0xD7B4F6BF', rva: '0xD3A1A50' });
  assert.match(readFileSync(r.summary, 'utf8'), /^### Server scan rows\n\n- CL-127004: 6 function and global rows/);
  // The rows file goes into map-mode server unchanged.
  const h = join(dir, 'server.h');
  const m = spawnSync(process.execPath, [join(here, 'map-mode.mjs'), 'server', h, '--cl', '127004', '--stamp', '0x2E3595FF', '--size', '0x0E2A8000', '--build-id', '25642172', '--scan', r.out], { encoding: 'utf8', windowsHide: true });
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stdout, /6 function rows added/);
  assert.match(readFileSync(h, 'utf8'), /D7B4F6BF/i);
});

test('command: another exe, a client report, a missing file: exit 2 and no rows file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-'));
  const wrong = run(dir, fixturePath, { ...RESULT, cl: 130000 });
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /server-scan-rows: the scan report is for another exe/);
  assert.equal(existsSync(wrong.out), false);
  const clientPath = join(dir, 'client.json');
  writeFileSync(clientPath, JSON.stringify({ ...scanFixture(), target: 'client' }));
  assert.equal(run(dir, clientPath).status, 2);
  assert.equal(run(dir, join(dir, 'nope.json')).status, 2);
  assert.equal(spawnSync(process.execPath, [TOOL], { encoding: 'utf8', windowsHide: true }).status, 2);
});

// ---- the name check ------------------------------------------------------------------------------

// The fixture as a scanner with the name check writes it: every row direct and confirmed, then `edits` by key.
const named = (edits = {}) => {
  const scan = scanFixture();
  scan.patterns = scan.patterns.map((r) => ({ ...r, viaCall: false, nameMatch: true, ...edits[r.key] }));
  return scan;
};
const PE = 'UObject::ProcessEvent';
const keysOf = (out) => out.rows.map((r) => r.key);

test('name check: confirmed rows, and direct rows with no PDB answer, keep their rows', () => {
  for (const edit of [{}, { viaCall: true, nameMatch: true }, { viaCall: false, nameMatch: null }]) {
    const out = convert(named({ [PE]: edit }));
    assert.deepEqual(out.rows, EXPECTED);
    assert.equal(out.nameChecked, true);
    assert.deepEqual(out.unchecked, []);
  }
});

test('name check: nameMatch false drops the row, call site or not, and the summary says why', () => {
  for (const viaCall of [false, true]) {
    const out = convert(named({ [PE]: { viaCall, nameMatch: false } }));
    assert.ok(!keysOf(out).includes(PE));
    assert.equal(out.rows.length, 5);
    assert.match(summaryOf(out, 127004), /- no row: UObject::ProcessEvent \(dropped: the PDB does not have the key's name at this address/);
    assert.equal(out.nameChecked, true);
  }
});

test('name check: a call-site row without a true nameMatch is dropped (no PDB fails closed)', () => {
  const out = convert(named({ [PE]: { viaCall: true, nameMatch: null } }));
  assert.ok(!keysOf(out).includes(PE));
  assert.match(summaryOf(out, 127004), /- no row: UObject::ProcessEvent \(dropped: reached through a call site/);
  assert.ok(!keysOf(convert(edited(PE, (r) => ({ ...r, viaCall: true })))).includes(PE), 'no nameMatch at all');
});

test('name check: a field of another type is refused', () => {
  assert.throws(() => convert(named({ [PE]: { nameMatch: 'false' } })), /nameMatch must be/);
  assert.throws(() => convert(named({ [PE]: { viaCall: 'true' } })), /viaCall must be/);
  assert.throws(() => convert(named({ [PE]: { viaCall: null } })), /viaCall must be/);
});

test('name check: an old scanner makes the same rows and summary as before and is not live', () => {
  const out = convert();
  assert.deepEqual(out.rows, EXPECTED);
  assert.ok(!/dropped/.test(summaryOf(out, 127004)));
  assert.equal(out.nameChecked, false);
  assert.deepEqual(out.unchecked, EXPECTED.map((r) => r.key).sort());
  assert.match(liveRefusal(out), /not name checked \(no viaCall or nameMatch: .*UObject::ProcessEvent/);
  const partial = named();
  delete partial.patterns.find((r) => r.key === PE).nameMatch;
  assert.deepEqual(convert(partial).unchecked, [PE]);
  assert.equal(convert(partial).nameChecked, false);
  assert.notEqual(liveRefusal({ nameChecked: 'true' }), null);
});

test('name check: a dropped listed key is a missing key: map-mode complete reports it (exit 3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-name-'));
  const scanPath = join(dir, 'scan.json');
  writeFileSync(scanPath, JSON.stringify(named({ [PE]: { viaCall: true, nameMatch: null } })));
  const r = run(dir, scanPath);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no row: UObject::ProcessEvent \(dropped:/);
  const h = join(dir, 'server.h');
  const mode = (...args) => spawnSync(process.execPath, [join(here, 'map-mode.mjs'), ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(mode('server', h, '--cl', '127004', '--stamp', '0x2E3595FF', '--size', '0x0E2A8000', '--build-id', '25642172', '--scan', r.out).status, 0);
  const report = join(dir, 'function-keys.json');
  assert.equal(mode('complete', h, '--cl', '127004', '--keys', KEYS_FILE, '--report', report).status, 3);
  assert.ok(JSON.parse(readFileSync(report, 'utf8')).missing.includes(PE));
});

test('live-check: passes a checked record only; unchecked, missing and unreadable records exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-live-'));
  const record = (name, scan) => {
    const scanPath = join(dir, `${name}.json`);
    writeFileSync(scanPath, JSON.stringify(scan));
    const resultPath = join(dir, 'server-result.json');
    writeFileSync(resultPath, JSON.stringify(RESULT));
    const file = join(dir, `${name}.check.json`);
    const made = spawnSync(process.execPath, [TOOL, scanPath, '--result', resultPath, '--keys', KEYS_FILE, '--out', join(dir, 'rows.json'), '--name-check', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(made.status, 0, made.stderr);
    return file;
  };
  const live = (file) => spawnSync(process.execPath, [TOOL, 'live-check', file], { encoding: 'utf8', windowsHide: true });
  assert.equal(live(record('new', named())).status, 0);
  const old = live(record('old', scanFixture()));
  assert.equal(old.status, 2);
  assert.match(old.stdout, /::error::the server scan rows were not name checked/);
  assert.equal(live(join(dir, 'nope.json')).status, 2);
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, 'not json');
  assert.equal(live(bad).status, 2);
});

// ---- the name aliases (ci/server-name-aliases.txt) -----------------------------------------------

const WEAK = 'FWeakObjectPtr::operator=(FObjectPtr)';
const SHARED = 'TSharedFragmentsContainer<FConstSharedStruct>::FindOrAdd';
const CL_NEW = 131596;
const WEAK_RVA = 0x017445A0;
const aliasesFile = () => join(here, 'server-name-aliases.txt');
const realAliases = () => parseNameAliases(readFileSync(aliasesFile(), 'utf8'), aliasesFile());
const RESULT_NEW = { ...RESULT, cl: CL_NEW };

// A scan of CL 131596 with a row for each aliased key as the scanner writes it: found once, direct, the PDB's symbol
// starts at the row's address, and the spelling check says no. `edits` changes one key's row by key.
const aliasScan = (edits = {}) => {
  const scan = named();
  scan.exe = { ...scan.exe, cl: CL_NEW };
  const base = scan.patterns.find((r) => r.key === PE);
  const row = (key, rva) => ({ ...base, key, name: key, matches: 1, rva: `0x${rva.toString(16).toUpperCase()}`, symbolRva: `0x${rva.toString(16).toUpperCase()}`, viaCall: false, nameMatch: false, ...edits[key] });
  Object.assign(base, edits[PE]);
  scan.patterns.push(row(WEAK, WEAK_RVA), row(SHARED, 0x03C1DF10));
  return scan;
};
const convertAliased = (scan, aliases = realAliases()) => convertServerScan(scan, RESULT_NEW, { functionKeys: functionKeys(), nameAliases: aliases });

test('aliases: the file holds the two keys the scanner spells differently, each for CL-131596, and both are listed function keys', () => {
  const a = realAliases();
  assert.deepEqual([...a.keys()].sort(), [SHARED, WEAK].sort());
  assert.deepEqual([...a.get(WEAK)], [[CL_NEW, WEAK_RVA]]);
  assert.deepEqual([...a.get(SHARED)], [[CL_NEW, 0x03C1DF10]]);
  for (const k of a.keys()) assert.ok(functionKeys().has(k), k);
});

test('aliases: a pinned key is kept on nameMatch false when the build, address and symbol start agree, and the summary says so', () => {
  const out = convertAliased(aliasScan());
  assert.deepEqual(out.rows.filter((r) => [WEAK, SHARED].includes(r.key)).map((r) => [r.key, r.rva]), [[WEAK, WEAK_RVA], [SHARED, 0x03C1DF10]]);
  assert.deepEqual(out.aliased.map((a) => a.key), [WEAK, SHARED]);
  assert.deepEqual(out.notOk, []);
  assert.equal(out.nameChecked, true);
  assert.match(summaryOf(out, CL_NEW), /- row kept by ci\/server-name-aliases\.txt: FWeakObjectPtr::operator=\(FObjectPtr\) .*0x17445A0 is the address pinned for CL-131596/);
  const confirmed = convertAliased(aliasScan({ [WEAK]: { nameMatch: true }, [SHARED]: { nameMatch: true } }));
  assert.equal(confirmed.rows.length, out.rows.length);
  assert.deepEqual(confirmed.aliased, [], 'a confirmed row is not an alias row');
});

test('aliases: the row is dropped when the address, the symbol start, the match count, the call site or the build is not the pinned one', () => {
  const other = '0x17445B0';
  const drops = {
    'another address': { rva: other, symbolRva: other },
    'the symbol starts elsewhere': { symbolRva: '0x17445A0'.replace('A0', '90') },
    'no symbolRva': { symbolRva: undefined },
    'two matches': { matches: 2 },
    'a call site': { viaCall: true },
    'no viaCall': { viaCall: undefined },
    'no PDB answer': { nameMatch: null, viaCall: true },
  };
  for (const [why, edit] of Object.entries(drops)) {
    const out = convertAliased(aliasScan({ [WEAK]: edit }));
    assert.ok(!keysOf(out).includes(WEAK), why);
    if (edit.nameMatch !== null) assert.match(summaryOf(out, CL_NEW), /- no row: FWeakObjectPtr::operator=\(FObjectPtr\) \(dropped: the PDB does not have the key's name at this address/, why);
    assert.ok(keysOf(out).includes(SHARED), `${why}: the other pinned key is unaffected`);
  }
  // Another build: a pin for CL-131596 does nothing for a scan of another CL.
  const scan = aliasScan();
  scan.exe = { ...scan.exe, cl: 127004 };
  assert.ok(!keysOf(convertServerScan(scan, RESULT, { functionKeys: functionKeys(), nameAliases: realAliases() })).includes(WEAK));
});

test('aliases: a key that is not pinned is dropped on nameMatch false exactly as before, even at a pinned address', () => {
  const scan = aliasScan({ [PE]: { nameMatch: false, matches: 1 } });
  const out = convertAliased(scan);
  assert.ok(!keysOf(out).includes(PE));
  assert.match(summaryOf(out, CL_NEW), /- no row: UObject::ProcessEvent \(dropped: the PDB does not have the key's name at this address/);
  // The same scan with no alias list: both aliased keys are dropped like any other nameMatch false row.
  const none = convertAliased(aliasScan(), new Map());
  assert.ok(![WEAK, SHARED].some((k) => keysOf(none).includes(k)));
  assert.deepEqual(none.aliased, []);
  // A pin for another key's name does not carry over: the pin is per key.
  const moved = parseNameAliases(`${PE} | ${CL_NEW} | 0x${WEAK_RVA.toString(16)}\n`);
  assert.ok(!keysOf(convertAliased(aliasScan(), moved)).includes(WEAK));
});

test('aliases: the file format refuses a malformed line, a repeated pin and a bad number', () => {
  assert.equal(parseNameAliases('# comment\n\n').size, 0);
  assert.throws(() => parseNameAliases('Key::A | 131596\n'), /expected/);
  assert.throws(() => parseNameAliases('Key::A | 131596 | 1234\n'), /expected/);
  assert.throws(() => parseNameAliases('Key::A | x | 0x10\n'), /expected/);
  assert.throws(() => parseNameAliases('Key::A | 131596 | 0x0\n'), /positive/);
  assert.throws(() => parseNameAliases('Key::A | 131596 | 0x10\nKey::A | 131596 | 0x20\n'), /pinned twice/);
  assert.deepEqual([...parseNameAliases('Key::A | 1 | 0x10\nKey::A | 2 | 0x20\n').get('Key::A')], [[1, 16], [2, 32]]);
});

test('aliases: the command reads --aliases and keeps the pinned rows; without it they are dropped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-alias-'));
  const scanPath = join(dir, 'scan.json');
  const resultPath = join(dir, 'server-result.json');
  writeFileSync(scanPath, JSON.stringify(aliasScan()));
  writeFileSync(resultPath, JSON.stringify(RESULT_NEW));
  const go = (...extra) => {
    const out = join(dir, `rows${extra.length}.json`);
    const r = spawnSync(process.execPath, [TOOL, scanPath, '--result', resultPath, '--keys', KEYS_FILE, '--out', out, ...extra], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return { stdout: r.stdout, keys: JSON.parse(readFileSync(out, 'utf8')).patterns.map((p) => p.key) };
  };
  const withAliases = go('--aliases', aliasesFile());
  assert.ok([WEAK, SHARED].every((k) => withAliases.keys.includes(k)));
  assert.match(withAliases.stdout, /row kept by ci\/server-name-aliases\.txt/);
  assert.ok(![WEAK, SHARED].some((k) => go().keys.includes(k)));
});

// ---- the extra rows (ci/server-extra-rows.txt) ----------------------------------------------------

// Synthetic keys and addresses: the real file holds no line yet.
const XA = 'UExample::FirstCall';
const XB = 'UExample::SecondCall';
const CL_OLD = 127004;
const extraFile = () => join(here, 'server-extra-rows.txt');
const names = (cl, map, unsupported = []) => ({ schema: 1, cl, names: map, unsupported });
const extraConvert = (text, pdb, { held = new Set(), cl = CL_OLD } = {}) =>
  convertServerScan(scanFixture(), { ...RESULT, cl }, { functionKeys: functionKeys(), extraRows: parseExtraRows(text), held, pdbNames: pdb });

test('extra rows: the file format keeps key, CL and rva, skips comments and blank lines, and keeps order', () => {
  assert.deepEqual(parseExtraRows('# note\n\n   \r\n'), []);
  const rows = parseExtraRows(`# header\n${XA} | ${CL_OLD} | 0x10\r\n\n  ${XB}|${CL_OLD}|0x20\n${XA} | 131596 | 0x30\n`, 'f.txt');
  assert.deepEqual(rows.map(({ key, cl, rva }) => [key, cl, rva]), [[XA, CL_OLD, 16], [XB, CL_OLD, 32], [XA, 131596, 48]]);
  assert.equal(rows[1].at, 'f.txt:4');
});

test('extra rows: a malformed line, a bad number and a key listed twice for one CL are refused, naming the line', () => {
  assert.throws(() => parseExtraRows(`${XA} | ${CL_OLD}\n`, 'f.txt'), /f\.txt:1: expected "<key> \| <CL> \| <rva as 0x hex>"/);
  assert.throws(() => parseExtraRows(`${XA} | ${CL_OLD} | 1234\n`), /expected/);
  assert.throws(() => parseExtraRows(`${XA} | x | 0x10\n`), /expected/);
  assert.throws(() => parseExtraRows(`# a\n | ${CL_OLD} | 0x10\n`), /:2: expected/);
  assert.throws(() => parseExtraRows(`${XA} | 0 | 0x10\n`), /positive/);
  assert.throws(() => parseExtraRows(`${XA} | ${CL_OLD} | 0x0\n`), /positive/);
  assert.throws(() => parseExtraRows(`${XA} | ${CL_OLD} | 0x10\n${XA} | ${CL_OLD} | 0x20\n`), /:2: .* is listed twice for CL-127004/);
});

test('extra rows: the shipped file parses: 39 rows of CL 131596, no duplicate, no held key, none a server-function key', () => {
  const all = parseExtraRows(readFileSync(extraFile(), 'utf8'), extraFile()); // the parser refuses a key listed twice for one CL
  const rows = all.filter((r) => r.cl === 131596);
  assert.equal(rows.length, 39);
  assert.equal(new Set(rows.map((r) => r.key)).size, 39);
  const heldFile = join(here, 'held-keys.txt');
  const held = parseHeld(readFileSync(heldFile, 'utf8'), heldFile);
  const fn = new Set(functionKeys());
  for (const r of all) {
    assert.ok(!held.server.has(r.key), `${r.key} is held`);
    assert.ok(!fn.has(r.key), `${r.key} is in server-function-keys.txt, where a pin cannot replace the scan row`);
  }
});

test('extra rows: an empty list changes nothing', () => {
  const plain = convert();
  const out = extraConvert('', null);
  assert.deepEqual(out.rows, plain.rows);
  assert.deepEqual(out.extra, { kept: [], dropped: [], ignored: [] });
  assert.equal(summaryOf(out, CL_OLD), summaryOf(plain, CL_OLD));
});

test('extra rows: a row is kept, address-only, when the PDB names the key at exactly the pinned rva', () => {
  const out = extraConvert(`${XA} | ${CL_OLD} | 0x1234\n${XB} | ${CL_OLD} | 0x5678\n`, names(CL_OLD, { [XA]: ['0x00001234'], [XB]: ['0x00000100', '0x00005678'] }));
  assert.deepEqual(out.extra.kept, [XA, XB]);
  assert.deepEqual(out.extra.dropped, []);
  const row = out.rows.find((r) => r.key === XA);
  assert.deepEqual(row, { key: XA, kind: 1, fp: 0, rva: 0x1234 });
  assert.equal(out.rows.length, EXPECTED.length + 2);
  // The scan's own rows are untouched and the result stays sorted by key.
  assert.deepEqual(out.rows.filter((r) => EXPECTED.some((e) => e.key === r.key)), EXPECTED);
  assert.deepEqual(out.rows.map((r) => r.key), [...out.rows.map((r) => r.key)].sort());
  assert.match(summaryOf(out, CL_OLD), /2 address-only rows kept.*0 dropped/);
});

test('extra rows: the kept rows go through the server header like scan rows and make plain address-only function rows', () => {
  const out = extraConvert(`${XA} | ${CL_OLD} | 0x1234\n`, names(CL_OLD, { [XA]: ['0x1234'] }));
  const build = { cl: CL_OLD, stamp: '0x2E3595FF', size: '0x0E2A8000', buildId: '25642172' };
  const made = serverMode(null, { build, layout: null, scan: scanRowsFile(out.rows).patterns });
  assert.deepEqual(made.problems, []);
  const r = made.map.functions.find((x) => x.key === XA);
  assert.ok(r && r.rva === 0x1234 && r.fp === 0 && r.kind === 1 && r.pattern === null && r.cl === CL_OLD && !r.absent);
});

test('extra rows: an address the PDB does not give the key drops the row and names both addresses', () => {
  const out = extraConvert(`${XA} | ${CL_OLD} | 0x1234\n`, names(CL_OLD, { [XA]: ['0x1000', '0x2000'] }));
  assert.deepEqual(out.extra.kept, []);
  assert.ok(!out.rows.some((r) => r.key === XA));
  assert.equal(out.extra.dropped.length, 1);
  assert.match(out.extra.dropped[0].reason, /PDB names it at 0x1000, 0x2000, not at 0x1234/);
  assert.match(summaryOf(out, CL_OLD), /extra row DROPPED, not published: UExample::FirstCall at 0x1234 \(the PDB names it at/);
});

test('extra rows: a key the PDB has no function for, or cannot look up, or a missing PDB report, drops the row', () => {
  assert.match(extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, names(CL_OLD, {})).extra.dropped[0].reason, /no function with this name/);
  assert.match(extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, names(CL_OLD, { [XA]: [] })).extra.dropped[0].reason, /no function with this name/);
  assert.match(extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, names(CL_OLD, {}, [XA])).extra.dropped[0].reason, /not a plain qualified function name/);
  const none = extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, null);
  assert.match(none.extra.dropped[0].reason, /no PDB name report/);
  assert.ok(!none.rows.some((r) => r.key === XA));
});

test('extra rows: a PDB report of another build or of the wrong shape is refused outright', () => {
  assert.throws(() => extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, names(131596, { [XA]: ['0x10'] })), /report is for CL-131596, the server is CL-127004/);
  assert.throws(() => extraConvert(`${XA} | ${CL_OLD} | 0x10\n`, { cl: CL_OLD }), /no names object/);
});

test('extra rows: a line for another CL is ignored and carries to no other build', () => {
  const text = `${XA} | 131596 | 0x1234\n`;
  const pdb = names(CL_OLD, { [XA]: ['0x1234'] });
  const out = extraConvert(text, pdb);
  assert.deepEqual(out.extra, { kept: [], dropped: [], ignored: [{ key: XA, cl: 131596 }] });
  assert.ok(!out.rows.some((r) => r.key === XA));
  assert.match(summaryOf(out, CL_OLD), /0 address-only rows kept.*0 dropped, 1 lines for other builds ignored/);
  // The same line is read on its own build.
  const scan = scanFixture();
  scan.exe = { ...scan.exe, cl: 131596 };
  const own = convertServerScan(scan, { ...RESULT, cl: 131596 }, { functionKeys: functionKeys(), extraRows: parseExtraRows(text), pdbNames: names(131596, { [XA]: ['0x1234'] }) });
  assert.deepEqual(own.extra.kept, [XA]);
});

test('extra rows: a held key is rejected even when the PDB agrees; a held key of the other file is not', () => {
  const text = `${XA} | ${CL_OLD} | 0x1234\n`;
  const pdb = names(CL_OLD, { [XA]: ['0x1234'] });
  const held = parseHeld(`${XA}\n`, 'held').server;
  const out = extraConvert(text, pdb, { held });
  assert.deepEqual(out.extra.kept, []);
  assert.ok(!out.rows.some((r) => r.key === XA));
  assert.match(out.extra.dropped[0].reason, /held in ci\/held-keys\.txt/);
  assert.equal(parseHeld(`${XA} server\n`, 'h').server.has(XA), true);
  assert.deepEqual(extraConvert(text, pdb, { held: parseHeld(`${XA} client\n`, 'h').server }).extra.kept, [XA]);
});

test('extra rows: a key the scan already made a row for keeps the scan row', () => {
  const out = extraConvert(`GWorld | ${CL_OLD} | 0x10\n`, names(CL_OLD, { GWorld: ['0x10'] }));
  assert.match(out.extra.dropped[0].reason, /scan already made a row/);
  assert.deepEqual(out.rows.filter((r) => r.key === 'GWorld'), EXPECTED.filter((r) => r.key === 'GWorld'));
});

test('extra rows: a key of the function key list the scan rejected gets no pinned row either', () => {
  const out = planExtraRows(parseExtraRows('UExample::Fn | 5 | 0x10\n'), 5, { functionKeys: new Set(['UExample::Fn']), pdbNames: { cl: 5, names: { 'UExample::Fn': ['0x10'] } } });
  assert.deepEqual(out.rows, []);
  assert.match(out.dropped[0].reason, /server-function-keys\.txt/);
});

test('extra rows: the command keeps the verified rows, warns about each dropped one, and refuses extra rows without the held list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssr-extra-'));
  const p = (n) => join(dir, n);
  writeFileSync(p('scan.json'), JSON.stringify(scanFixture()));
  writeFileSync(p('result.json'), JSON.stringify(RESULT));
  writeFileSync(p('extra.txt'), `${XA} | ${CL_OLD} | 0x1234\n${XB} | ${CL_OLD} | 0x5678\nUExample::HeldCall | ${CL_OLD} | 0x9000\n`);
  writeFileSync(p('held.txt'), 'UExample::HeldCall\n');
  writeFileSync(p('names.json'), JSON.stringify(names(CL_OLD, { [XA]: ['0x1234'], [XB]: ['0x1111'], 'UExample::HeldCall': ['0x9000'] })));
  const go = (...extra) => spawnSync(process.execPath, [TOOL, p('scan.json'), '--result', p('result.json'), '--keys', KEYS_FILE, '--out', p('rows.json'), ...extra], { encoding: 'utf8', windowsHide: true });
  const ok = go('--extra-rows', p('extra.txt'), '--held', p('held.txt'), '--extra-names', p('names.json'));
  assert.equal(ok.status, 0, ok.stderr);
  const keys = JSON.parse(readFileSync(p('rows.json'), 'utf8')).patterns.map((r) => r.key);
  assert.ok(keys.includes(XA) && !keys.includes(XB) && !keys.includes('UExample::HeldCall'));
  assert.match(ok.stdout, /::warning title=Server extra row dropped::UExample::SecondCall at 0x5678 is not published: the PDB names it at 0x1111/);
  assert.match(ok.stdout, /::warning title=Server extra row dropped::UExample::HeldCall .*held in ci\/held-keys\.txt/);
  // No PDB report: every line for this CL is dropped.
  assert.ok(!JSON.parse((go('--extra-rows', p('extra.txt'), '--held', p('held.txt')), readFileSync(p('rows.json'), 'utf8'))).patterns.some((r) => r.key === XA));
  // Without the held list the extra rows are not read at all.
  const bad = go('--extra-rows', p('extra.txt'), '--extra-names', p('names.json'));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--extra-rows needs --held/);
  assert.equal(go("--extra-names", p("names.json")).status, 2);
  writeFileSync(p('extra.txt'), 'broken line\n');
  const malformed = go('--extra-rows', p('extra.txt'), '--held', p('held.txt'));
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /extra\.txt:1: expected/);
});
