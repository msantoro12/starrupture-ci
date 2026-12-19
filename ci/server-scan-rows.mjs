#!/usr/bin/env node
// server-scan-rows.mjs: the function and global rows of a new server build, from the loader's own
// server scanner. `sr-aobscan-server.exe <server exe> --json` reports every address the loader looks
// up (about fifty rows); a server file carries only the keys of ci/server-function-keys.txt. This
// turns the report into the scan rows `map-mode.mjs server --scan` writes into the server header.
//
//   node ci/server-scan-rows.mjs <server-scan.json> --result <server-result.json> --keys <server-function-keys.txt>
//        --out <server-scan-rows.json> [--summary <markdown file>] [--name-check <file>]
//   node ci/server-scan-rows.mjs live-check <name check file>     (exit 2 unless every OK row was name checked)
//
// Name check: a scanner that has it gives each row `viaCall` (the address was reached by following a call
// site) and `nameMatch` (true: the exe's PDB has the key's qualified name at exactly that rva; false: it
// does not; null: no PDB, an unreadable one, or not a function row). A row with nameMatch false gets no row,
// and a viaCall row gets one only with nameMatch true. A dropped key is a key with no row like any other.
// One exception, ci/server-name-aliases.txt: a key the scanner cannot spell as the PDB does (the scanner prints no
// symbol name and has no alias table) is kept on nameMatch false only for a build and an address a reviewer pinned there.
// ci/server-extra-rows.txt adds address-only function rows for keys the scanner does not look up: see planExtraRows.
// A scanner without the fields drops nothing, but its rows are not published live: --name-check records
// the listed OK rows that lack them, and live-check refuses that record.
//
// It refuses (exit 2, nothing written) a report that is not the server's, one made from another exe
// than the one server-result.json describes (CL, PE stamp and image size must all match), a listed
// key found twice, and an OK row with no address. A listed key whose row is not OK (MISSING,
// AMBIGUOUS, WRONGKIND, BADREQUEST) or whose kind is not one a server file takes gets no row and is
// listed in the summary: the required-rows check in sr-server-check.yml decides whether that stops
// the build. Rows of keys outside the list are left out (`skipped`).

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { kindOf, numberOf } from './map-mode.mjs';
import { EXIT_ERROR, EXIT_OK, KIND, MapError, SERVER_SCOPED_KEY, isGlobalKind, parseHeld, parseKeys } from './version-map.mjs';

const hex8 = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');
const hex = (n) => '0x' + n.toString(16).toUpperCase();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The scan report's exe against the result of the exe read from the install: the same exe, or no rows.
function checkExe(scan, result) {
  if (scan?.target !== 'server') {
    throw new MapError(`the scan report is not the server's (target ${JSON.stringify(scan?.target)}, wanted "server"): it was made by a scanner without the Server Release rows`);
  }
  const exe = scan.exe ?? {};
  const want = {
    cl: numberOf(result?.cl, 'server-result.json cl', { lo: 1 }),
    imageStamp: numberOf(result?.imageStamp, 'server-result.json imageStamp', { lo: 1 }),
    imageSize: numberOf(result?.imageSize, 'server-result.json imageSize', { lo: 1 }),
  };
  const got = {
    cl: numberOf(exe.cl, 'the scan report exe.cl', { lo: 1 }),
    imageStamp: numberOf(exe.imageStamp, 'the scan report exe.imageStamp', { lo: 1 }),
    imageSize: numberOf(exe.imageSize, 'the scan report exe.imageSize', { lo: 1 }),
  };
  const same = want.cl === got.cl && want.imageStamp === got.imageStamp && want.imageSize === got.imageSize;
  if (!same) {
    const show = (x) => `CL-${x.cl}, stamp ${hex8(x.imageStamp)}, size ${hex8(x.imageSize)}`;
    throw new MapError(`the scan report is for another exe than the server being checked (report: ${show(got)}; server: ${show(want)})`);
  }
}

// ci/server-name-aliases.txt: `<key> | <CL> | <rva>` lines, '#' comments and blank lines skipped. Each line says: on that
// CL the PDB names the function at that rva as the key's real function, though the scanner's spelling check says no.
// Returns Map(key -> Map(CL -> rva)).
export function parseNameAliases(text, where = 'aliases') {
  const out = new Map();
  for (const { key, cl, rva, at } of pinLines(text, where)) {
    const byCl = out.get(key) ?? new Map();
    if (byCl.has(cl)) throw new MapError(`${at}: ${key} is pinned twice for CL-${cl}`);
    byCl.set(cl, rva);
    out.set(key, byCl);
  }
  return out;
}

