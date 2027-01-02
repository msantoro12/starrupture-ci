#!/usr/bin/env node
// The reference layout of the public build, kept per CL as a release asset.
//
//   node ci/layout-store.mjs record --out <record.json> --result <result.json> --scanner <scanner.json> --layout <layout-target.json>
//        --run <run id> --sha <workflow sha> [--at <time>] [--existing <record.json> --release <release.json>]
//   node ci/layout-store.mjs stored --release <release.json> --dir <downloaded assets> --buildid <live build id> --checked <checked build id or "">
//   node ci/layout-store.mjs reference <header> --record <record.json> --release <release.json> --cl <target CL> --sha256 <target exe sha256>
//        --native-keys <native-keys.txt> --layout-keys <list> --out <layout report> [--published <dir>] [--sdk-tables <dir>]
//        [--sdk-differences <file>]
//
// Field rows record where a reflected key moved between the build the plugins
// were built for and the new build. A non-public check downloads the public
// build to compare with; a public check has no older build to download, because
// Steam stops serving it once public moves. So every public check stores the
// layout it scanned, one asset `layout-CL-<CL>.json` of the `vmap-layouts`
// release, and the next public update reads the one for the header's builtCL.
//
// record  Builds the asset from the check's own files. It refuses a build that is
//         not an installed public build. With --existing (the asset already stored
//         for the same CL, and --release, the release object that lists it) it keeps
//         the older keys and adds the new ones; another exe for a stored CL is
//         refused, so a CL is never overwritten, and so is a stored asset an Actions
//         job did not upload, so a hand-made one is not carried into a trusted one.
//         A stored key with another result is refused too, except where the scanner
//         now measures more (see remeasured), and the new entry replaces it.
//         When the result equals the stored asset it writes nothing (exit 0).
// stored  For a check that left no layout: prints the asset that already holds the layout of --buildid, the build
//         Steam serves now. Exit 3 says why none counts: another build was checked, no trusted stored record has
//         that build id, or an asset could not be read, so it cannot be told.
// reference
//         Checks a stored record against the header and writes it as a layout
//         report for field-rows --base. Exit 3 prints the first thing that is
//         wrong and writes nothing; the caller then runs field-rows with
//         --base-missing so the run holds with that reason. --published names a
//         directory with the published version map (version-map-client.v1.txt) and the
//         JSON of the release that lists it (release.json): the record is also checked
//         against that file's field rows for the built CL. If the file is missing,
//         unreadable, not the bot's upload or has no rows for that CL, one line says the
//         wider check was skipped and the header's rows still check the record.
//         --sdk-tables names a directory with the layout tables the check generated from the Game SDK
//         (table-*.h) and sdk-header.txt, the head of the SDK's Client/SDK.hpp. When the SDK was dumped for
//         the record's CL, the record is also checked against the tables' rows (every used member, not only
//         those with a header or published row). Without the directory, with tables for another build or
//         with unreadable ones, one line says the check was skipped; it never refuses for missing evidence.
//         A difference refuses the record while SDK_TABLE_CHECK is 'enforcing'; in 'report-only' mode it is
//         a `report only: this would hold once the check is enforcing: ...` line and the record is accepted.
//         Either way, a difference on a key that only key-source tables (table-ks-*.h) ask for is a
//         `key source only: ...` warning line and never refuses. A key that a released plugin's table (table-<name>.h) or
//         the loader also asks for stays strict. The loader's keys come from loader-keys.txt in the same directory (names
//         only, never compared); every key named in --native-keys (ci/native-keys.txt) is strict too, also by name only.
//         A plugin that is not built here has no table at all, so it is covered by its lines in that file.
//         Without loader-keys.txt every key is strict, and a difference says so.
//         --sdk-differences names a list of known differences (ci/sdk-table-differences.txt, see parseDifferences):
//         a difference it names exactly (build or *, key, field, both values) does not refuse the record and is
//         printed as a note. Without the option nothing is excused.
//
// A record is accepted only when ALL hold: it is the layout of the CL the header
// was built for; its build id, image stamp and image size are those of the
// header's build row for that CL; when the new build has the same CL, the exe
// sha256 is the same; the release asset was uploaded by the Actions bot (an
// Actions job of this repository, with its token: a hand upload does not count);
// it has an entry for the reflected keys now listed, up to the limit given at MISSING_FLOOR; and its offsets, sizes and masks agree with the
// header's own field rows for that CL (crossCheck), with the published version map's when it is usable, and with the SDK tables' when they describe that CL. The uploader is what
// the release API reports, so any job of this repository that holds
// contents: write could upload as the bot: only people who can push a workflow to
// this repository can do that, and they can change main as well.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ParseError } from './layout-diff.mjs';
import { REFLECTED_SIZE_KEYS, keysFromCheck, readLayoutKeys } from './field-rows.mjs';
import { inNoPdb, parseHeader, parseLayoutReport } from './layout-table.mjs';
import { numberOf } from './map-mode.mjs';
import { EXIT_ERROR, EXIT_OK, EXIT_VIOLATION, MapError, buildMismatch, parse, parseFeed } from './version-map.mjs';

