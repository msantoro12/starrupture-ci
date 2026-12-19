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
import { parseExtraRows } from './server-scan-rows.mjs';
import { createMultiParser, extraNames } from './server-extra-names.mjs';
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
  const r = rows('TBox<int>::Add | 1 | 0x10\nFWeak::operator=(FObjectPtr) | 1 | 0x20\nUExample::FirstCall | 1 | 0x1234\n');
  const out = await extraNames({ rows: r, cl: 1, exe: 'x', pdb: 'y' }, { readPublics: dump(LINES), sections: () => SECTIONS });
  assert.deepEqual(out.unsupported, ['TBox<int>::Add', 'FWeak::operator=(FObjectPtr)']);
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