// The `<key> | <CL> | <rva>` lines of a pin file, in order: [{ key, cl, rva, at }]. '#' comments and blank lines are skipped.
function pinLines(text, where) {
  const out = [];
  text.replace(/\r\n/g, '\n').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = `${where}:${i + 1}`;
    const parts = line.split('|').map((p) => p.trim());
    if (parts.length !== 3 || !parts[0] || !/^[0-9]+$/.test(parts[1]) || !/^0x[0-9A-Fa-f]+$/.test(parts[2])) {
      throw new MapError(`${at}: expected "<key> | <CL> | <rva as 0x hex>"`);
    }
    const [key, cl, rva] = [parts[0], Number(parts[1]), Number(parts[2])];
    if (!Number.isSafeInteger(cl) || cl < 1 || !Number.isSafeInteger(rva) || rva < 1) throw new MapError(`${at}: CL and rva must be positive numbers`);
    out.push({ key, cl, rva, at });
  });
  return out;
}

// ci/server-extra-rows.txt: the same `<key> | <CL> | <rva>` lines. Each line asks for one address-only function row of a key
// no scan makes, on that one CL. Returns [{ key, cl, rva, at }]; a key given twice for one CL is refused.
export function parseExtraRows(text, where = 'extra rows') {
  const rows = pinLines(text, where);
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(`${r.key}\n${r.cl}`)) throw new MapError(`${r.at}: ${r.key} is listed twice for CL-${r.cl}`);
    seen.add(`${r.key}\n${r.cl}`);
  }
  return rows;
}

// The extra rows of this build that may be published. A line for another CL is ignored (a row never carries to another
// build). A line is dropped, with the reason, when its key is held (ci/held-keys.txt, server), is a key of ci/server-function-keys.txt, when the scan already made a
// row for the key, or when the PDB name report does not show the key at exactly that rva. The report (see
// ci/server-extra-names.mjs) is { cl, names: { key: [rva, ...] }, unsupported: [key] }; none given means nothing can be checked, so
// every line for this CL is dropped. Returns { rows: [{ key, kind, fp, rva }], dropped: [{ key, rva, reason }], ignored: [{ key, cl }] }.
export function planExtraRows(extra, cl, { held = new Set(), scanKeys = new Set(), functionKeys = new Set(), pdbNames = null } = {}) {
  const out = { rows: [], dropped: [], ignored: [] };
  if (pdbNames) {
    if (Number(pdbNames.cl) !== Number(cl)) throw new MapError(`the PDB name report is for CL-${pdbNames.cl}, the server is CL-${cl}`);
    if (typeof pdbNames.names !== 'object' || pdbNames.names === null || Array.isArray(pdbNames.names)) throw new MapError('the PDB name report has no names object');
  }
  for (const e of extra) {
    if (e.cl !== Number(cl)) { out.ignored.push({ key: e.key, cl: e.cl }); continue; }
    const drop = (reason) => out.dropped.push({ key: e.key, rva: e.rva, reason });
    if (held.has(e.key)) { drop('the key is held in ci/held-keys.txt'); continue; }
    if (scanKeys.has(e.key)) { drop('the scan already made a row for this key'); continue; }
    if (functionKeys.has(e.key)) { drop('the key is in ci/server-function-keys.txt: the scan makes its row, a pin cannot replace it'); continue; }
    if (!pdbNames) { drop('no PDB name report was given, so the address cannot be checked'); continue; }
    if ((pdbNames.unsupported ?? []).includes(e.key)) { drop('the key is of a shape the PDB check cannot look up (not a qualified function name, constructor or template)'); continue; }
    const at = pdbNames.names[e.key];
    if (!Array.isArray(at) || at.length === 0) { drop('the PDB has no function with this name'); continue; }
    if (!at.some((v) => Number(v) === e.rva)) { drop(`the PDB names it at ${at.slice(0, 5).join(', ')}, not at ${hex(e.rva)}`); continue; }
    out.rows.push({ key: e.key, kind: KIND.FUNCTION_START, fp: 0, rva: e.rva });
  }
  out.rows.sort((a, b) => cmp(a.key, b.key));
  return out;
}

// A row the scanner's spelling check refuses is kept only when its key is pinned for this build and everything
// the report shows agrees with the pin: one match, not reached through a call site, and both the row's address
// and the start of the PDB symbol holding it are the pinned rva.
const isAddress = (v, want) => typeof v === 'string' && /^0x[0-9A-Fa-f]+$/.test(v) && Number(v) === want;
function pinHolds(r, pin) {
  return pin !== undefined && r.matches === 1 && r.viaCall === false && isAddress(r.rva, pin) && isAddress(r.symbolRva, pin);
}

