#!/usr/bin/env node
// rule3-decls.mjs: the arguments that hand the Plugin SDK's include folder to its Rule 3 checker
// (tools/rule3-check.mjs), only when the checker at the pinned SDK ref has the --decls option.
//
//   node ci/rule3-decls.mjs <checker> <include dir>
//       Prints "--decls" and then the folder, one per line, when the checker supports the option and
//       the folder exists; prints nothing otherwise (and says why on stderr). Always exits 0 unless
//       called wrongly (2), so the step that runs the checker goes on either way.
//
// Why a feature check: an older checker stops with "unknown argument --decls" (exit 2), and the SDK
// ref a run pins decides which checker runs, so the option cannot be passed always. The checker has
// no --help; run with no arguments it prints its usage line, which lists every option it takes.
// That run scans nothing. A checker whose usage line names --decls (and that does not call the
// option unknown) is passed it; a missing, broken or silent checker is not.

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const OPTION = '--decls';

// True when the usage or help text of `output` lists the option.
export function listsOption(output) {
  const text = String(output ?? '');
  if (/unknown argument --decls(?![\w-])/.test(text)) return false;
  return /(^|[\s\[])--decls(?=[\s\]=]|$)/.test(text);
}

// Runs the checker with no arguments (it only prints usage) and asks whether it lists --decls.
export function supportsDecls(checker, run = spawnSync) {
  if (!checker || !existsSync(checker)) return false;
  const r = run(process.execPath, [checker], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (!r || r.error || r.signal) return false;
  return listsOption(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
}

// The extra checker arguments: ['--decls', includeDir] or [].
export function declsArgs(checker, includeDir, run = spawnSync) {
  if (!includeDir || !existsSync(includeDir) || !statSync(includeDir).isDirectory()) return { args: [], why: `no include folder at ${includeDir}` };
  if (!supportsDecls(checker, run)) return { args: [], why: 'the checker at this Plugin SDK ref has no --decls option' };
  return { args: [OPTION, includeDir], why: '' };
}

function main(argv) {
  if (argv.length !== 2) { process.stderr.write('usage: rule3-decls.mjs <checker> <include dir>\n'); return 2; }
  const { args, why } = declsArgs(argv[0], argv[1]);
  if (why) process.stderr.write(`rule3-decls: ${why}; running the checker without it\n`);
  for (const a of args) process.stdout.write(`${a}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
