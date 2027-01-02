#!/usr/bin/env node
// Map mode: writes what a game update changes into the loader's version map,
// instead of into each plugin's source.
//
//   node ci/map-mode.mjs complete <header> --cl <CL> [--report <write report>]   (exit 3 when a key with an earlier row has none on CL)
//   node ci/map-mode.mjs write <header> --input <observations.json> [--keys <keys.txt>]... [--report <file>] [--remeasure true] [--published <signed feed> [--retired <file>]]
//   node ci/map-mode.mjs server <server header> --cl <CL> --stamp <hex> --size <hex> --build-id <id> (--layout <layout.json> | --scan <scan.json>)
//        [--base <feed>] [--client-feed <feed>] [--report <file>]     (the dedicated server's header; see "Dedicated server" in ci/MAP-MODE.md)
//   node ci/map-mode.mjs complete <server header> --cl <CL> --keys <keys.txt> [--report <file>]
//
// The header is the loader's version_map.generated.h. The input is what the
// runner collected for one new build (see ci/MAP-MODE.md for the shape): for
// every tracked component (the loader included), the scan of its current and of
// its previous released DLL on that build, a row per map request with the key,
// the kind, the fingerprint the harness printed, the result and the address, and
// the suggester's proposal for each row that failed.
//
// The writer adds, for the new CL:
//   - a locator row for every key that resolved (global: one row; scoped: one
//     per fp), taking the request's own pattern when it resolved and the
//     suggester's proposal (unique on the build, high confidence) when it did not;
//   - an absent row where neither gives a locator;
//   - nothing for a component that is not tracked: its proposals are listed
//     under `patches`, for the pattern path (select / apply) to turn into a
//     source patch, as before.
// It prunes the row sets of fps that neither the current nor the previous
// release of the owner still carries, and only for an owner whose input holds
// both: without the previous release's scan the fps that release still needs
// are not known, so every set of that owner's keys is kept. With --published, a
// row of that signed feed is never pruned, whatever the scans say: it leaves
// the file only through the retired list (ci/retired-rows.txt).
//
// It refuses, writing nothing and exiting 3, when
//   - two keys name one symbol, or one key lands on two addresses, or a global
//     key lands off the start of a symbol (the runner's symbol table, passed as
//     the rva of the symbol's start, never its name). The exception: a key that
//     only key sources ask for (`keySource` on its release) and that names the
//     symbol of one plan plugin's key is dropped, with a note and an alert line
//     in the report (`alerts`), since a stale fork branch must not stop the map;
//   - two different request tuples share one fp under one key;
//   - a required key (the loader's) has no locator under the newest release's fp;
//   - the map already holds a different verified row for a key, fp and CL
//     (a row of the same kind at the same address, on the build row's own exe,
//     is kept unchanged instead, with a note: the observed pattern is not written; and a verified row
//     on the build row's own exe stays when the scan finds no locator, with a note, not an absent row);
//   - a key list is given and the written map breaks its coverage rule.
// The same input on the written result changes nothing, and the result is
// byte-identical for any order of the input.
//
// Exit codes: 0 written; 3 refused; 2 usage or malformed input.
//
// TODO(step 26, needs the owner): the push of auto/update-<CL> to the loader
// fork needs a deploy key and an `auto/**` ruleset there. Credential setup is not
// done by this tool; the checklist is in ci/MAP-MODE.md.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  EXIT_BAD_SIGNATURE, EXIT_ERROR, EXIT_OK, EXIT_VIOLATION, KIND, MapError, SERVER_SCOPED_KEY, SignatureRefused, addAbsent, addBuild, addField, addFunction, buildMismatch, checkMap, emit, emptyMap, importPublished, isGlobalKind,
  keepPublished, paddedFile, parse, parseFeed, parseHeld, parseKeys, parseRowList, parseSignedFeedRows, readPublished, replaceBuild, unionKeys, wholeSize, writePadded,
} from './version-map.mjs';
import { ParseError } from './layout-diff.mjs';
import { REFLECTED_SIZE_KEYS, registerSized } from './field-rows.mjs';
import { parseLayoutReport } from './layout-table.mjs';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hex8 = (n) => '0x' + n.toString(16).toUpperCase().padStart(8, '0');
const hex = (n) => '0x' + n.toString(16).toUpperCase();

const KIND_NAMES = {
  function: KIND.FUNCTION_START, 'function-start': KIND.FUNCTION_START, functionstart: KIND.FUNCTION_START,
  infunction: KIND.IN_FUNCTION, 'in-function': KIND.IN_FUNCTION,
  code: KIND.CODE, data: KIND.DATA, vtable: KIND.VTABLE, any: KIND.ANY,
};

export function kindOf(v) {
  if (Number.isInteger(v) && v >= 1 && v <= 6) return v;
  const k = typeof v === 'string' ? KIND_NAMES[v.toLowerCase()] : undefined;
  if (!k) throw new MapError(`kind ${JSON.stringify(v)} is not a PluginScanKind (1-6, or function, infunction, code, data, vtable, any)`);
  return k;
}

export function numberOf(v, what, { lo = 0, hi = 0xffffffff } = {}) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^(0[xX][0-9A-Fa-f]+|\d+)$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new MapError(`${what} ${JSON.stringify(v)} is not a number in ${lo}..${hi}`);
  return n;
}

// A scan row or a suggester proposal, as a locator: what a map row holds.
const locator = (r) => ({
  pattern: r.pattern,
  resultOffset: r.resultOffset ?? 0,
  followRel32At: r.followRel32At ?? -1,
  followRipDispAt: r.followRipDispAt ?? -1,
});

// The request a row came from, as one string. Two requests with one fp must
// have the same tuple, or the fingerprint does not tell them apart.
export const tupleOf = (r) =>
  [r.kind, r.pattern ?? '', r.resultOffset ?? 0, r.followRel32At ?? -1, r.followRipDispAt ?? -1, r.siteArithmetic ?? 0].join('|');

const CONFIDENCE = { low: 1, medium: 2, high: 3 };

// The best proposal that is safe to write as a locator: unique on the new build,
// high confidence, with the address it locates.
function proposalOf(row) {
  const s = row.suggest;
  if (!s || (CONFIDENCE[s.confidence] || 0) < CONFIDENCE.high || !s.rva) return null;
  const p = (s.proposals || []).find((q) => q.uniqueOnTarget === true && typeof q.pattern === 'string' && (q.resultOffset ?? 0) === 0);
  if (!p) return null;
  return { ...locator({ ...p, followRipDispAt: p.followRipDispAt ?? -1 }), rva: numberOf(s.rva, 'suggest.rva'), symbolRva: s.symbolRva === undefined ? null : numberOf(s.symbolRva, 'suggest.symbolRva') };
}

