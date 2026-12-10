// The log lines the client rig and its verdict read are pinned in ci/rig-pinned-lines.txt.
//
//   node --test ci/rig-pinned-lines.test.mjs
//
// The verdict (ci/verdict.ps1) and the rig launcher (ci/client-rig-launch.ps1) decide pass or fail by
// matching the wording of lines the loader, the game and Steam write. When the loader rewords one, the
// match quietly stops finding it (PR 176: `[LayoutCheck] SDK CL` became `table CL`). So the wording is
// one data file, and this test ties the file to the scripts both ways: a pattern a script reads that the
// file does not list fails, and a listed pattern no script reads any more fails. A change to a read is
// therefore always a change to the list.
//
// Data file: tab-separated lines `reader<TAB>pattern<TAB>emitter`, `#` starts a comment.
//   reader    the script that reads it (under ci/)
//   pattern   the regex text exactly as the script writes it between its quotes
//   emitter   who writes the line: loader (ModLoader.log), game (the game log), steam (Steam's logs),
//             verdict-set (a regex set the verdict builds from other patterns)

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ci = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

// Per script: which of its lines read a log, and the regexes there that read something else.
//   logLine   a source line is checked when it matches this
//   skip      regexes on those lines that read no log line (a file's content, a command argument): not pinned
const READERS = {
  'verdict.ps1': {
    logLine: /First-Match|\bRe\s*=|Re\s*=|-c?(?:not)?match|ReadyRegex/i,
    skip: [
      '^\\d+$', // the scan exit file holds a number
      '^\\d+(\\.\\d+)*$', // validates a version argument
      '^\\w+::\\w+$', // validates a key name
      '^compat-report-[A-Za-z0-9._-]+\\.json$', // validates a file name
      'CL-([1-9][0-9]{0,8})\\z', // reads a file name
      '^[1-9][0-9]{0,14}$', // validates an argument
      '^[0-9a-f]{64}$', // validates a digest
      '^[1-9][0-9]{0,8}$', // validates an argument
      '^[1-9][0-9]{0,12}$', // validates an argument
      '{SEQ}', // fills a template placeholder
      '{CL}', // fills a template placeholder
    ],
  },
  'client-rig-launch.ps1': {
    // Only the lines that match a log's text (the game log `$text`, Steam's output `$new`/`$all`).
    logLine: /\$(?:text|new|all)\s+-c?(?:not)?match/,
    skip: [],
  },
};

// The quoted literal at the start of `s` ('...' with '' for a quote, or "..." with backtick escapes), or null.
function literalAt(s) {
  const q = s[0];
  if (q !== "'" && q !== '"') return null;
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const c = s[i];
    if (q === "'" && c === "'") { if (s[i + 1] === "'") { out += "'"; i++; continue; } return out; }
    if (q === '"' && c === '`') { out += s[i] + (s[i + 1] ?? ''); i++; continue; }
    if (q === '"' && c === '"') return out;
    out += c;
  }
  return null;
}