export const SCHEMA = 1;
export const RELEASE = 'vmap-layouts';
export const UPLOADER = { login: 'github-actions[bot]', type: 'Bot' };
export const PUBLISHED = { release: 'vmap-feed', asset: 'version-map-client.v1.txt' };

export const assetName = (cl) => `layout-CL-${cl}.json`;

const SHA256 = /^[0-9a-f]{64}$/;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const json = (text, what) => {
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new MapError(`${what}: not JSON (${e.message})`); }
};

// The same build: CL, exe hash, Steam build id, image stamp and size.
const IDENTITY = ['cl', 'buildid', 'exeSha256', 'imageStamp', 'imageSize'];

// The record for the public build a check scanned, or why there is none.
// existing: { text, release } when an asset for this CL is already stored (its text, and the release object that lists it).
export function buildRecord({ result, scanner, layoutText, run, workflowSha, at, existing = null }) {
  const exe = result?.checks?.exe;
  const dl = result?.download;
  if (!exe || !dl) throw new MapError('result.json has no exe check or download section');
  if (dl.betaKey !== 'public' || dl.installed !== true) throw new MapError(`only an installed public build is stored (branch ${JSON.stringify(dl.betaKey)}, installed ${dl.installed})`);
  if (!/^\d+$/.test(String(dl.buildid ?? ''))) throw new MapError(`the download has no Steam build id (${JSON.stringify(dl.buildid)})`);
  const sha = String(exe.sha256 ?? '').toLowerCase();
  if (!SHA256.test(sha)) throw new MapError('result.json has no exe sha256');
  const cl = numberOf(exe.cl, 'exe.cl', { lo: 1 });
  const se = scanner?.exe;
  if (!se) throw new MapError('scanner.json has no exe section');
  if (numberOf(se.cl, 'scanner exe.cl', { lo: 1 }) !== cl) throw new MapError(`the scanner measured CL-${se.cl}, the exe check says CL-${cl}`);
  const keys = parseLayoutReport(layoutText, 'the target layout report');
  if (!keys.length) throw new MapError('the target layout report has no keys');
  const record = {
    schema: SCHEMA,
    cl,
    buildid: String(dl.buildid),
    branch: 'public',
    productVersion: String(exe.productVersion ?? ''),
    exeSha256: sha,
    imageStamp: numberOf(se.imageStamp, 'exe.imageStamp'),
    imageSize: numberOf(se.imageSize, 'exe.imageSize', { lo: 1 }),
    run: Number(run),
    workflowSha: String(workflowSha),
    at: String(at),
    keys: [...keys].sort((a, b) => cmp(a.key, b.key)),
  };
  if (!existing) return record;
  checkAsset(existing.release, cl, existing.text);
  const old = readRecord(existing.text, 'the stored record');
  for (const f of IDENTITY) {
    if (old[f] !== record[f]) throw new MapError(`CL-${cl} is already stored for another exe (${f}: stored ${old[f]}, measured ${record[f]}); nothing is overwritten`);
  }
  const merged = new Map(old.keys.map((k) => [k.key, k]));
  for (const k of record.keys) {
    const had = merged.get(k.key);
    if (had && !sameEntry(had, k) && !remeasured(had, k)) throw new MapError(`CL-${cl} is already stored with another result for ${k.key}; nothing is overwritten`);
    // A measurement without parmsEnd does not lose a stored one.
    merged.set(k.key, had?.parmsEnd !== undefined && k.parmsEnd === undefined ? { ...k, parmsEnd: had.parmsEnd } : k);
  }
  return { ...record, keys: [...merged.values()].sort((a, b) => cmp(a.key, b.key)) };
}

const ENTRY = ['key', 'result', 'offset', 'size', 'boolMask'];
const sameEntry = (a, b) => ENTRY.every((f) => a[f] === b[f]);

// A stored entry the same exe may now measure differently: one that could not be read before, and a key in
// REFLECTED_SIZE_KEYS stored with the SIMD register's size (0x20) and now sized from reflection (0x18).
const remeasured = (had, k) => k.result === 'OK' && (had.result !== 'OK'
  || (REFLECTED_SIZE_KEYS.has(k.key) && had.size === 0x20 && k.size === 0x18 && had.offset === k.offset && had.boolMask === k.boolMask));

