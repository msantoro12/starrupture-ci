#!/usr/bin/env node
// server-extra-names.mjs: what the server PDB calls the keys of ci/server-extra-rows.txt, for ci/server-scan-rows.mjs.
// Only the lines of the build's own CL are looked up. With none, the PDB is not opened and the report is empty.
//
//   node ci/server-extra-names.mjs --rows <server-extra-rows.txt> --cl <CL> --exe <server exe> --pdb <server pdb> --out <server-extra-names.json>
//
// The report is { schema, cl, names: { key: ["0x<rva>", ...] }, unsupported: [key] }: for each key, the start address of every
// public code symbol of the PDB whose name is that qualified function (the same name match as ci/symbol-lookup.mjs, any overload).
// A key that is not a plain qualified name (templates, operators, argument lists) goes to `unsupported`; the converter drops it.
// Exit 0: report written. Exit 1: the PDB or exe could not be read, or a usage error. Nothing is written then.

import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicsParser, findPdbutil, locate, parseSymbol, readPublics, readSections } from './symbol-lookup.mjs';
import { parseExtraRows } from './server-scan-rows.mjs';

const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');

// One pass over the PDB for many keys: every key has its own parser, every line goes to all of them.
export function createMultiParser(symbols) {
  const parsers = symbols.map((s) => ({ s, p: createPublicsParser(s.parts) }));
  return {
    feed(line) { for (const { p } of parsers) p.feed(line); },
    result: () => {
      const rs = parsers.map(({ s, p }) => ({ key: s.text, ...p.result() }));
      return { seen: Math.max(0, ...rs.map((r) => r.seen)), unparsed: rs.reduce((n, r) => n + r.unparsed, 0), byKey: rs };
    },
  };
}

// matchKind only checks a prefix: Class::Name would also match Outer::Class::Name. A decorated name ends its scope list with
// a second '@', so the extra rows need that '@' right after the key's own scopes.
export function endsScopes(decorated, parts) {
  const name = parts[parts.length - 1];
  const scopes = parts.slice(0, -1).reverse();
  return decorated.startsWith(`?${name}@${scopes.map((x) => `${x}@`).join('')}@`);
}

// io.readPublics(pdb, parser) runs the dump (injectable for tests); io.sections(exe) reads the exe's section table.
export async function extraNames({ rows, cl, exe, pdb }, io = {}) {
  const mine = rows.filter((r) => r.cl === Number(cl));
  const out = { schema: 1, cl: Number(cl), names: {}, unsupported: [] };
  const symbols = [];
  for (const key of [...new Set(mine.map((r) => r.key))]) {
    try { symbols.push(parseSymbol(key)); } catch { out.unsupported.push(key); }
  }
  if (!symbols.length) return out;
  const parser = createMultiParser(symbols);
  await (io.readPublics ?? ((p, pr) => readPublics(findPdbutil(), p, null, { parser: pr })))(pdb, parser);
  const sections = (io.sections ?? readExeSections)(exe);
  for (const r of parser.result().byKey) {
    const parts = symbols.find((x) => x.text === r.key).parts;
    const at = r.matches.filter((m) => m.kind === 'function' && endsScopes(m.decorated, parts)).map((m) => locate(sections, m.segment, m.offset, 0).rva);
    out.names[r.key] = [...new Set(at)].sort((a, b) => a - b).map(hex);
  }
  return out;
}

function readExeSections(exe) {
  const fd = openSync(exe, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return readSections(buf.subarray(0, n));
  } finally { closeSync(fd); }
}

export async function main(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined) { process.stderr.write(`server-extra-names: bad argument ${argv[i]}\n`); return 1; }
    o[argv[i].slice(2)] = argv[i + 1];
  }
  if (!o.rows || !o.cl || !o.exe || !o.pdb || !o.out || !/^[0-9]+$/.test(o.cl)) {
    process.stderr.write('usage: server-extra-names.mjs --rows <server-extra-rows.txt> --cl <CL> --exe <server exe> --pdb <server pdb> --out <server-extra-names.json>\n');
    return 1;
  }
  try {
    const rows = parseExtraRows(readFileSync(o.rows, 'utf8'), o.rows);
    const out = await extraNames({ rows, cl: o.cl, exe: o.exe, pdb: o.pdb });
    writeFileSync(o.out, JSON.stringify(out, null, 2) + '\n');
    process.stdout.write(`server-extra-names: CL-${o.cl}: ${Object.keys(out.names).length} keys looked up, ${out.unsupported.length} not plain names\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`server-extra-names: ${e.message}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(await main(process.argv.slice(2)));