// ---- The observations ---------------------------------------------------------

// An owner is the name a plugin reports, so it may hold single spaces ('Best Builder') but no comma, slash, tab or
// newline, and no leading, trailing or doubled space (the key text of version-map.mjs allows exactly that).
// Every row of the input as { owner, rank, fpAware, tracked, ... }, normalized
// and in a fixed order. Throws MapError on a malformed input.
export function readObservations(input) {
  if (!input || input.schema !== 1) throw new MapError('the input is not schema 1');
  const cl = numberOf(input.cl, 'cl', { lo: 1 });
  const rows = [];
  const patches = [];
  const owners = new Set();
  const ranks = new Map(); // owner -> Set of the ranks its input holds
  for (const c of input.components || []) {
    if (typeof c.owner !== 'string' || !c.owner || /[,/]|[^\S ]|^ | $|  /.test(c.owner)) throw new MapError(`owner ${JSON.stringify(c.owner)} is not a plugin name`);
    if (owners.has(c.owner)) throw new MapError(`owner ${c.owner} is given twice`);
    owners.add(c.owner);
    ranks.set(c.owner, new Set());
    for (const rel of c.releases || []) {
      if (!['current', 'previous'].includes(rel.rank)) throw new MapError(`${c.owner} ${rel.tag}: rank must be current or previous`);
      ranks.get(c.owner).add(rel.rank);
      for (const r of rel.rows || []) {
        const where = `${c.owner} ${rel.tag} ${JSON.stringify(r.key)}`;
        if (typeof r.key !== 'string' || !r.key) throw new MapError(`${where}: a row has no key`);
        const row = {
          owner: c.owner, tracked: c.tracked !== false, rank: rel.rank, fpAware: rel.fpAware !== false, tag: rel.tag, keySource: rel.keySource === true, commit: rel.commit,
          key: r.key, kind: kindOf(r.kind), fp: r.fp === undefined ? 0 : numberOf(r.fp, `${where}: fp`),
          ok: r.result === 'OK', result: r.result, required: r.required === true,
          pattern: r.pattern ?? null, resultOffset: r.resultOffset ?? 0, followRel32At: r.followRel32At ?? -1,
          followRipDispAt: r.followRipDispAt ?? -1, siteArithmetic: r.siteArithmetic ?? 0,
          rva: r.rva === undefined ? null : numberOf(r.rva, `${where}: rva`),
          symbolRva: r.symbolRva === undefined || r.symbolRva === null ? null : numberOf(r.symbolRva, `${where}: symbolRva`),
          owners: Array.isArray(r.owners) ? r.owners : null, proposal: proposalOf(r), reason: typeof r.reason === 'string' ? r.reason : null,
        };
        if (row.ok && (row.rva === null || row.pattern === null)) throw new MapError(`${where}: CL-${cl} reports the row OK but gives no ${row.pattern === null ? 'pattern' : 'rva'}${row.pattern === null && row.rva === null ? ' and no rva' : ''}; the scanner found the address without a signature${row.pattern === null && r.candidatesNote ? ` (${r.candidatesNote})` : ''}, so the map cannot carry it and the whole write is refused`);
        if (!row.tracked) { if (!row.ok) patches.push({ owner: c.owner, tag: rel.tag, key: r.key, result: r.result }); continue; }
        rows.push(row);
      }
    }
  }
  const order = (a, b) => cmp(a.key, b.key) || a.fp - b.fp || (a.owner === 'ModLoader' ? 0 : 1) - (b.owner === 'ModLoader' ? 0 : 1) || cmp(a.owner, b.owner) || (a.rank === 'current' ? 0 : 1) - (b.rank === 'current' ? 0 : 1);
  rows.sort(order);
  patches.sort((a, b) => cmp(a.owner, b.owner) || cmp(a.key, b.key));
  return { cl, rows, patches, ranks };
}

// ---- The plan -----------------------------------------------------------------