// True when two records describe the same build with the same keys and values (run, sha and time are information only).
export function sameLayout(a, b) {
  return IDENTITY.every((f) => a[f] === b[f]) && a.keys.length === b.keys.length && a.keys.every((k, i) => sameEntry(k, b.keys[i]) && k.parmsEnd === b.keys[i].parmsEnd);
}

// The release asset for `cl`, or a MapError naming why it is not trusted: it must be listed, uploaded by the
// Actions bot, and be the file in hand (same size).
export function checkAsset(release, cl, text) {
  return trustedAsset(release, RELEASE, assetName(cl), text);
}

function trustedAsset(release, releaseName, name, text) {
  const asset = (release?.assets ?? []).find((a) => a?.name === name);
  if (!asset) throw new MapError(`release ${releaseName} lists no ${name}`);
  if (asset.uploader?.login !== UPLOADER.login || asset.uploader?.type !== UPLOADER.type) {
    throw new MapError(`${name} was uploaded by ${asset.uploader?.login ?? 'unknown'} (${asset.uploader?.type ?? 'unknown'}), not by an Actions job of this repository (${UPLOADER.login}); it is not trusted`);
  }
  if (asset.size !== Buffer.byteLength(text)) throw new MapError(`${name} is not the asset the release lists (size ${Buffer.byteLength(text)}, listed ${asset.size})`);
  return asset;
}

// The name of the stored asset that holds the layout of the public build `buildid`, or a MapError saying why none
// counts. `textOf` gives a downloaded asset's text. `checked` is the build the check scanned, '' when it named none.
export function storedBuild({ release, textOf, buildid, checked }) {
  if (!/^\d+$/.test(buildid)) throw new MapError(`Whether this build's layout is already stored could not be established: ${JSON.stringify(buildid)} is not a build id`);
  if (checked && checked !== buildid) throw new MapError(`This check scanned build ${checked}, but Steam now serves build ${buildid} on public`);
  const unread = [];
  for (const { name } of release?.assets ?? []) {
    const cl = /^layout-CL-(\d+)\.json$/.exec(name ?? '')?.[1];
    if (!cl) continue;
    try {
      const text = textOf(name);
      trustedAsset(release, RELEASE, name, text);
      const record = readRecord(text, name);
      if (record.buildid === buildid && record.cl === Number(cl) && record.branch === 'public') return name;
    } catch (e) {
      unread.push(e.message);
    }
  }
  if (unread.length) throw new MapError(`Whether build ${buildid} is already stored could not be established: ${unread.join('; ')}`);
  throw new MapError(`No layout of build ${buildid}, which Steam serves on public now, is stored`);
}

// A stored record, shape-checked. `what` names it in the message.
export function readRecord(text, what = 'the stored layout') {
  const doc = json(text, what);
  if (!doc || doc.schema !== SCHEMA) throw new MapError(`${what}: not a layout record of schema ${SCHEMA}`);
  const out = { ...doc };
  out.cl = numberOf(doc.cl, `${what}: cl`, { lo: 1 });
  if (!/^\d+$/.test(String(doc.buildid ?? ''))) throw new MapError(`${what}: no Steam build id`);
  out.buildid = String(doc.buildid);
  if (!SHA256.test(String(doc.exeSha256 ?? ''))) throw new MapError(`${what}: no exe sha256`);
  out.imageStamp = numberOf(doc.imageStamp, `${what}: imageStamp`);
  out.imageSize = numberOf(doc.imageSize, `${what}: imageSize`, { lo: 1 });
  try { out.keys = parseLayoutReport(JSON.stringify({ keys: doc.keys }), what); } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    throw new MapError(e.message);
  }
  return out;
}

const hex = (n) => (Number.isInteger(n) ? `0x${n.toString(16)}` : String(n));

