// Tests for server-extra-names.mjs.
//
//   node --test ci/server-extra-names.test.mjs
//
// The PDB dump is a recorded few lines of `llvm-pdbutil dump -publics`; the exe's section table is a stand-in.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExtraRows, planExtraRows } from './server-scan-rows.mjs';
import { createMultiParser, extraNames, parseExtraKey } from './server-extra-names.mjs';
import { parseSymbol } from './symbol-lookup.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = join(here, 'server-extra-names.mjs');
const rec = (decorated, seg, off, flags = 'code | function') => [`  100 | S_PUB32 [size = 56] \`${decorated}\``, `        flags = ${flags}, addr = ${String(seg).padStart(4, '0')}:${String(off).padStart(7, '0')}`];
// Section 1 starts at rva 0x1000, section 2 at 0x9000.
const SECTIONS = [{ virtualAddress: 0x1000, rawSize: 0x8000, rawPointer: 0x400 }, { virtualAddress: 0x9000, rawSize: 0x1000, rawPointer: 0x8400 }];
const LINES = [
  ...rec('?FirstCall@UExample@@QEAAXXZ', 1, 0x234),
  ...rec('?FirstCall@UExample@@QEAAXH@Z', 2, 0x10),
  ...rec('?FirstCall@UOther@@QEAAXXZ', 1, 0x999),
  ...rec('?SecondCall@UExample@@QEAAXXZ', 1, 0x500, 'data'),
];
const dump = (lines) => async (_pdb, parser) => { for (const l of lines) parser.feed(l); };
const rows = (text) => parseExtraRows(text);

test('names: every overload of the qualified name gives its rva, other classes and data symbols do not count', async () => {
  const r = rows('UExample::FirstCall | 1 | 0x1234\nUExample::SecondCall | 1 | 0x1500\n');
  const out = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(LINES), sections: () => SECTIONS });
  assert.deepEqual(out, { schema: 1, cl: 1, names: { 'UExample::FirstCall': ['0x00001234', '0x00009010'], 'UExample::SecondCall': [] }, unsupported: [] });
});

test('names: a function of the same name in an outer scope is not the key', async () => {
  const lines = [...rec('?FirstCall@UExample@@QEAAXXZ', 1, 0x234), ...rec('?FirstCall@UExample@UOuter@@QEAAXXZ', 1, 0x700)];
  const out = await extraNames({ rows: rows('UExample::FirstCall | 1 | 0x1234\n'), cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(lines), sections: () => SECTIONS });
  assert.deepEqual(out.names, { 'UExample::FirstCall': ['0x00001234'] });
});

test('names: only the lines of this CL are looked up, and with none the PDB is not opened', async () => {
  let opened = false;
  const io = { readPublics: async () => { opened = true; }, sections: () => SECTIONS };
  const out = await extraNames({ rows: rows('UExample::FirstCall | 2 | 0x1234\n'), cl: 1, exe: 'x', pdb: 'y' }, io);
  assert.deepEqual(out, { schema: 1, cl: 1, names: {}, unsupported: [] });
  assert.equal(opened, false);
  assert.deepEqual(await extraNames({ rows: [], cl: 1, exe: 'x', pdb: 'y' }, io), out);
});

test('names: a key that is not a plain qualified name is reported unsupported and never looked up', async () => {
  const r = rows('TBox<int>::Add<int> | 1 | 0x10\nFWeak::operator=(FObjectPtr) | 1 | 0x20\nFoo::Bar(int) | 1 | 0x30\nUExample::FirstCall | 1 | 0x1234\n');
  const out = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(LINES), sections: () => SECTIONS });
  assert.deepEqual(out.unsupported, ['TBox<int>::Add<int>', 'FWeak::operator=(FObjectPtr)', 'Foo::Bar(int)']);
  assert.deepEqual(Object.keys(out.names), ['UExample::FirstCall']);
});

test('names: an unreadable PDB listing is an error, not an empty answer', async () => {
  const r = rows('UExample::FirstCall | 1 | 0x1234\n');
  await assert.rejects(extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: async () => { throw new Error('llvm-pdbutil exited with 1'); }, sections: () => SECTIONS }), /llvm-pdbutil exited/);
});