// Why a row fails the name check, or null. A field of another type is refused: it cannot be judged.
// pin: the rva ci/server-name-aliases.txt gives this key on this build, or undefined.
function nameDrop(r, pin) {
  if (r.viaCall !== undefined && typeof r.viaCall !== 'boolean') throw new MapError(`${r.key}: viaCall must be true or false`);
  if (![undefined, null, true, false].includes(r.nameMatch)) throw new MapError(`${r.key}: nameMatch must be true, false or null`);
  if (r.nameMatch === false) return pinHolds(r, pin) ? null : "dropped: the PDB does not have the key's name at this address";
  if (r.viaCall === true && r.nameMatch !== true) return 'dropped: reached through a call site and no PDB name confirms it';
  return null;
}

// Returns { rows: [{ key, kind, fp, rva }] by key, notOk: [{ key, result, matches, required, reason }], skipped: [key],
// unchecked: [listed OK key without both name check fields], nameChecked: there are listed OK rows and none is unchecked,
// aliased: [{ key, rva }] rows kept on nameMatch false by a pin, extra: { kept: [key], dropped: [{ key, rva, reason }], ignored: [{ key, cl }] }
// for the rows of ci/server-extra-rows.txt (planExtraRows) }.
// result: the parsed server-result.json; functionKeys: the Set of the `function` keys of ci/server-function-keys.txt;
// nameAliases: parseNameAliases of ci/server-name-aliases.txt (none when absent); extraRows: parseExtraRows of ci/server-extra-rows.txt;
// held: the Set of the server's held keys (ci/held-keys.txt); pdbNames: the parsed PDB name report for the extra rows.
export function convertServerScan(scan, result, { functionKeys, nameAliases = new Map(), extraRows = [], held = new Set(), pdbNames = null }) {
  checkExe(scan, result);
  if (!Array.isArray(scan.patterns)) throw new MapError('the scan report has no patterns array');
  const out = { rows: [], notOk: [], skipped: [], unchecked: [], nameChecked: false, aliased: [] };
  let judged = 0;
  const seen = new Set();
  for (const r of scan.patterns) {
    if (typeof r?.key !== 'string' || !r.key) continue;
    if (!functionKeys.has(r.key)) { out.skipped.push(r.key); continue; }
    if (seen.has(r.key)) throw new MapError(`${r.key}: the scan report has two rows for this key`);
    seen.add(r.key);
    const notOk = (reason) => out.notOk.push({ key: r.key, result: r.result, matches: r.matches, required: r.required === true, reason });
    if (r.result !== 'OK') { notOk(`the scan result is ${r.result}`); continue; }
    judged++;
    if (r.viaCall === undefined || r.nameMatch === undefined) out.unchecked.push(r.key);
    const pin = nameAliases.get(r.key)?.get(Number(result.cl));
    const drop = nameDrop(r, pin);
    if (drop) { notOk(drop); continue; }
    const kind = kindOf(r.kind);
    // The same rule as the server header: global keys are function starts and data, the one scoped key is kind "any".
    if (!(isGlobalKind(kind) || (r.key === SERVER_SCOPED_KEY && kind === KIND.ANY))) { notOk(`kind ${r.kind} is not one a server file takes`); continue; }
    const rva = numberOf(r.rva, `${r.key}: rva`, { lo: 1 });
    const fp = numberOf(r.fp, `${r.key}: fp`);
    if (isGlobalKind(kind) && fp !== 0) throw new MapError(`${r.key}: a global row has fp 0, the scan report gives ${hex8(fp)}`);
    if (!isGlobalKind(kind) && fp === 0) throw new MapError(`${r.key}: the scoped row has no fp in the scan report`);
    out.rows.push({ key: r.key, kind, fp, rva });
    if (r.nameMatch === false) out.aliased.push({ key: r.key, rva });
  }
  out.rows.sort((a, b) => cmp(a.key, b.key));
  out.notOk.sort((a, b) => cmp(a.key, b.key));
  out.skipped.sort(cmp);
  out.unchecked.sort(cmp);
  out.aliased.sort((a, b) => cmp(a.key, b.key));
  out.nameChecked = judged > 0 && out.unchecked.length === 0;
  // The pinned extra rows: address-only, only for this build, only where the PDB agrees. They are not scan rows, so they
  // take no part in the name check record above.
  const extra = planExtraRows(extraRows, result.cl, { held, scanKeys: new Set(out.rows.map((r) => r.key)), functionKeys, pdbNames });
  out.rows.push(...extra.rows);
  out.rows.sort((a, b) => cmp(a.key, b.key));
  out.extra = { kept: extra.rows.map((r) => r.key), dropped: extra.dropped, ignored: extra.ignored };
  return out;
}

// The scan rows `map-mode.mjs server --scan` reads.
export const scanRowsFile = (rows) => ({
  patterns: rows.map((r) => ({ key: r.key, kind: r.kind, result: 'OK', fp: hex8(r.fp), rva: hex(r.rva) })),
});