// The header's field rows for the CL it was built for are an independent source for the record's values.
// Every key that has both must agree on offset, size and mask. A class key is a struct size (offset 0,
// mask 0), and a params struct's row may hold its parmsEnd instead;
// a key in REFLECTED_SIZE_KEYS holds the built size in the header and may hold the PDB's register size in
// the record, so its size is not compared. A header key the record lacks, and a renamed member (the record
// looks keys up by name, so it cannot hold the renamed one), is skipped, but a pass that compared under half
// of the header's rows proves nothing and is refused too.
// `source` names where the rows come from ('header' or 'version map').
// A row may say `isClass` (a class name can hold '::') and `size: null` (the source does not know the size).
// `excused` is { list, notes } (see parseDifferences): a key whose every difference is one the list names
// for this build (or `*`, any build), with the same two values, is not counted as wrong and adds a note to `notes` instead.
// A row may say `keySource` (the names of the key-source tables that are the only ones asking for the key). With `warned`
// (an array), a difference on such a row is pushed there instead of counting as wrong; without it every row is strict.
// `listMissing` on such a row (the loader's key list was absent) keeps it strict and says why in its line.
// Returns the number of keys compared.
function crossCheck(rows, built, record, source = 'header', excused = null, warned = null) {
  const by = new Map(record.keys.map((k) => [k.key, k]));
  const bad = [];
  let compared = 0;
  for (const r of rows) {
    const k = by.get(r.key);
    if (!k) continue;
    compared++;
    const cls = r.isClass ?? !r.key.includes('::');
    const sz = REFLECTED_SIZE_KEYS.has(r.key) || r.size === null;
    const size = cls && k.parmsEnd > 0 && r.size === k.parmsEnd ? k.parmsEnd : k.size;
    const rec = { offset: cls ? 0 : k.offset, size, mask: cls ? 0 : (k.boolMask ?? 0) };
    const diff = k.result !== 'OK' || rec.offset !== r.offset || rec.mask !== r.mask || (!sz && rec.size !== r.size);
    if (diff && excused && k.result === 'OK') {
      const found = [['offset', rec.offset, r.offset], ['size', rec.size, r.size], ['mask', rec.mask, r.mask]].filter(([f, have, want]) => have !== want && !(f === 'size' && sz));
      const reasons = found.map(([f, have, want]) => excused.list.reasonFor(built, r.key, f, have, want));
      if (found.length && reasons.every((x) => x !== null)) {
        found.forEach(([f, have, want], i) => excused.notes.push(`${r.key}: the ${f} is ${hex(have)} in the stored layout and ${hex(want)} in the ${source}, a known difference (${reasons[i]})`));
        continue;
      }
    }
    if (diff) {
      const show = (v) => `${hex(v.offset)}/${hex(v.size)}/${hex(v.mask)}`;
      const line = `${r.key}: ${source} ${show(r)}, record ${k.result === 'OK' ? show(rec) : k.result}`;
      if (warned && r.keySource && !r.listMissing) warned.push(`${line} (asked for only by ${r.keySource.join(', ')})`);
      else bad.push(r.keySource && r.listMissing ? `${line} (asked for only by ${r.keySource.join(', ')}; the loader's key list was missing, so it counts as strict)` : line);
    }
  }
  if (bad.length) {
    throw new MapError(`the stored layout of CL-${built} disagrees with the ${source}'s field rows for CL-${built} on ${bad.length} of ${compared} keys (offset/size/mask; first: ${bad.slice(0, 3).join('; ')}${bad.length > 3 ? `; +${bad.length - 3} more` : ''})`);
  }
  if (compared * 2 < rows.length) {
    throw new MapError(`the stored layout of CL-${built} has an entry for only ${compared} of the ${source}'s ${rows.length} field rows for CL-${built}, too few to check it against the ${source}`);
  }
  return compared;
}

// The known differences between the stored layout and the SDK tables: ci/sdk-table-differences.txt.
// One entry per line, six fields separated by TABS: <build CL> <key> <offset|size|mask> <record value> <SDK value> <reason>.
// Values are decimal or 0x hex. An entry excuses exactly one difference: that build, that key, that field, those two
// values. The build may be `*`, meaning any build; the entry is still exact on key, field and both values. The reason is required. '#' lines and blank lines are skipped. Returns { reasonFor(build, key, field, record, sdk), size }.
const DIFFERENCE_FIELDS = ['offset', 'size', 'mask'];
export function parseDifferences(text, where = 'list') {
  const entries = new Map();
  const value = (v) => (/^(?:0x[0-9a-f]+|\d+)$/i.test(v ?? '') ? Number(v) : null);
  text.replace(/\r\n/g, '\n').split('\n').forEach((raw, i) => {
    if (!raw.trim() || raw.trimStart().startsWith('#')) return;
    const at = `${where}:${i + 1}`;
    const [build, key, field, have, want, ...reason] = raw.split('\t');
    if (!/^(?:\d+|\*)$/.test(build) || !/^[\x21-\x7e]+$/.test(key ?? '') || !DIFFERENCE_FIELDS.includes(field) || value(have) === null || value(want) === null) {
      throw new MapError(`${at}: expected "<build CL><TAB><key><TAB><offset|size|mask><TAB><record value><TAB><SDK value><TAB><reason>"`);
    }
    if (reason.join('\t').trim() === '') throw new MapError(`${at}: the entry for ${key} on ${build === '*' ? 'any build' : `CL-${build}`} has no reason`);
    entries.set([build === '*' ? '*' : Number(build), key, field, value(have), value(want)].join('\n'), reason.join('\t').trim());
  });
  const at = (build, key, field, have, want) => entries.get([build, key, field, have, want].join('\n'));
  return { reasonFor: (build, key, field, have, want) => at(build, key, field, have, want) ?? at('*', key, field, have, want) ?? null, size: entries.size };
}