// Decides, per (key, fp), the row to write, and every reason to refuse. No map
// is touched. Returns { problems, ops, live, liveOwners, notes }.
export function planRows(rows, { cl }) {
  const problems = [];
  const notes = [];
  const kinds = new Map();
  const groups = new Map(); // key \n fp -> rows
  const live = new Map(); // scoped key -> Set of fps carried by a current or previous release
  const liveOwners = new Map(); // scoped key -> Set of the owners whose rows name it
  const tuples = new Map(); // key \n fp -> Map<tuple, first row>

  for (const r of rows) {
    const scoped = !isGlobalKind(r.kind);
    if (scoped && !r.key.includes('/')) problems.push(`${r.key}: kind ${r.kind} reads a scoped key, <owner>/<hook>`);
    if (!scoped && r.key.includes('/')) problems.push(`${r.key}: kind ${r.kind} reads a global key, which has no '/'`);
    if (scoped && r.fpAware === false) { notes.push(`${r.owner} ${r.tag}: predates fingerprints; no rows written for ${r.key}`); continue; }
    if (scoped && r.fp === 0) { problems.push(`${r.key}: a scoped row from ${r.owner} ${r.tag} has no fp; the harness must print one`); continue; }
    if (!scoped && r.fp !== 0) { problems.push(`${r.key}: a global row from ${r.owner} ${r.tag} carries fp ${hex8(r.fp)}`); continue; }
    if (kinds.has(r.key) && kinds.get(r.key) !== r.kind) problems.push(`${r.key}: rows of kind ${kinds.get(r.key)} and kind ${r.kind}; a key has one kind`);
    kinds.set(r.key, r.kind);
    const id = `${r.key}\n${r.fp}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(r);
    if (scoped) {
      if (!live.has(r.key)) live.set(r.key, new Set());
      live.get(r.key).add(r.fp);
      if (!liveOwners.has(r.key)) liveOwners.set(r.key, new Set());
      liveOwners.get(r.key).add(r.owner);
      if (!tuples.has(id)) tuples.set(id, new Map());
      const t = tupleOf(r);
      if (!tuples.get(id).has(t)) tuples.get(id).set(t, r);
    }
  }
  for (const [id, byTuple] of tuples) {
    if (byTuple.size > 1) {
      const [key, fp] = id.split('\n');
      problems.push(`${key}: ${byTuple.size} different request tuples share fp ${hex8(Number(fp))}: ${[...byTuple.values()].map((r) => `${r.owner} ${r.tag}`).join(', ')}`);
    }
  }

  const ops = [];
  for (const id of [...groups.keys()].sort()) {
    const g = groups.get(id);
    const { key, kind, fp } = g[0];
    const scoped = !isGlobalKind(kind);
    const resolved = g.filter((r) => r.ok);
    const addresses = new Set(resolved.map((r) => r.rva));
    if (addresses.size > 1) {
      problems.push(`${key}: resolves to ${[...addresses].sort((a, b) => a - b).map(hex).join(' and ')} on CL-${cl}; one key names one address`);
      continue;
    }
    if (resolved.length) {
      const r = resolved[0];
      ops.push({ type: 'function', key, kind, fp, ...locator(r), rva: r.rva, symbolRva: resolved.map((x) => x.symbolRva).find((s) => s !== null) ?? null, from: `${r.owner} ${r.tag}` });
      continue;
    }
    const proposals = g.filter((r) => r.proposal).map((r) => ({ ...r.proposal, owner: r.owner, tag: r.tag }));
    const spread = new Set(proposals.map((p) => p.rva));
    if (spread.size > 1) { problems.push(`${key}: the proposals locate ${[...spread].sort((a, b) => a - b).map(hex).join(' and ')} on CL-${cl}`); continue; }
    if (proposals.length) {
      const p = proposals[0];
      ops.push({ type: 'function', key, kind, fp, pattern: p.pattern, resultOffset: 0, followRel32At: p.followRel32At, followRipDispAt: p.followRipDispAt, rva: p.rva, symbolRva: p.symbolRva, from: `proposal for ${p.owner} ${p.tag}` });
      continue;
    }
    const required = g.some((r) => r.required);
    const newest = g.some((r) => r.rank === 'current');
    if (required && (!scoped || newest)) {
      problems.push(`required key ${key}${fp ? ` (fp ${hex8(fp)})` : ''} has no locator on CL-${cl}${scoped ? ' under the newest release' : ''}: ${g.map((r) => `${r.owner} ${r.tag} ${r.result}`).join(', ')}`);
      continue;
    }
    for (const r of g) if (r.reason) notes.push(`${key}${fp ? ` (fp ${hex8(fp)})` : ''}: absent on CL-${cl}, ${r.reason}`);
    ops.push({ type: 'absent', key, kind, fp, owners: scoped ? null : [...new Set(g.flatMap((r) => r.owners ?? [r.owner]))].sort(cmp) });
  }
  // A key only key sources ask for contributes keys and never gates (see the symbol check below).
  for (const o of ops) {
    const g = groups.get(`${o.key}\n${o.fp}`);
    o.sourceOnly = g.every((r) => r.keySource);
    o.sourceTag = g[0].tag;
    o.sourceCommit = g[0].commit;
  }

  // One key, one symbol (global keys only: a scoped row names a site).
  const globals = ops.filter((o) => o.type === 'function' && isGlobalKind(o.kind));
  const bySymbol = new Map();
  for (const o of globals.filter((x) => x.symbolRva !== null)) {
    if (!bySymbol.has(o.symbolRva)) bySymbol.set(o.symbolRva, []);
    bySymbol.get(o.symbolRva).push(o);
  }
  // A key source's key that names the symbol of one plan plugin's key loses to it: the key is
  // dropped (no row) with a note and an alert line, since a stale fork branch must not stop the
  // map. Two plan plugins' keys, or keys of key sources alone, on one symbol still refuse.
  const alerts = [];
  const dropped = new Set();
  for (const [sym, group] of [...bySymbol].sort((a, b) => a[0] - b[0])) {
    if (group.length < 2) continue;
    const plan = group.filter((o) => !o.sourceOnly);
    if (plan.length === 1) {
      for (const o of group.filter((x) => x.sourceOnly)) {
        dropped.add(o);
        notes.push(`${o.key}: asked for by key source ${o.sourceTag} at ${hex(o.rva)}, where the released map has ${plan[0].key}; no row`);
        alerts.push(`key source ${o.sourceTag} (${o.sourceCommit ? o.sourceCommit.slice(0, 12) : 'commit unknown'}, checked the branch, not an installed DLL): asks for ${o.key} at ${hex(o.rva)}, which the released map names ${plan[0].key}; that branch is stale`);
      }
    } else {
      problems.push(`keys ${group.map((o) => o.key).sort(cmp).join(' and ')} name one symbol (${hex(sym)}); a symbol has one key`);
    }
  }
  // The symbol-start check runs on the keys that stay: a dropped key is no row, so its address gates nothing.
  for (const o of globals.filter((x) => !dropped.has(x))) {
    if (o.symbolRva !== null && o.symbolRva !== o.rva) problems.push(`${o.key}: lands at ${hex(o.rva)}, off the start of its symbol (${hex(o.symbolRva)})`);
    if (o.symbolRva === null && o.key.includes('::')) notes.push(`${o.key}: no symbol for ${hex(o.rva)}; the symbol-start and one-key-per-symbol checks did not run for it`);
  }
  return { problems, ops: ops.filter((o) => !dropped.has(o)), live, liveOwners, notes, alerts, dropped: [...dropped].map((o) => ({ key: o.key, fromCL: null, reason: `dropped: asked for by key source ${o.sourceTag}, whose symbol belongs to another key; no row is written` })) };
}

// ---- Writing ------------------------------------------------------------------

// Applies the plan to a clone of the map. Returns { map, added, pruned, problems }.
// keep: a test on a function row; a row it accepts is never pruned (the published feed's rows).
export function writeRows(map, input, { keep = () => false, held = new Set() } = {}) {
  const { rows: observed, cl, patches, ranks } = readObservations(input);
  const rows = observed.filter((r) => !held.has(r.key));
  const plan = planRows(rows, { cl });
  const problems = [...plan.problems];
  if (map.flavour !== 'loader') throw new MapError(`map mode writes the loader map; this header is a ${map.flavour} map${map.flavour === 'server' ? ' (the server command writes it)' : ''}`);
  const next = parse(emit(map), 'the header');
  if (!next.builds.some((b) => b.cl === cl)) {
    const b = input.build;
    if (!b) problems.push(`CL-${cl} is not in the build table and the input has no build (stamp, size, source)`);
    else {
      try { addBuild(next, { cl, stamp: numberOf(b.stamp, 'build.stamp'), size: numberOf(b.size, 'build.size', { lo: 1 }), source: b.source }); } catch (e) { problems.push(e.message); }
    }
  } else if (input.build) {
    const old = next.builds.find((b) => b.cl === cl);
    const why = buildMismatch(old, { cl, stamp: numberOf(input.build.stamp, 'build.stamp'), size: numberOf(input.build.size, 'build.size', { lo: 1 }), source: input.build.source });
    if (why) problems.push(`CL-${cl} is already in the build table with another exe or source: ${why}`);
  }
  if (problems.length) return { map: null, added: 0, pruned: 0, problems, patches, notes: plan.notes, alerts: plan.alerts };

  // The exe is known to be the one the build row names only when the input gave
  // its build and the table already held the same build (checked above).
  const sameExe = !!input.build && map.builds.some((b) => b.cl === cl);
  let added = 0;
  for (const op of plan.ops) {
    try {
      // A verified row already there for this key, fp and CL is kept unchanged,
      // and the observation is not written, only when it is the same kind and
      // the same address on the same exe. Anything else goes to addFunction,
      // which refuses a different row.
      const old = next.functions.find((r) => r.key === op.key && r.fp === op.fp && r.cl === cl);
      if (old && !old.absent && sameExe && old.kind === op.kind && op.type === 'absent') {
        // A scan that finds no locator does not take back a verified row of this build: the published
        // feed's rows are in the header, and a run on a published build must leave them as they are.
        plan.notes.push(`${op.key}${op.fp ? ` (fp ${hex8(op.fp)})` : ''}: kept the verified CL-${cl} row; the scan found no locator for it on this run`);
        continue;
      }
      if (old && !old.absent && sameExe && old.kind === op.kind && op.type === 'function' && old.rva === op.rva) {
        if (old.pattern !== op.pattern) plan.notes.push(`${op.key}${op.fp ? ` (fp ${hex8(op.fp)})` : ''}: kept the verified CL-${cl} row; the scan observed another pattern at the same address (${hex(op.rva)})`);
        continue;
      }
      if (op.type === 'function') {
        if (addFunction(next, { key: op.key, kind: op.kind, fp: op.fp, cl, pattern: op.pattern, resultOffset: op.resultOffset, followRel32At: op.followRel32At, followRipDispAt: op.followRipDispAt, rva: op.rva })) added++;
      } else if (addAbsent(next, { key: op.key, kind: op.kind, fp: op.fp, cl, owners: op.owners })) added++;
    } catch (e) {
      if (!(e instanceof MapError)) throw e;
      problems.push(e.message);
    }
  }
  // A set whose fp neither the current nor the previous release carries is
  // dropped, but only for a key whose every owner had both releases scanned: a
  // set that an unscanned previous release still needs stays.
  const scannedBoth = (o) => ranks.get(o).has('current') && ranks.get(o).has('previous');
  const prunable = (key) => plan.live.has(key) && [...plan.liveOwners.get(key)].every(scannedBoth);
  const before = next.functions.length;
  next.functions = next.functions.filter((r) => r.fp === 0 || !prunable(r.key) || plan.live.get(r.key).has(r.fp) || keep(r));
  const pruned = before - next.functions.length;
  if (problems.length) return { map: null, added: 0, pruned: 0, problems, patches, notes: plan.notes, alerts: plan.alerts };
  return { map: next, added, pruned, problems, patches, notes: plan.notes, alerts: plan.alerts, dropped: plan.dropped };
}

// The header text, or the reasons it was refused. keys: parsed key lists.
// remeasure (test runs only): a CL already in the build table is measured again.
// Its build row is replaced by the input's and its rows are dropped, so the write
// below measures them afresh instead of refusing on another exe or source.
export function mapMode(headerText, input, { keys = [], remeasure = false, keep, held } = {}) {
  const map = parse(headerText, 'the header');
  const cl = Number(input.cl);
  if (remeasure && input.build && map.builds.some((b) => b.cl === cl)) {
    replaceBuild(map, { cl, stamp: numberOf(input.build.stamp, 'build.stamp'), size: numberOf(input.build.size, 'build.size', { lo: 1 }), source: input.build.source });
  }
  const out = writeRows(map, input, { keep, held });
  if (out.map && keys.length) {
    const left = checkMap(out.map, unionKeys(keys));
    if (left.length) return { ...out, map: null, text: null, problems: left.map((l) => `coverage: ${l}`) };
  }
  return { ...out, absences: [...(input.absences ?? []), ...(out.dropped ?? [])], text: out.map ? emit(out.map) : null };
}

// ---- Assembling the input from the harness -----------------------------------

// One harness row (`sr-aobscan --json`, registry or --plugin) as an input row, or
// null when it is not a map request (a raw scan or a legacy hookName+pattern
// call prints no key). Only the loader's own rows are required: a plugin whose
// required pattern fails is the plugin check's verdict, not a reason to refuse
// the map.
function harnessRow(r, owner) {
  if (typeof r.key !== 'string' || !r.key) return null;
  const row = { key: r.key, kind: r.kind, result: r.result, required: owner === 'ModLoader' && r.required === true };
  for (const f of ['fp', 'rva', 'symbolRva', 'pattern', 'resultOffset', 'followRel32At', 'followRipDispAt', 'siteArithmetic', 'suggest']) {
    if (r[f] !== undefined) row[f] = r[f];
  }
  // A request that gave several patterns (its own and the candidates of other builds)
  // prints them as `candidates` with no top-level pattern. The row's pattern is the one
  // string every matching candidate (matches === 1) agrees on; if they differ, or none
  // matches once, the row stays without one and the OK check refuses it.
  if (row.pattern === undefined && Array.isArray(r.candidates)) {
    const matching = new Set(r.candidates.filter((c) => c && c.matches === 1 && typeof c.pattern === 'string' && c.pattern).map((c) => c.pattern));
    if (matching.size === 1) row.pattern = [...matching][0];
    else row.candidatesNote = 'its candidates were not a single distinct match';
  }
  return row;
}

// ---- Carried rows -------------------------------------------------------------

const CARRY_LOCATOR = ['resultOffset', 'followRel32At', 'followRipDispAt'];
const NO_PATTERN_ROW = 'no pattern row';

// The carry report (the scanner's `carry` mode: each function key with no row on
// the target CL, re-resolved there with the pattern of its newest earlier row) as
// rows for the loader's component. spec.carry = { file, header }: the report, and
// the base header, whose rows give the owners an absent row lists when the entry
// names none. An entry is one (key, kind, fp) with the locator that was tried
// (pattern, resultOffset, followRel32At, followRipDispAt), the build it came from
// (fromCL, null when the key has no pattern row to try) and, for a global key,
// the owners that a newer absent row binds. A fresh scan row for a key always
// wins: its key gets no carried row. A carried absent row on a global key lists
// the entry's owners, else the owners the key's earlier rows name; a key with
// none gets no row and comes back in `absences`, for the write report.
// Returns { releases, absences }.
function carryRows(spec, dir, cl, components) {
  const { file, header } = spec.carry;
  if (typeof file !== 'string' || typeof header !== 'string') throw new MapError('spec.carry needs a file and a header');
  let report;
  try { report = JSON.parse(readFileSync(resolve(dir, file), 'utf8').replace(/^﻿/, '')); } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    throw new MapError(`${file} is not JSON: ${e.message}`);
  }
  if (!report || report.kind !== 'carry' || !Array.isArray(report.rows)) throw new MapError(`${file} is not a carry report (kind carry, rows array)`);
  if (cl !== undefined && report.cl !== undefined && Number(report.cl) !== Number(cl)) throw new MapError(`${file} is the carry report of CL-${report.cl}, not CL-${cl}`);
  const map = parse(readFileSync(resolve(dir, header), 'utf8'), 'the base header');
  const fresh = new Set();
  for (const c of components.values()) for (const rel of c.releases) for (const r of rel.rows) fresh.add(r.key);
  const byFrom = new Map(); // fromCL (null: no pattern row) -> rows
  const absences = [];
  for (const e of report.rows) {
    if (!e || typeof e.key !== 'string' || !e.key) throw new MapError(`${file}: an entry has no key`);
    const where = `${file}: ${e.key}`;
    if (!['match', 'none', 'ambiguous'].includes(e.result)) throw new MapError(`${where}: result ${JSON.stringify(e.result)} is not match, none or ambiguous`);
    if (e.kind === undefined || e.fp === undefined) throw new MapError(`${where}: the entry has no kind or fp`);
    const kind = kindOf(e.kind);
    const fp = numberOf(e.fp, `${where}: fp`);
    const from = e.fromCL === null ? null : numberOf(e.fromCL, `${where}: fromCL`, { lo: 1 });
    if (from === null && e.result === 'match') throw new MapError(`${where}: a match names no fromCL`);
    if (e.owners !== undefined && typeof e.owners !== 'string') throw new MapError(`${where}: owners ${JSON.stringify(e.owners)} is not a comma-separated string`);
    if (fresh.has(e.key)) continue;
    const row = { key: e.key, kind, fp };
    if (e.result === 'match' && e.matches === 1) {
      if (typeof e.pattern !== 'string' || !e.pattern) throw new MapError(`${where}: a match without a pattern; the map cannot carry it`);
      if (e.rva === undefined || e.rva === null) throw new MapError(`${where}: a match without an rva`);
      Object.assign(row, { result: 'OK', rva: e.rva, pattern: e.pattern });
      for (const f of CARRY_LOCATOR) {
        if (e[f] === undefined) continue;
        if (!Number.isInteger(e[f])) throw new MapError(`${where}: ${f} ${JSON.stringify(e[f])} is not an integer`);
        row[f] = e[f];
      }
    } else {
      const why = from === null ? NO_PATTERN_ROW : e.result === 'match' ? `${e.matches} matches` : (e.reason || e.result);
      Object.assign(row, { result: e.result === 'none' ? 'MISSING' : 'AMBIGUOUS', reason: from === null ? why : `carried from CL-${from}: ${why}` });
      if (isGlobalKind(kind)) {
        const named = e.owners ? e.owners.split(',').map((o) => o.trim()).filter(Boolean)
          : map.functions.filter((x) => x.key === e.key && x.owners && (cl === undefined || x.cl < cl)).flatMap((x) => x.owners);
        const owners = [...new Set(named)].sort(cmp);
        if (!owners.length) { absences.push({ key: e.key, fromCL: from, reason: `${why}; no earlier row names an owner, so no row is written` }); continue; }
        row.owners = owners;
      }
    }
    if (!byFrom.has(from)) byFrom.set(from, []);
    byFrom.get(from).push(row);
  }
  // One release per source CL, tagged with it; the keys with no pattern row to try ride in one of their own.
  const order = (x, y) => (x[0] === null) - (y[0] === null) || x[0] - y[0];
  return { releases: [...byFrom].sort(order).map(([from, rows]) => ({ tag: from === null ? 'no-pattern-row' : String(from), rank: 'current', fpAware: true, rows })), absences };
}

// spec: { cl, build, source, scans: [{ owner, tracked, tag, rank, fpAware, file }] },
// file being a harness JSON, read relative to `dir`. The CL and the build's stamp
// and size are the registry scan's `exe` block when the spec does not give them;
// `source` is the build's origin text (`steam_build 26271156`). Returns the
// schema 1 input.
export function assemble(spec, dir) {
  if (!spec || !Array.isArray(spec.scans) || !spec.scans.length) throw new MapError('the spec has no scans');
  const components = new Map();
  let exe = null;
  for (const s of spec.scans) {
    if (typeof s.owner !== 'string' || typeof s.file !== 'string') throw new MapError('a scan needs an owner and a file');
    const scan = JSON.parse(readFileSync(resolve(dir, s.file), 'utf8').replace(/^﻿/, ''));
    const name = scan.plugin?.name;
    if (s.owner !== 'ModLoader' && name !== undefined && name !== s.owner) throw new MapError(`${s.file} is the scan of plugin ${JSON.stringify(name)}, not ${JSON.stringify(s.owner)}`);
    if (scan.exe && s.owner === 'ModLoader') exe = scan.exe;
    if (!Array.isArray(scan.patterns)) throw new MapError(`${s.file} has no patterns array (not an sr-aobscan --json output?)`);
    if (!components.has(s.owner)) components.set(s.owner, { owner: s.owner, tracked: s.tracked !== false, releases: [] });
    const c = components.get(s.owner);
    if (c.tracked !== (s.tracked !== false)) throw new MapError(`${s.owner} is both tracked and not`);
    c.releases.push({ tag: s.tag, rank: s.rank, fpAware: s.fpAware !== false, ...(s.keySource === true ? { keySource: true, ...(typeof s.commit === 'string' ? { commit: s.commit } : {}) } : {}), rows: scan.patterns.map((r) => harnessRow(r, s.owner)).filter(Boolean) });
  }
  const cl = spec.cl ?? exe?.cl;
  let absences = [];
  if (spec.carry) {
    const carried = carryRows(spec, dir, cl, components);
    if (carried.releases.length) {
      if (!components.has('ModLoader')) components.set('ModLoader', { owner: 'ModLoader', tracked: true, releases: [] });
      components.get('ModLoader').releases.push(...carried.releases);
    }
    absences = carried.absences;
  }
  const input = { schema: 1, cl, components: [...components.values()] };
  if (absences.length) input.absences = absences;
  if (spec.build) input.build = spec.build;
  else if (exe && spec.source) input.build = { stamp: exe.imageStamp, size: exe.imageSize, source: spec.source };
  return input;
}

// ---- Completeness ------------------------------------------------------------

// Every function key with a row on an earlier CL must have a row on `cl`, present
// or absent, or else named in the write report's `absences` (a global key with no
// earlier owner gets no row; the report records it). Returns { missing: [key],
// line }; line is the one-line cause.
export function completeness(map, cl, absences = []) {
  const onCl = new Set([...map.functions.filter((r) => r.cl === cl).map((r) => r.key), ...absences.map((a) => a.key)]);
  const missing = [...new Set(map.functions.filter((r) => r.cl < cl && !onCl.has(r.key)).map((r) => r.key))].sort(cmp);
  const total = new Set(map.functions.filter((r) => r.cl < cl).map((r) => r.key)).size;
  const shown = missing.slice(0, 5).join(', ') + (missing.length > 5 ? `, +${missing.length - 5} more` : '');
  const line = missing.length
    ? `${missing.length} of ${total} function keys have no CL-${cl} row: ${shown}`
    : `all ${total} function keys with an earlier row have a CL-${cl} row`;
  return { missing, line };
}

// ---- The dedicated server -------------------------------------------------------

// The fp of the client's row for the one scoped key a server file carries: the fp is the
// request's fingerprint, not a property of the exe. The newest client build that has the key
// decides. Returns { fp } or { note } (no client row, or two fps on the newest build).
function clientFp(clientFeed, key) {
  const rows = (clientFeed?.functions ?? []).filter((r) => r.key === key && !r.absent && r.kind === KIND.ANY);
  if (!rows.length) return { note: `${key}: no client row to take its fp from; left out` };
  const newest = Math.max(...rows.map((r) => r.cl));
  const fps = [...new Set(rows.filter((r) => r.cl === newest).map((r) => r.fp))];
  return fps.length === 1 ? { fp: fps[0] } : { note: `${key}: the client's CL-${newest} rows have ${fps.length} fps; left out` };
}

// Writes one dedicated-server build into a server header. headerText: the header, or null for a new
// one. input: { build: { cl, stamp, size, buildId }, layout: the entries of an `sr-aobscan --layout --json`
// report or null, scan: the rows of an address-only `sr-aobscan --json` report or null }.
//   - a layout entry that resolved becomes a field row (a member key, `Class::Member`) or a size row
//     (a class name alone: offset 0, mask 0); one that did not is listed under `unplaced`, with no row;
//   - a scan row of kind 1 or 4 becomes an address-only function row; the scoped GObjects row (kind 6)
//     takes the row's own fp, else the client feed's, and is left out without one; every other scoped row is not a
//     server row (`skipped`); a row that did not resolve is listed under `unplaced`;
//   - base (a parsed server feed, the published file): every line of it is kept (importPublished);
//   - the same CL with another stamp or size is a hotfix: nothing is written for it, the existing build
//     line stays, and `hotfix` says so.
// A row already there with other values is a refusal, as for the client. Returns
// { map, text, added: { builds, fields, functions }, unplaced, skipped, hotfix, notes, problems, padded }; `padded` is for writePadded.
export function serverMode(headerText, input, { base = null, clientFeed = null } = {}) {
  const b = input.build ?? {};
  const cl = numberOf(b.cl, 'build.cl', { lo: 1 });
  const stamp = numberOf(b.stamp, 'build.stamp', { lo: 1 });
  const size = numberOf(b.size, 'build.size', { lo: 1 });
  if (!/^\d+$/.test(String(b.buildId ?? ''))) throw new MapError(`build.buildId ${JSON.stringify(b.buildId)} is not a Steam build id`);
  const out = { map: null, text: null, added: { builds: 0, fields: 0, functions: 0 }, unplaced: [], skipped: [], hotfix: null, notes: [], problems: [], padded: {} };
  let map = headerText === null ? emptyMap('server', cl) : parse(headerText, 'the header');
  if (map.flavour !== 'server') throw new MapError(`the server command writes a server header; this one is a ${map.flavour} map`);
  if (base) {
    const merged = importPublished(map, base);
    if (!merged.map) return { ...out, problems: merged.conflicts.map((c) => `base: ${c}`) };
    map = merged.map;
  }
  const old = map.builds.find((x) => x.cl === cl);
  if (old && (old.stamp !== stamp || old.size !== size)) {
    out.hotfix = { cl, kept: { stamp: hex8(old.stamp), size: hex8(old.size), source: old.source }, seen: { stamp: hex8(stamp), size: hex8(size), source: `server steam_build ${b.buildId}` } };
    out.notes.push(`CL-${cl} is in the file with another exe (stamp ${hex8(old.stamp)}, size ${hex8(old.size)}); the exe seen now (stamp ${hex8(stamp)}, size ${hex8(size)}) is a hotfix: nothing is written for it`);
    return { ...out, map, text: emit(map) };
  }
  const attempt = (fn) => {
    try { return fn(); } catch (e) {
      if (!(e instanceof MapError)) throw e;
      out.problems.push(e.message);
      return false;
    }
  };
  if (!old && attempt(() => addBuild(map, { cl, stamp, size, source: `server steam_build ${b.buildId}` }))) out.added.builds++;
  for (const k of [...(input.layout ?? [])].sort((x, y) => cmp(x.key, y.key))) {
    if (k.result !== 'OK') { out.unplaced.push({ key: k.key, result: k.result }); continue; }
    // A size that is still the SIMD register's, not the reflected struct's: no row.
    if (registerSized(k.key, k.size)) { out.notes.push(`${k.key}: the PDB size is the register's; no row`); continue; }
    const member = k.key.includes('::');
    if (member && !Number.isInteger(k.offset)) { out.problems.push(`${k.key}: the layout entry is OK without an offset`); continue; }
    const row = { key: k.key, cl, offset: member ? k.offset : 0, size: member ? k.size : wholeSize(k), mask: member ? (k.boolMask ?? 0) : 0 };
    // A params struct's row already published at its padded size stands.
    if (row.size !== k.size && map.fields.some((f) => f.key === row.key && f.cl === cl && f.offset === 0 && f.mask === 0 && f.size === k.size)) continue;
    if (row.size !== k.size) out.padded[k.key] = k.size;
    if (attempt(() => addField(map, row))) out.added.fields++;
  }
  for (const r of [...(input.scan ?? [])].filter((x) => typeof x?.key === 'string').sort((x, y) => cmp(x.key, y.key))) {
    if (r.result !== undefined && r.result !== 'OK') { out.unplaced.push({ key: r.key, result: r.result }); continue; }
    const kind = r.kind === undefined ? KIND.FUNCTION_START : attempt(() => kindOf(r.kind));
    if (kind === false) continue;
    let fp = 0;
    if (!isGlobalKind(kind)) {
      if (r.key !== SERVER_SCOPED_KEY) { out.skipped.push(r.key); continue; }
      // The server scanner reports the fp of the request itself; a report without one (the layout-less
      // fixtures) takes it from the client feed, as before.
      if (r.fp !== undefined) {
        fp = attempt(() => numberOf(r.fp, `${r.key}: fp`, { lo: 1 }));
        if (fp === false) continue;
      } else {
        const found = clientFp(clientFeed, r.key);
        if (found.note) { out.notes.push(found.note); continue; }
        fp = found.fp;
      }
    }
    const rva = attempt(() => numberOf(r.rva, `${r.key}: rva`, { lo: 1 }));
    if (rva === false) continue;
    if (attempt(() => addFunction(map, { key: r.key, kind, fp, cl, pattern: null, resultOffset: 0, followRel32At: -1, followRipDispAt: -1, rva }))) out.added.functions++;
  }
  if (out.problems.length) return out;
  return { ...out, map, text: emit(map) };
}

// The keys of a key list (union of parseKeys results) that have no row on `cl` in a server header:
// a function key needs a function row, a native or field key (a member, or a class name for its
// size) a field row. A server file has no absent rows, so a key with no row is a gap, and `required`
// marks nothing more here. FTransform::Translation and Scale3D have a row only when the scanner sized
// them from reflection (see serverMode), so they are not asked for. Returns { missing: [key], line }.
export function serverCompleteness(map, cl, keys) {
  const fn = (key) => map.functions.some((r) => r.key === key && r.cl === cl);
  const field = (key) => REFLECTED_SIZE_KEYS.has(key) || map.fields.some((r) => r.key === key && r.cl === cl);
  const missing = [...new Set([...[...keys.functions].filter((k) => !fn(k)), ...[...keys.native.keys(), ...keys.fields].filter((k) => !field(k))])].sort(cmp);
  const total = keys.functions.size + keys.native.size + keys.fields.size;
  const shown = missing.slice(0, 5).join(', ') + (missing.length > 5 ? `, +${missing.length - 5} more` : '');
  return { missing, line: missing.length ? `${missing.length} of ${total} keys have no CL-${cl} row in the server file: ${shown}` : `all ${total} keys have a CL-${cl} row in the server file` };
}

// A server key list is the layout scan's key file (one name per line: a class name, or Class::Member) or a
// plain key list (function / native / field lines), or both mixed. A bare name is a field key.
const layoutKeyLines = (text) => text.split(/\r?\n/).map((l) => (/^\s*(#|$)|^\s*(function|required|native|field) /.test(l) ? l : `field ${l.trim()}`)).join('\n');

// A feed file as rows: the unsigned text export-feed writes, or a signed file (its seq and sig lines
// are dropped, the signature is not checked here: the step that fetched it verified it).
function readFeedFile(path, what, opts = {}) {
  const text = readFileSync(path, 'utf8');
  return text.split('\n')[1]?.startsWith('seq\t') ? parseSignedFeedRows(text, `${what} ${path}`, opts) : parseFeed(text, `${what} ${path}`, opts);
}

// ---- Command line -------------------------------------------------------------

// The keys --held names for one of the two files (ci/held-keys.txt); none without --held.
function heldOf(o, file) {
  return o.held ? parseHeld(readFileSync(o.held, 'utf8'), o.held)[file] : new Set();
}

export function main(argv) {
  const [cmd, header, ...rest] = argv;
  const o = { keys: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i];
    if (!k?.startsWith('--') || rest[i + 1] === undefined) { process.stderr.write(`map-mode: bad argument ${k}\n`); return EXIT_ERROR; }
    if (k === '--keys') o.keys.push(rest[i + 1]);
    else o[k.slice(2)] = rest[i + 1];
  }
  if (cmd === 'complete' && header && o.cl) {
    try {
      // --report is the write report when it exists: its absences count as accounted for. The result is merged into it.
      const written = o.report && existsSync(o.report) ? JSON.parse(readFileSync(o.report, 'utf8').replace(/^\uFEFF/, '')) : {};
      const map = parse(readFileSync(header, 'utf8'), 'the header');
      const cl = numberOf(o.cl, '--cl', { lo: 1 });
      // A server header with a key list: each key of the list needs a row on the CL (a server file has no absent rows).
      // A held key is not asked for (--held).
      const held = heldOf(o, map.flavour === 'server' ? 'server' : 'client');
      let out;
      if (map.flavour === 'server' && o.keys.length) {
        const keys = unionKeys(o.keys.map((p) => parseKeys(layoutKeyLines(readFileSync(p, 'utf8')), p)));
        for (const key of held) { keys.functions.delete(key); keys.native.delete(key); keys.fields.delete(key); }
        out = serverCompleteness(map, cl, keys);
      } else out = completeness(map, cl, [...(Array.isArray(written.absences) ? written.absences : []), ...[...held].map((key) => ({ key }))]);
      if (o.report) writeFileSync(o.report, JSON.stringify({ ...written, ...out }, null, 2) + '\n');
      for (const k of out.missing) process.stderr.write(`missing: ${k}\n`);
      process.stdout.write(`${out.line}\n`);
      return out.missing.length ? EXIT_VIOLATION : EXIT_OK;
    } catch (e) {
      if (!(e instanceof MapError) && e.code !== 'ENOENT') throw e;
      process.stderr.write(`map-mode: ${e.message}
`);
      return EXIT_ERROR;
    }
  }
  if (cmd === 'assemble' && header && o.out) {
    try {
      const spec = JSON.parse(readFileSync(header, 'utf8').replace(/^﻿/, ''));
      if (o.carry && !o.base) throw new MapError('--carry needs --base <the loader header>');
      if (o.carry) spec.carry = { file: resolve(o.carry), header: resolve(o.base) };
      const input = assemble(spec, dirname(resolve(header)));
      writeFileSync(o.out, JSON.stringify(input, null, 2) + '\n');
      return EXIT_OK;
    } catch (e) {
      if (!(e instanceof MapError) && !(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e;
      process.stderr.write(`map-mode: ${e.message}\n`);
      return EXIT_ERROR;
    }
  }
  if (cmd === 'server' && header && o.cl) {
    try {
      if (!o.layout && !o.scan) throw new MapError('give --layout <layout.json> or --scan <scan.json>, or both');
      rmSync(paddedFile(header), { force: true });
      let scan = null;
      if (o.scan) {
        scan = JSON.parse(readFileSync(o.scan, 'utf8').replace(/^﻿/, '')).patterns;
        if (!Array.isArray(scan)) throw new MapError(`${o.scan} has no patterns array (not an sr-aobscan --json output?)`);
      }
      const input = {
        build: { cl: o.cl, stamp: o.stamp, size: o.size, buildId: o['build-id'] },
        layout: o.layout ? parseLayoutReport(readFileSync(o.layout, 'utf8'), o.layout) : null,
        scan,
      };
      const out = serverMode(existsSync(header) ? readFileSync(header, 'utf8') : null, input, {
        base: o.base ? readFeedFile(o.base, 'the base', { server: true }) : null,
        clientFeed: o['client-feed'] ? readFeedFile(o['client-feed'], 'the client feed') : null,
      });
      const report = { written: !!out.map, added: out.added, problems: out.problems, notes: out.notes, unplaced: out.unplaced, skipped: out.skipped, hotfix: out.hotfix };
      if (o.report) writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n');
      if (!out.map) {
        for (const p of out.problems) process.stderr.write(`refused: ${p}\n`);
        return EXIT_VIOLATION;
      }
      writeFileSync(header, out.text);
      writePadded(header, Number(o.cl), out.padded);
      for (const n of out.notes) process.stdout.write(`note: ${n}\n`);
      for (const u of out.unplaced) process.stdout.write(`no row: ${u.key} (${u.result})\n`);
      process.stdout.write(`map-mode server: ${out.added.builds} build lines, ${out.added.fields} field rows, ${out.added.functions} function rows added; ${out.unplaced.length} keys not placed, ${out.skipped.length} rows not for the server file${out.hotfix ? '; a hotfix exe: nothing written for it' : ''}\n`);
      return EXIT_OK;
    } catch (e) {
      if (!(e instanceof MapError) && !(e instanceof ParseError) && !(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e;
      process.stderr.write(`map-mode: ${e.message}\n`);
      return EXIT_ERROR;
    }
  }
  if (cmd !== 'write' || !header || !o.input) {
    process.stderr.write('usage: map-mode.mjs write <header> --input <observations.json> [--keys <keys.txt>]... [--report <file>] [--remeasure true] [--published <signed feed> [--retired <file>]] [--held <list>]\n'
      + '       map-mode.mjs assemble <scans.json> --out <observations.json> [--carry <carry.json> --base <header>]\n'
      + '       map-mode.mjs complete <header> --cl <CL> [--report <write report>] [--keys <keys.txt>]... [--held <list>]   (--keys: a server header only)\n'
      + '       map-mode.mjs server <server header> --cl <CL> --stamp <hex> --size <hex> --build-id <Steam build id> (--layout <layout.json> | --scan <scan.json>)\n'
      + '                         [--base <feed>] [--client-feed <feed>] [--report <file>]\n');
    return EXIT_ERROR;
  }
  try {
    const input = JSON.parse(readFileSync(o.input, 'utf8').replace(/^﻿/, ''));
    const keys = o.keys.map((p) => parseKeys(readFileSync(p, 'utf8'), p));
    // --published: the signed feed the header already carries (import-published); its rows are not pruned.
    let keep;
    if (o.published) {
      try {
        keep = keepPublished(readPublished(readFileSync(o.published), { where: o.published }),
          { retired: o.retired ? parseRowList(readFileSync(o.retired, 'utf8'), o.retired) : undefined });
      } catch (e) {
        if (!(e instanceof SignatureRefused)) throw e;
        process.stderr.write(`map-mode: refused: ${e.message}\n`);
        return EXIT_BAD_SIGNATURE;
      }
    } else if (o.retired) throw new MapError('--retired needs --published');
    // A held key (--held) is not observed: no new row for it, and nothing it reports refuses the write.
    const held = heldOf(o, 'client');
    const out = mapMode(readFileSync(header, 'utf8'), input, { keys, remeasure: o.remeasure === 'true', keep, held });
    const report = { written: !!out.map, added: out.added ?? 0, pruned: out.pruned ?? 0, problems: out.problems, notes: out.notes ?? [], alerts: out.alerts ?? [], absences: out.absences ?? [], patches: out.patches ?? [] };
    if (o.report) writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n');
    if (!out.map) {
      for (const p of out.problems) process.stderr.write(`refused: ${p}\n`);
      return EXIT_VIOLATION;
    }
    writeFileSync(header, out.text);
    for (const n of report.notes) process.stdout.write(`note: ${n}\n`);
    process.stdout.write(`map-mode: ${report.added} rows added, ${report.pruned} pruned, ${report.patches.length} untracked rows left for the pattern path\n`);
    return EXIT_OK;
  } catch (e) {
    if (!(e instanceof MapError) && !(e instanceof SyntaxError) && e.code !== 'ENOENT') throw e;
    process.stderr.write(`map-mode: ${e.message}\n`);
    return EXIT_ERROR;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(main(process.argv.slice(2)));
