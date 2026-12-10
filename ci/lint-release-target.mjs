// Finds `gh release create` commands that name no `--target`.
//
//   node ci/lint-release-target.mjs <directory> [--ext .yml,.yaml,.sh,.mjs]
//
// Without `--target`, GitHub creates a new tag at the head of the default branch at the moment of the
// call. A release job that built an older commit (a re-run, a dispatch of another ref) then tags the
// wrong commit. The command prints one `file:line` per offender and exits 1 when there is one.
// Only the files directly inside the directory are read (a workflow folder, or any folder of scripts).
// A command continued over several lines (a trailing `\` or backtick) is read as one command and
// reported at the line it starts on. A comment line, and a trailing ` # ...` comment, is skipped.
// A script file (.mjs, .js, .cjs) is read for the spawn form instead: an arguments array that starts
// `'release', 'create'` (spawn, execFile and the like), whose array text must hold `'--target'`. A
// `*.test.mjs` file is skipped, because it holds fixture text. An array that spreads its flags from a
// variable has no literal `--target` and is reported.
// Out of scope: `gh.exe release create`, `gh api .../releases`, an action-gh-release `uses:` and a string
// command in a script, such as `execSync('gh release create ...')`, are not read.

import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CREATE = /\bgh\s+release\s+create\b/;
const TARGET = /(?:^|\s)--target(?:[\s=]|$)/;

// `line` without a trailing ` # comment` (a # inside quotes stays).
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

// [{ line, text, command }] of the commands in `text` that create a release and carry no --target.
// `text` is the line the command starts on, `command` all its lines.
export function findMissingTarget(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').map(stripComment);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    if (!CREATE.test(lines[i])) continue;
    let command = lines[i];
    let j = i;
    while (/[\\`]\s*$/.test(lines[j]) && j + 1 < lines.length) { j++; command += '\n' + lines[j]; }
    if (!TARGET.test(command)) found.push({ line: i + 1, text: lines[i].trim(), command });
  }
  return found;
}

const SCRIPT_EXTS = ['.mjs', '.js', '.cjs'];
const SPAWN_CREATE = /\[\s*(['"`])release\1\s*,\s*(['"`])create\2/g;
const SPAWN_TARGET = /(['"`])--target(?:=[^'"`]*)?\1/;

// [{ line, text, command }] of the spawn-form commands in script `text` (`['release', 'create', ...]`) that
// carry no `'--target'` in the array. `command` is the array text. A line that starts with `//` is skipped.
export function findMissingSpawnTarget(text) {
  const src = text.replace(/\r\n/g, '\n');
  const found = [];
  let m;
  SPAWN_CREATE.lastIndex = 0;
  while ((m = SPAWN_CREATE.exec(src))) {
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    if (/^\s*\/\//.test(src.slice(lineStart, m.index))) continue;
    let depth = 0;
    let end = m.index;
    for (; end < src.length; end++) {
      if (src[end] === '[') depth++;
      else if (src[end] === ']' && --depth === 0) break;
    }
    const command = src.slice(m.index, end + 1);
    if (!SPAWN_TARGET.test(command)) found.push({ line: src.slice(0, m.index).split('\n').length, text: src.slice(lineStart, src.indexOf('\n', m.index) < 0 ? undefined : src.indexOf('\n', m.index)).trim(), command });
  }
  return found;
}

// [{ file, line, text }] over the files of `dir` with one of the extensions. A script extension is read
// for the spawn form (and a `*.test.mjs` file is skipped), any other for the `gh release create` text form.
export function lintDirectory(dir, exts = ['.yml', '.yaml']) {
  exts = exts.map((e) => (e.startsWith('.') ? e : `.${e}`));
  const found = [];
  for (const name of readdirSync(dir).sort()) {
    const ext = extname(name);
    if (!exts.includes(ext)) continue;
    const script = SCRIPT_EXTS.includes(ext);
    if (script && /\.test\.[mc]?js$/.test(name)) continue;
    for (const f of (script ? findMissingSpawnTarget : findMissingTarget)(readFileSync(join(dir, name), 'utf8'))) found.push({ file: name, ...f });
  }
  return found;
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const extAt = args.indexOf('--ext');
  const exts = extAt >= 0 ? String(args[extAt + 1] ?? '').split(',').filter(Boolean) : undefined;
  const dir = args.find((a, i) => !a.startsWith('--') && (extAt < 0 || i !== extAt + 1));
  if (!dir) { console.error('usage: node ci/lint-release-target.mjs <directory> [--ext .yml,.yaml,.sh]'); process.exit(2); }
  const found = lintDirectory(dir, exts);
  for (const f of found) console.log(`${join(dir, f.file)}:${f.line}: gh release create without --target: ${f.text}`);
  if (found.length) process.exit(1);
}