// The regex literals a source line passes to a match: after -match/-notmatch/-cmatch, after First-Match $x,
// after `Re =` / `...Re = ` / `ReadyRegex =` (also inside `if (...) { 'a' } else { 'b' }`).
export function patternsOnLine(line) {
  const found = [];
  const add = (rest) => { const lit = literalAt(rest.trimStart()); if (lit !== null) found.push(lit); };
  for (const m of line.matchAll(/-c?(?:not)?match\s+(?=['"])/gi)) add(line.slice(m.index + m[0].length));
  for (const m of line.matchAll(/First-Match\s+\S+\s+(?=['"])/g)) add(line.slice(m.index + m[0].length));
  for (const m of line.matchAll(/(?:\bRe|\w+Re|\w+Regex)\s*=\s*(?:if\s*\([^)]*\)\s*\{\s*)?(?=['"])/g)) {
    add(line.slice(m.index + m[0].length));
    // the else branch of `if (...) { 'a' } else { 'b' }`
    const els = /else\s*\{\s*(?=['"])/.exec(line.slice(m.index));
    if (els) add(line.slice(m.index + els.index + els[0].length));
  }
  return found;
}

// [{ reader, pattern, line }] the scripts read today.
export function usedPatterns() {
  const out = [];
  for (const [reader, cfg] of Object.entries(READERS)) {
    read(join(ci, reader)).split('\n').forEach((text, i) => {
      if (/^\s*#/.test(text) || !cfg.logLine.test(text)) return;
      for (const pattern of patternsOnLine(text)) if (!cfg.skip.includes(pattern)) out.push({ reader, pattern, line: i + 1 });
    });
  }
  return out;
}

function pinnedPatterns() {
  const rows = [];
  read(join(ci, 'rig-pinned-lines.txt')).split('\n').forEach((text, i) => {
    if (!text.trim() || text.startsWith('#')) return;
    const [reader, pattern, emitter] = text.split('\t');
    rows.push({ reader, pattern, emitter, line: i + 1 });
  });
  return rows;
}

const key = (r) => `${r.reader}\t${r.pattern}`;

test('every log pattern the rig scripts read is pinned in rig-pinned-lines.txt', () => {
  const pinned = new Set(pinnedPatterns().map(key));
  const missing = usedPatterns().filter((u) => !pinned.has(key(u))).map((u) => `ci/${u.reader}:${u.line}: ${u.pattern}`);
  assert.deepEqual(missing, [], 'add these to ci/rig-pinned-lines.txt (reader, pattern, emitter)');
});

test('every pinned pattern is still read by its script', () => {
  const used = new Set(usedPatterns().map(key));
  const stale = pinnedPatterns().filter((p) => !used.has(key(p))).map((p) => `ci/rig-pinned-lines.txt:${p.line}: ${p.pattern}`);
  assert.deepEqual(stale, [], 'a script no longer reads these; remove them from ci/rig-pinned-lines.txt');
});

test('the pinned file is well formed: a known reader, a pattern and an emitter on every row, no duplicates', () => {
  const rows = pinnedPatterns();
  const emitters = new Set(['loader', 'game', 'steam', 'verdict-set']);
  const bad = [];
  for (const r of rows) {
    if (!(r.reader in READERS)) bad.push(`line ${r.line}: unknown reader ${r.reader}`);
    if (!r.pattern) bad.push(`line ${r.line}: no pattern`);
    if (!emitters.has(r.emitter)) bad.push(`line ${r.line}: emitter must be one of ${[...emitters].join(', ')}`);
    try { new RegExp(r.pattern.replace(/\(\?i\)/g, ''), ''); } catch (e) { if (r.reader !== 'verdict.ps1') bad.push(`line ${r.line}: ${e.message}`); }
  }
  assert.equal(new Set(rows.map(key)).size, rows.length, 'a pattern is listed twice');
  assert.deepEqual(bad, []);
});

test('the layout line the verdict reads accepts both wordings the loader has used', () => {
  const row = pinnedPatterns().find((p) => p.pattern.startsWith('\\[LayoutCheck\\] (?:SDK|table) CL'));
  assert.ok(row, 'the [LayoutCheck] line is pinned');
  const re = new RegExp(row.pattern);
  assert.ok(re.test('[LayoutCheck] SDK CL 1 against the game: 3 classes, 3 checked, 0 mismatched, 0 missing'));
  assert.ok(re.test('[LayoutCheck] table CL 1 against the game: 3 classes, 3 checked, 0 mismatched, 0 missing'));
});

test('the extractor reads the quoting forms the scripts use', () => {
  assert.deepEqual(patternsOnLine("    $x = First-Match $ml 'a\\(b' -Case"), ['a\\(b']);
  assert.deepEqual(patternsOnLine('    $x = First-Match $ml "Plugin info - Name: $esc," -Case'), ['Plugin info - Name: $esc,']);
  assert.deepEqual(patternsOnLine("    if ($l -match 'it''s' -or $l -notmatch 'z') { }"), ["it's", 'z']);
  assert.deepEqual(patternsOnLine("    @{ Kind = 'x'; Re = \"Plugin '([^']+)' CRASHED \" },"), ["Plugin '([^']+)' CRASHED "]);
  assert.deepEqual(patternsOnLine("    $fKeyRe = if ($fLive) { 'key k2\\)' } else { 'key [^,)]+, TEST KEY\\)' }"), ['key k2\\)', 'key [^,)]+, TEST KEY\\)']);
});