// WHAT A DIFFERENCE FROM THE SDK TABLES DOES. This is the one setting for the SDK-table check (the third check
// of the stored layout, below):
//   'report-only'  the check runs and says what it would have done, as a `report only: this would hold once the
//                  check is enforcing: ...` line, and never refuses, holds or fails anything: not a difference, not
//                  a broken ci/sdk-table-differences.txt, not an error of its own. The update goes on as it would
//                  without the check.
//   'enforcing'    a difference, an under-half comparison or a broken list refuses the stored layout, so the public
//                  update holds. This is the mode the check runs in; to go back to reporting only, change this one line.
// Either way, a difference on a key that only key-source tables ask for is a warning and never holds (see SDK_TABLES).
export const SDK_TABLE_CHECK = 'enforcing';

// The layout tables the check generates from the Game SDK (ci/layout-table.mjs gen, one per plugin and key
// source) are a third source, independent of the PDB scan. The tables of released plugins are table-<name>.h; those of
// key sources (branches that only supply keys) are table-ks-<name>.h (see the check job of sr-client-check.yml).
// `sdk` is { header, tables: [{ name, text }], loaderKeys, nativeKeys }:
// `header` is the head of the SDK checkout's Client/SDK.hpp, whose `// <engine version>-<CL>+++...` line names
// the build the SDK was dumped for, `tables` are the table-*.h files and `loaderKeys` is the text of loader-keys.txt
// (null when absent). The CL written into a table
// (kBuiltCL) is the CL of the build being checked, not the SDK's, so it says nothing about the SDK.
//
// MISSING EVIDENCE NEVER REFUSES: if no tables were given, or they are unreadable, or the SDK was dumped for
// another build than the stored layout's, the check is skipped and `why` says so (a held update would punish
// a missing input, not a wrong record). To make a missing or foreign-build input a refusal instead, throw a
// MapError where this function returns `why`.
// A class row is checked only when the table carries its size (sizeOf 0 means not compared); a member row
// with size 0 is checked for offset and mask only. A table key the record lacks is skipped like any other
// source's, and the same "under half compared" rule applies.
// A KEY SOURCE NEVER GATES A PUBLISH. A key that only key-source tables ask for is a `keySource` row (the names of
// those tables): a difference on it is returned as a warning, never a refusal, in both modes. A key that any other
// table asks for (a released plugin's) keeps the strict rule, and so does a key the loader reads: `loaderKeys` is the
// loader's key list (loader-keys.txt, one key per line), whose names only count as asked for; its rows are never compared.
// Without that list every key is strict (the loader may read any of them), and a difference says so. The keys of
// ci/native-keys.txt (`nativeKeys`, names only) count the same way: they are in no released table, and the file does not
// say which of its askers are released, so all of them are strict.
export const SDK_TABLES = { header: 'sdk-header.txt', table: /^table-.*\.h$/, keySource: /^table-ks-/, loaderKeys: 'loader-keys.txt' };
const RE_SDK_BUILD = /^\/\/ \d+(?:\.\d+)+-(\d+)\+\+\+/m;

function sdkTableRows(sdk, built) {
  if (!sdk) return { why: 'no SDK tables were given' };
  if (!sdk.tables?.length) return { why: 'no table-*.h file was given' };
  const sdkCl = RE_SDK_BUILD.exec(sdk.header ?? '')?.[1];
  if (!sdkCl) return { why: `${SDK_TABLES.header} is missing or names no SDK build` };
  if (Number(sdkCl) !== built) return { why: `the SDK tables describe CL-${sdkCl}, the stored layout is CL-${built}` };
  const rows = new Map();
  // The names the loader reads: none when its list is absent or empty. Each counts as asked for by a released plugin,
  // and so does every key of ci/native-keys.txt (`nativeKeys`).
  const names = (sdk.loaderKeys ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const released = new Set([...names, ...(sdk.nativeKeys ?? [])]);
  const add = (row, from) => {
    const id = `${row.key}\t${row.offset}\t${row.size}\t${row.mask}`;
    rows.set(id, { ...row, from: [...(rows.get(id)?.from ?? []), ...(from ? [from] : [])] });
  };
  for (const t of sdk.tables) {
    let table;
    try { table = parseHeader(t.text, t.name); } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      return { why: e.message };
    }
    if (table.detail !== 1) return { why: `${t.name} carries no sizes or masks` };
    const ks = SDK_TABLES.keySource.test(t.name);
    for (const c of table.classes) {
      // Every key a table of a released plugin names counts as asked for, whether or not it is compared.
      if (!ks) { released.add(c.name); for (const r of c.rows) released.add(`${c.name}::${r.member}`); }
      if (inNoPdb(c)) continue;
      if (c.sizeOf !== 0) add({ key: c.name, offset: 0, size: c.sizeOf, mask: 0, isClass: true }, ks ? t.name : null);
      for (const r of c.rows) add({ key: `${c.name}::${r.member}`, offset: r.offset, size: r.size === 0 ? null : r.size, mask: r.mask, isClass: false }, ks ? t.name : null);
    }
  }
  return {
    rows: [...rows.values()].map(({ from, ...row }) => {
      if (released.has(row.key)) return row;
      return { ...row, keySource: [...new Set(from)], listMissing: !names.length };
    }),
  };
}