test('names: the multi parser reports the longest symbol count and sums unparsed records', () => {
  const p = createMultiParser([parseSymbol('UExample::FirstCall'), parseSymbol('UOther::FirstCall')]);
  for (const l of LINES) p.feed(l);
  const r = p.result();
  assert.equal(r.seen, 4);
  assert.equal(r.unparsed, 0);
  assert.deepEqual(r.byKey.map((x) => [x.key, x.matches.length]), [['UExample::FirstCall', 2], ['UOther::FirstCall', 1]]);
});

test('names: the command writes an empty report without opening anything when the file has no line for the CL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sen-'));
  const p = (n) => join(dir, n);
  writeFileSync(p('rows.txt'), '# nothing pinned\n');
  const run = (...a) => spawnSync(process.execPath, [TOOL, ...a], { encoding: 'utf8', windowsHide: true });
  const r = run('--rows', p('rows.txt'), '--cl', '131596', '--exe', p('no.exe'), '--pdb', p('no.pdb'), '--out', p('names.json'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(p('names.json'), 'utf8')), { schema: 1, cl: 131596, names: {}, unsupported: [] });
  assert.equal(run('--rows', p('rows.txt')).status, 1);
  writeFileSync(p('rows.txt'), 'bad\n');
  const bad = run('--rows', p('rows.txt'), '--cl', '1', '--exe', 'a', '--pdb', 'b', '--out', p('x.json'));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /rows\.txt:1: expected/);
});

// The eight keys of ci/server-extra-rows.txt that are not plain names, each with a recorded PDB public symbol (decorated name,
// dbghelp's text) at section 1 offset (rva - 0x1000).
const EIGHT = [
  ['FScriptMapHelper::FScriptMapHelper(FMapProperty,Map)', '??0FScriptMapHelper@@QEAA@PEBVFMapProperty@@PEBX@Z', 'public: __cdecl FScriptMapHelper::FScriptMapHelper(class FMapProperty const *,void const *)'],
  ['TSet<FGuid,DefaultKeyFuncs<FGuid,0>,FDefaultSetAllocator>::Remove', '?Remove@?$TSet@UFGuid@@U?$DefaultKeyFuncs@UFGuid@@$0A@@@VFDefaultSetAllocator@@@@QEAAXH@Z', 'public: void __cdecl TSet<struct FGuid,struct DefaultKeyFuncs<struct FGuid,0>,class FDefaultSetAllocator>::Remove(int)'],
  ...['UAuItemDataBaseSubsystem', 'UCrAISpawnRequestSubsystem', 'UCrMassPersistentIDSubsystem', 'UCrMassSaveSubsystem', 'UMassEnemyAiHandlerSubsystem', 'UMassEnemySpawnSubsystem'].map((c) => [
    `UWorld::GetSubsystem<${c}>`, `??$GetSubsystem@V${c}@@@UWorld@@QEBAPEAV${c}@@XZ`, `public: class ${c} * __cdecl UWorld::GetSubsystem<class ${c}>(void)const `]),
];
// Decoys: another instantiation, an outer scope, a longer template argument, another member of the TSet.
const DECOYS = [
  ['??$GetSubsystem@VUOther@@@UWorld@@QEBAPEAVUOther@@XZ', 'public: class UOther * __cdecl UWorld::GetSubsystem<class UOther>(void)const '],
  ['??$GetSubsystem@VUCrMassSaveSubsystem@@@UWorld@UOuter@@QEBAPEAVUCrMassSaveSubsystem@@XZ', 'public: class UCrMassSaveSubsystem * __cdecl UOuter::UWorld::GetSubsystem<class UCrMassSaveSubsystem>(void)const '],
  ['??$GetSubsystem@VUCrMassSaveSubsystemX@@@UWorld@@QEBAPEAVUCrMassSaveSubsystemX@@XZ', 'public: class UCrMassSaveSubsystemX * __cdecl UWorld::GetSubsystem<class UCrMassSaveSubsystemX>(void)const '],
  ['?RemoveAt@?$TSet@UFGuid@@U?$DefaultKeyFuncs@UFGuid@@$0A@@@VFDefaultSetAllocator@@@@QEAAXH@Z', 'public: void __cdecl TSet<struct FGuid,struct DefaultKeyFuncs<struct FGuid,0>,class FDefaultSetAllocator>::RemoveAt(int)'],
];
const eightPdb = () => {
  const lines = [];
  const text = new Map(DECOYS);
  EIGHT.forEach(([, d, u], i) => { lines.push(...rec(d, 1, 0x100 + i * 0x10)); text.set(d, u); });
  DECOYS.forEach(([d], i) => lines.push(...rec(d, 1, 0x800 + i * 0x10)));
  return { lines, undecorate: (names) => names.map((n) => text.get(n) ?? '') };
};
const rvaOf = (i) => 0x1100 + i * 0x10;
const hex8 = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');