// The job summary block: how many rows were made, and every listed key that was not.
export function summaryOf(conv, cl) {
  const lines = ['### Server scan rows', '', `- CL-${cl}: ${conv.rows.length} function and global rows from the scan; ${conv.skipped.length} other scan rows are not server file keys`];
  for (const a of conv.aliased) lines.push(`- row kept by ci/server-name-aliases.txt: ${a.key} (the scanner's spelling check says no; ${hex(a.rva)} is the address pinned for CL-${cl})`);
  for (const n of conv.notOk) lines.push(`- no row: ${n.key} (${n.reason}${n.matches !== undefined ? `, ${n.matches} matches` : ''})`);
  const x = conv.extra;
  if (x && (x.kept.length || x.dropped.length || x.ignored.length)) {
    lines.push(`- ci/server-extra-rows.txt for CL-${cl}: ${x.kept.length} address-only rows kept (the PDB names each key at its pinned address), ${x.dropped.length} dropped, ${x.ignored.length} lines for other builds ignored`);
    for (const k of x.kept) lines.push(`- extra row kept: ${k}`);
    for (const d of x.dropped) lines.push(`- extra row DROPPED, not published: ${d.key} at ${hex(d.rva)} (${d.reason})`);
  }
  return lines.join('\n') + '\n';
}

// A live publish takes only rows the scanner name checked. Returns why not, or null.
export function liveRefusal(check) {
  if (check?.nameChecked === true) return null;
  const keys = Array.isArray(check?.unchecked) && check.unchecked.length ? ` (no viaCall or nameMatch: ${check.unchecked.join(', ')})` : '';
  return `the server scan rows were not name checked${keys}; a live publish needs a scanner that checks names`;
}

function liveCheck(file) {
  let why;
  try {
    why = liveRefusal(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    why = `the name check record cannot be read: ${e.message}`;
  }
  if (!why) return EXIT_OK;
  process.stdout.write(`::error::${why}\n`);
  return EXIT_ERROR;
}

export function main(argv) {
  const [file, ...rest] = argv;
  if (file === 'live-check' && rest.length === 1) return liveCheck(rest[0]);
  const o = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) { process.stderr.write(`server-scan-rows: bad argument ${rest[i]}\n`); return EXIT_ERROR; }
    o[rest[i].slice(2)] = rest[i + 1];
  }
  if (!file || file.startsWith('--') || !o.result || !o.keys || !o.out) {
    process.stderr.write('usage: server-scan-rows.mjs <server-scan.json> --result <server-result.json> --keys <server-function-keys.txt> --out <rows.json> [--summary <file>] [--name-check <file>] [--aliases <server-name-aliases.txt>] [--extra-rows <server-extra-rows.txt> --held <held-keys.txt> [--extra-names <server-extra-names.json>]]\n       server-scan-rows.mjs live-check <name check file>\n');
    return EXIT_ERROR;
  }
  const json = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, ''));
  try {
    const result = json(o.result);
    const nameAliases = o.aliases ? parseNameAliases(readFileSync(o.aliases, 'utf8'), o.aliases) : new Map();
    // Extra rows are read only with the held list beside them: a key held for the server must never reach the file.
    if (o['extra-rows'] && !o.held) throw new MapError('--extra-rows needs --held <held-keys.txt>');
    if (o['extra-names'] && !o['extra-rows']) throw new MapError('--extra-names needs --extra-rows');
    const extraRows = o['extra-rows'] ? parseExtraRows(readFileSync(o['extra-rows'], 'utf8'), o['extra-rows']) : [];
    const held = o.held ? parseHeld(readFileSync(o.held, 'utf8'), o.held).server : new Set();
    const pdbNames = o['extra-names'] ? json(o['extra-names']) : null;
    const conv = convertServerScan(json(file), result, { functionKeys: parseKeys(readFileSync(o.keys, 'utf8'), o.keys).functions, nameAliases, extraRows, held, pdbNames });
    writeFileSync(o.out, JSON.stringify(scanRowsFile(conv.rows), null, 2) + '\n');
    if (o['name-check']) writeFileSync(o['name-check'], JSON.stringify({ nameChecked: conv.nameChecked, unchecked: conv.unchecked }) + '\n');
    const md = summaryOf(conv, result.cl);
    if (o.summary) writeFileSync(o.summary, md);
    process.stdout.write(md.replace(/^### .*\n\n/, ''));
    for (const d of conv.extra.dropped) process.stdout.write(`::warning title=Server extra row dropped::${d.key} at ${hex(d.rva)} is not published: ${d.reason}\n`);
    return EXIT_OK;
  } catch (e) {
    if (!(e instanceof MapError) && !(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e;
    process.stderr.write(`server-scan-rows: ${e.message}\n`);
    return EXIT_ERROR;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(main(process.argv.slice(2)));