// The field rows the published version map carries for `built`, or why it cannot be used. It is used only
// when the release lists it, the Actions bot uploaded it and it is the file in hand; the loader's own signature
// check is not repeated, because the uploader is the trust the record gets too. A reason is not a refusal:
// the caller skips the wider check and goes on with the header's rows.
function publishedRows(text, release, built) {
  if (text === null || text === undefined) return { why: `no ${PUBLISHED.asset} was downloaded from release ${PUBLISHED.release}` };
  try {
    trustedAsset(release, PUBLISHED.release, PUBLISHED.asset, text);
    const lines = text.split('\n');
    if (!/^seq\t/.test(lines[1] ?? '') || !/^sig\t/.test(lines[lines.length - 2] ?? '') || lines[lines.length - 1] !== '') throw new MapError(`${PUBLISHED.asset} has no seq or sig line`);
    const map = parseFeed([lines[0], ...lines.slice(2, -2), ''].join('\n'), PUBLISHED.asset);
    const rows = map.fields.filter((r) => r.cl === built && r.member === null);
    if (!rows.length) return { why: `${PUBLISHED.asset} has no field rows for CL-${built}` };
    return { rows };
  } catch (e) {
    if (!(e instanceof MapError)) throw e;
    return { why: e.message };
  }
}

// A plugin can add a reflected key after the layout was saved. Up to MISSING_FLOOR such keys are always
// allowed, and above that up to 1 in MISSING_SHARE_DENOMINATOR of the listed ones. They get no reference
// entry; field-rows writes their rows from the new build's values.
const MISSING_FLOOR = 10;
const MISSING_SHARE_DENOMINATOR = 20;
const namesOf = (keys) => `${keys.length} reflected key${keys.length === 1 ? '' : 's'} (${keys.slice(0, 5).join(', ')}${keys.length > 5 ? `, +${keys.length - 5} more` : ''})`;

