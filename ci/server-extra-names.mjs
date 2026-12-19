#!/usr/bin/env node
// server-extra-names.mjs: what the server PDB calls the keys of ci/server-extra-rows.txt, for ci/server-scan-rows.mjs.
// Only the lines of the build's own CL are looked up. With none, the PDB is not opened and the report is empty.
//
//   node ci/server-extra-names.mjs --rows <server-extra-rows.txt> --cl <CL> --exe <server exe> --pdb <server pdb> --out <server-extra-names.json>
//
// The report is { schema, cl, names: { key: ["0x<rva>", ...] }, unsupported: [key] }: for each key, the start address of every
// public code symbol of the PDB whose name is that qualified function (the same name match as ci/symbol-lookup.mjs, any overload).
// Three more spellings are looked up: a constructor with a label for its arguments (`A::A(Label,Label)`, the label is only a
// note, any constructor of the class at the pinned rva passes), a function template (`UWorld::GetSubsystem<UFoo>`) and a member of a
// class template (`TSet<A,B>::Remove`). A template is judged on its undecorated text from dbghelp, with class/struct/enum
// words and spaces ignored. A key of any other shape (operators, nested templates, other argument lists) goes to `unsupported`; the converter drops it.
// Exit 0: report written. Exit 1: the PDB or exe could not be read, or a usage error. Nothing is written then.

import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPublicsParser, findPdbutil, locate, matchKind, parseSymbol, readPublics, readSections, undecorate } from './symbol-lookup.mjs';
import { parseExtraRows } from './server-scan-rows.mjs';

const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');

// One pass over the PDB for many keys: every key has its own parser, every line goes to all of them.
export function createMultiParser(symbols) {
  const parsers = symbols.map((s) => ({ s, p: createPublicsParser(s.parts, s.match) }));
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

const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
const SEGMENT_RX = new RegExp(`^(${IDENT})(?:<([A-Za-z0-9_,<>:*&]+)>)?$`);
const CTOR_RX = new RegExp(`^(${IDENT}(?:::${IDENT})*)\\(([A-Za-z0-9_,]*)\\)$`);

// Splits at the '::' outside <...>; null when the brackets do not balance.
function splitScopes(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>' && --depth < 0) return null;
    else if (depth === 0 && text.startsWith('::', i)) { out.push(text.slice(from, i)); from = i + 2; i++; }
  }
  if (depth !== 0) return null;
  out.push(text.slice(from));
  return out;
}

// dbghelp's text for a template, and the key, with class/struct/enum/union words and the spaces around punctuation removed.
const normalize = (s) => s.replace(/\b(?:class|struct|enum|union)\s+/g, '').replace(/\s*([<>,*&()])\s*/g, '$1');

// The key as a function name in the undecorated text: at a word start, and followed by its argument list.
function namesFunction(undecorated, key) {
  const text = normalize(undecorated);
  for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
    if ((at === 0 || text[at - 1] === ' ') && text[at + key.length] === '(') return true;
  }
  return false;
}

// How the PDB is searched for a key: { text, parts, match(decorated) -> kind|null, accepts(decorated, undecorated) -> bool,
// undecorated: bool }, or null for a key of another shape. `match` picks the candidate public symbols; `accepts` decides each one.
export function parseExtraKey(key) {
  try {
    const { text, parts } = parseSymbol(key);
    return { text, parts, match: (d) => matchKind(d, parts), accepts: (d) => endsScopes(d, parts), undecorated: false };
  } catch { /* not a plain name */ }
  const ctor = CTOR_RX.exec(key);
  if (ctor) {
    const klass = ctor[1].split('::');
    const name = klass[klass.length - 1];
    if (klass.length < 2 || klass[klass.length - 2] !== name) return null;
    const scopes = klass.slice(0, -2).reverse().map((x) => `${x}@`).join('');
    const prefix = `??0${name}@${scopes}@`;
    return { text: key, parts: klass, match: (d) => (d.startsWith(prefix) ? 'function' : null), accepts: () => true, undecorated: false };
  }
  if (key.length > 200 || !key.includes('<')) return null;
  const segs = splitScopes(key);
  const seg = segs?.map((x) => SEGMENT_RX.exec(x));
  if (!seg || seg.some((x) => !x)) return null;
  const templated = seg.filter((x) => x[2] !== undefined).length;
  const last = seg[seg.length - 1];
  const prev = seg[seg.length - 2];
  let prefix;
  if (last[2] !== undefined && templated === 1) prefix = `??$${last[1]}@`;
  else if (last[2] === undefined && prev?.[2] !== undefined && templated === 1) prefix = `?${last[1]}@?$${prev[1]}@`;
  else return null;
  return { text: key, parts: segs, match: (d) => (d.startsWith(prefix) ? 'function' : null), accepts: (_d, u) => namesFunction(u, key), undecorated: true };
}

// io.readPublics(pdb, parser) runs the dump (injectable for tests); io.sections(exe) reads the exe's section table;
// io.undecorate(names) is dbghelp's text for decorated names (a template key is judged on it).
export async function extraNames({ rows, cl, exe, pdb }, io = {}) {
  const mine = rows.filter((r) => r.cl === Number(cl));
  const out = { schema: 1, cl: Number(cl), names: {}, unsupported: [] };
  const symbols = [];
  for (const key of [...new Set(mine.map((r) => r.key))]) {
    const s = parseExtraKey(key);
    if (s) symbols.push(s); else out.unsupported.push(key);
  }
  if (!symbols.length) return out;
  const parser = createMultiParser(symbols);
  await (io.readPublics ?? ((p, pr) => readPublics(findPdbutil(), p, null, { parser: pr })))(pdb, parser);
  const sections = (io.sections ?? readExeSections)(exe);
  const results = parser.result().byKey;
  const toJudge = [...new Set(results.flatMap((r) => (symbols.find((x) => x.text === r.key).undecorated ? r.matches.map((m) => m.decorated) : [])))];
  const declared = (io.undecorate ?? undecorate)(toJudge);
  if (declared.length !== toJudge.length) throw new Error('undecorating returned the wrong number of names');
  // One name dbghelp cannot read is not accepted (it can never match); every name blank means the tool is broken.
  const blanks = toJudge.filter((_, i) => !declared[i]);
  if (blanks.length && blanks.length === toJudge.length) throw new Error(`dbghelp could not undecorate any template match, such as ${blanks[0].slice(0, 120)}`);
  if (blanks.length) process.stderr.write(`server-extra-names: dbghelp could not undecorate ${blanks.length} of ${toJudge.length} template candidates; they are not matched\n`);
  const text = new Map(toJudge.map((d, i) => [d, declared[i]]));
  for (const r of results) {
    const s = symbols.find((x) => x.text === r.key);
    const at = r.matches.filter((m) => m.kind === 'function' && s.accepts(m.decorated, text.get(m.decorated))).map((m) => locate(sections, m.segment, m.offset, 0).rva);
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
    process.stdout.write(`server-extra-names: CL-${o.cl}: ${Object.keys(out.names).length} keys looked up, ${out.unsupported.length} of a shape it cannot look up\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`server-extra-names: ${e.message}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(await main(process.argv.slice(2)));