test('names: each of the eight spellings is matched at its own rva and no decoy counts', async () => {
  const { lines, undecorate } = eightPdb();
  const r = rows(EIGHT.map(([k], i) => `${k} | 1 | 0x${rvaOf(i).toString(16)}`).join('\n'));
  const out = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(lines), sections: () => SECTIONS, undecorate });
  assert.deepEqual(out.unsupported, []);
  EIGHT.forEach(([k], i) => assert.deepEqual(out.names[k], [hex8(rvaOf(i))], k));
});

test('names: the eight keys are kept at the right rva, dropped at a wrong one', async () => {
  const { lines, undecorate } = eightPdb();
  const mk = (shift) => rows(EIGHT.map(([k], i) => `${k} | 1 | 0x${(rvaOf(i) + shift).toString(16)}`).join('\n'));
  const run = async (r) => planExtraRows(r, 1, { pdbNames: await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(lines), sections: () => SECTIONS, undecorate }) });
  const good = await run(mk(0));
  assert.equal(good.rows.length, 8);
  assert.equal(good.dropped.length, 0);
  const bad = await run(mk(0x4));
  assert.equal(bad.rows.length, 0);
  assert.equal(bad.dropped.length, 8);
  assert.match(bad.dropped[0].reason, /not at/);
});

test('names: plain keys still work beside the new spellings, and a held key is still refused', async () => {
  const { lines, undecorate } = eightPdb();
  const r = rows(`UExample::FirstCall | 1 | 0x1234\n${EIGHT[2][0]} | 1 | 0x${rvaOf(2).toString(16)}\n`);
  const names = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump([...LINES, ...lines]), sections: () => SECTIONS, undecorate });
  const plan = planExtraRows(r, 1, { pdbNames: names, held: new Set([EIGHT[2][0]]) });
  assert.deepEqual(plan.rows.map((x) => x.key), ['UExample::FirstCall']);
  assert.match(plan.dropped[0].reason, /held/);
});

test('names: a template the PDB lacks or dbghelp cannot read is not guessed', async () => {
  const r = rows('UWorld::GetSubsystem<UCrMassSaveSubsystem> | 1 | 0x1100\n');
  const none = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(LINES), sections: () => SECTIONS, undecorate: () => [] });
  assert.deepEqual(none.names, { 'UWorld::GetSubsystem<UCrMassSaveSubsystem>': [] });
  const lines = rec(EIGHT[5][1], 1, 0x100);
  await assert.rejects(extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(lines), sections: () => SECTIONS, undecorate: (n) => n.map(() => '') }), /could not undecorate any/);
  // One blank among good names only costs that candidate.
  const { lines: eight, undecorate } = eightPdb();
  const two = rows(`${EIGHT[2][0]} | 1 | 0x${rvaOf(2).toString(16)}\n${EIGHT[3][0]} | 1 | 0x${rvaOf(3).toString(16)}\n`);
  const out = await extraNames({ rows: two, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(eight), sections: () => SECTIONS, undecorate: (n) => undecorate(n).map((t) => (t.includes('UCrAISpawnRequestSubsystem') ? '' : t)) });
  assert.deepEqual(out.names[EIGHT[2][0]], [hex8(rvaOf(2))]);
  assert.deepEqual(out.names[EIGHT[3][0]], []);
});

test('names: a constructor key passes only for a constructor of that class', async () => {
  const r = rows(`${EIGHT[0][0]} | 1 | 0x1100\n`);
  const lines = [...rec('?FScriptMapHelper@@QEAAXXZ', 1, 0x100), ...rec('??0FScriptMapHelperX@@QEAA@XZ', 1, 0x200)];
  const out = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(lines), sections: () => SECTIONS, undecorate: () => [] });
  assert.deepEqual(out.names[EIGHT[0][0]], []);
  assert.equal(parseExtraKey('Foo::Bar(int)'), null);
  assert.equal(parseExtraKey('A::B(X)'), null);
});