// The layout report to give field-rows as its base, or a MapError naming what is
// wrong. `release` is the GitHub release object (assets with uploader and size),
// `recordText` the downloaded record (null when it could not be downloaded), `fields` the reflected keys now listed.
// `published` is { text, release } for the published version map (text null when it could not be downloaded);
// without it, or when it cannot be used, only the header's rows check the record and `skipped` says why.
// `sdkTables` is { header, tables, loaderKeys, nativeKeys } (see sdkTableRows); `sdkSkipped` says why that check did not run and
// `sdkCompared` is the number of keys it compared. `sdkDifferences` is a parseDifferences list (none: nothing is
// excused); `sdkNotes` has one line per difference it excused. `sdkCheck` is SDK_TABLE_CHECK: when it is not 'enforcing',
// whatever would refuse in the SDK-table check is returned in `sdkWould` (the messages) instead of thrown.
// `sdkWarnings` has one line per difference on a key that only key-source tables ask for: never a refusal, in either
// mode. When the check does refuse, the thrown error carries the warnings found so far as `sdkWarnings`.
export function referenceFor({ headerText, recordText, release, targetCl, targetSha256, fields, published = null, sdkTables = null, sdkDifferences = null, sdkCheck = SDK_TABLE_CHECK }) {
  const map = parse(headerText, 'the header');
  const built = map.builtCL;
  if (recordText === null || recordText === undefined) {
    const listed = (release?.assets ?? []).some((a) => a?.name === assetName(built));
    throw new MapError(listed
      ? `${assetName(built)} is listed on release ${RELEASE} but could not be downloaded`
      : `no stored layout for CL-${built}, the CL the plugins and the loader were built for (release ${RELEASE} has no ${assetName(built)}); it is stored by a public check of that build while Steam still serves it`);
  }
  checkAsset(release, built, recordText);
  const record = readRecord(recordText, assetName(built));
  if (record.cl !== built) throw new MapError(`the stored layout is for CL-${record.cl}, the header was built for CL-${built}`);
  const row = map.builds.find((b) => b.cl === built);
  if (!row) throw new MapError(`the header has no build row for CL-${built}`);
  const why = buildMismatch(row, { cl: record.cl, source: `steam_build ${record.buildid}`, stamp: record.imageStamp, size: record.imageSize });
  if (why) throw new MapError(`the stored layout of CL-${built} is not the header's build: ${why}`);
  if (Number(targetCl) === record.cl && String(targetSha256 ?? '').toLowerCase() !== record.exeSha256) {
    throw new MapError(`CL-${built} is stored for the exe ${record.exeSha256.slice(0, 12)}, the build scanned now has ${String(targetSha256 ?? '').slice(0, 12) || 'no sha256'}`);
  }
  crossCheck(map.fields.filter((r) => r.cl === built && r.member === null), built, record);
  const wider = published ? publishedRows(published.text, published.release, built) : { why: 'no published version map was given' };
  if (wider.rows) crossCheck(wider.rows, built, record, 'version map');
  const sdkNotes = [];
  const sdkWould = [];
  const sdkWarnings = [];
  let sdk = {};
  let sdkCompared = 0;
  try {
    sdk = sdkTableRows(sdkTables, built);
    if (sdk.rows) sdkCompared = crossCheck(sdk.rows, built, record, 'SDK table', sdkDifferences && { list: sdkDifferences, notes: sdkNotes }, sdkWarnings);
  } catch (e) {
    if (sdkCheck === 'enforcing') throw Object.assign(e, { sdkWarnings });
    sdkWould.push(e.message);
  }
  const have = new Set(record.keys.map((k) => k.key));
  const listed = new Set(fields);
  const missing = [...listed].filter((k) => !have.has(k)).sort(cmp);
  if (missing.length > MISSING_FLOOR && missing.length * MISSING_SHARE_DENOMINATOR > listed.size) {
    throw new MapError(`the stored layout of CL-${built} has no entry for ${namesOf(missing)} now listed, more than the ${MISSING_FLOOR} always allowed and more than 1 in ${MISSING_SHARE_DENOMINATOR} of the ${listed.size} listed; a public check of that build, while Steam still serves it, adds them`);
  }
  return { cl: record.cl, keys: record.keys, skipped: wider.why ?? null, sdkSkipped: sdk.why ?? null, sdkCompared, sdkNotes, sdkWould, sdkWarnings, missing };
}

function args(rest) {
  const o = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i];
    if (!k?.startsWith('--') || rest[i + 1] === undefined) throw new MapError(`bad argument ${k}`);
    o[k.slice(2)] = rest[i + 1];
  }
  return o;
}

// The log lines for the differences on keys only a key source asks for: one per difference, then the count.
const warningLines = (warnings) => (warnings.length
  ? [...warnings.map((w) => `layout-store: key source only: ${w}\n`),
    `layout-store: ${warnings.length} ${warnings.length === 1 ? 'difference' : 'differences'} on keys only a key source asks for: ${warnings.length === 1 ? 'a warning' : 'warnings'}, never a hold\n`]
  : []);

const read = (p) => readFileSync(p, 'utf8');
const readOrThrow = (p) => { try { return read(p); } catch (e) { throw new MapError(`${p} cannot be read: ${e.code ?? e.message}`); } };
const readOptional = (p) => { try { return read(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

export function main(argv, sdkCheck = SDK_TABLE_CHECK) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'record') {
      const o = args(rest);
      for (const f of ['out', 'result', 'scanner', 'layout', 'run', 'sha']) if (!o[f]) throw new MapError(`record needs --${f}`);
      if (!o.existing !== !o.release) throw new MapError('record takes --existing and --release together');
      const existing = o.existing ? { text: read(o.existing), release: json(read(o.release), o.release) } : null;
      const record = buildRecord({
        result: json(read(o.result), o.result), scanner: json(read(o.scanner), o.scanner), layoutText: read(o.layout),
        run: o.run, workflowSha: o.sha, at: o.at ?? new Date().toISOString(), existing,
      });
      if (existing && sameLayout(readRecord(existing.text, 'the stored record'), record)) {
        process.stdout.write(`layout-store: CL-${record.cl} is already stored with these ${record.keys.length} keys; nothing to upload\n`);
        return EXIT_OK;
      }
      writeFileSync(o.out, JSON.stringify(record, null, 2) + '\n');
      process.stdout.write(`layout-store: CL-${record.cl} (build ${record.buildid}), ${record.keys.length} keys\n`);
      return EXIT_OK;
    }
    if (cmd === 'stored') {
      const o = args(rest);
      for (const f of ['release', 'dir', 'buildid', 'checked']) if (o[f] === undefined) throw new MapError(`stored needs --${f}`);
      const name = storedBuild({ release: json(read(o.release), o.release), textOf: (n) => readOrThrow(join(o.dir, n)), buildid: o.buildid, checked: o.checked });
      process.stdout.write(`${name}, the layout of build ${o.buildid}\n`);
      return EXIT_OK;
    }
    if (cmd === 'reference') {
      const [header, ...more] = rest;
      const o = args(more);
      for (const f of ['record', 'release', 'cl', 'native-keys', 'layout-keys', 'out']) if (!header || !o[f]) throw new MapError(`reference needs <header> and --${f}`);
      // The published version map and the JSON of the release that lists it, in one directory.
      // Anything unreadable there is the same as absent: the wider check is skipped, never a refusal.
      const soft = (f, parse = (t) => t) => { try { return parse(read(join(o.published, f))); } catch { return null; } };
      const published = o.published ? { text: soft(PUBLISHED.asset), release: soft('release.json', (t) => JSON.parse(t.replace(/^﻿/, ''))) } : null;
      // The SDK tables, likewise: anything unreadable there is absent, and the check is skipped.
      const softIn = (f) => { try { return read(join(o['sdk-tables'], f)); } catch { return null; } };
      const listing = o['sdk-tables'] ? (() => { try { return readdirSync(o['sdk-tables']).filter((f) => SDK_TABLES.table.test(f)).sort(); } catch { return []; } })() : null;
      const checkKeys = keysFromCheck(read(o['native-keys']), readLayoutKeys(o['layout-keys']));
      const sdkTables = listing && { header: softIn(SDK_TABLES.header), tables: listing.map((name) => ({ name, text: softIn(name) ?? '' })), loaderKeys: softIn(SDK_TABLES.loaderKeys), nativeKeys: [...checkKeys.owners.keys()] };
      // A list that cannot be read or parsed is a defect in the repository: it refuses when enforcing, and is
      // reported (nothing excused) when not.
      const listWould = [];
      let sdkDifferences = null;
      if (o['sdk-differences']) {
        try { sdkDifferences = parseDifferences(readOrThrow(o['sdk-differences']), o['sdk-differences']); } catch (e) {
          if (sdkCheck === 'enforcing') throw e;
          listWould.push(e.message);
        }
      }
      const fields = checkKeys.fields;
      const report = referenceFor({
        headerText: read(header), recordText: readOptional(o.record), release: json(read(o.release), o.release),
        targetCl: Number(o.cl), targetSha256: o.sha256, fields, published, sdkTables, sdkDifferences, sdkCheck,
      });
      if (report.skipped) process.stdout.write(`layout-store: the wider cross-check against the published version map was skipped: ${report.skipped}\n`);
      if (sdkTables && report.sdkSkipped) process.stdout.write(`layout-store: the cross-check against the SDK tables was skipped: ${report.sdkSkipped}\n`);
      else if (sdkTables && !report.sdkWould.length) process.stdout.write(`layout-store: the SDK tables agree with the stored layout on ${report.sdkCompared - report.sdkWarnings.length} keys${report.sdkNotes.length ? `, ${report.sdkNotes.length} known ${report.sdkNotes.length === 1 ? 'difference' : 'differences'} excused` : ''}\n`);
      for (const n of report.sdkNotes) process.stdout.write(`layout-store: ${n}\n`);
      for (const l of warningLines(report.sdkWarnings)) process.stdout.write(l);
      for (const w of [...listWould, ...report.sdkWould]) process.stdout.write(`layout-store: report only: this would hold once the check is enforcing: ${w}\n`);
      if (report.missing.length) process.stdout.write(`layout-store: the stored layout has no entry for ${namesOf(report.missing)} now listed; their rows come from the new build\n`);
      writeFileSync(o.out, JSON.stringify({ keys: report.keys }, null, 2) + '\n');
      process.stdout.write(`layout-store: reference layout = stored CL-${report.cl}\n`);
      return EXIT_OK;
    }
    process.stderr.write('usage: layout-store.mjs record --out <f> --result <f> --scanner <f> --layout <f> --run <id> --sha <sha> [--at <t>] [--existing <f> --release <f>]\n       layout-store.mjs reference <header> --record <f> --release <f> --cl <CL> --sha256 <hex> --native-keys <f> --layout-keys <f> --out <f> [--published <dir>] [--sdk-tables <dir>] [--sdk-differences <file>]\n');
    return EXIT_ERROR;
  } catch (e) {
    if (!(e instanceof MapError) && !(e instanceof ParseError)) throw e;
    process.stderr.write(`${e.message}\n`);
    for (const l of warningLines(e.sdkWarnings ?? [])) process.stderr.write(l);
    return cmd === 'record' || cmd === 'stored' || cmd === 'reference' ? EXIT_VIOLATION : EXIT_ERROR;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(main(process.argv.slice(2)));
