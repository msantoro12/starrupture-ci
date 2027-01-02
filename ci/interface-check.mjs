// The interface level check of sr-build-all.yml. A plugin declares the level it needs
// (PLUGIN_NEEDS_INTERFACE, PLUGIN_INTERFACE_BASELINE unless its project sets a higher one), not the
// version of the SDK header it was built with, and the loader refuses it only when that declared
// level is outside its [MIN, MAX].
//
//   node ci/interface-check.mjs headers <sdk plugin_interface.h> <loader plugin_interface.h>
//   node ci/interface-check.mjs dll <min> <max> [<plugin.dll> ...]
//
// `headers` judges the level a plugin declares by default and writes min and max to GITHUB_OUTPUT.
// `dll` reads the level each built DLL declares. Nothing is loaded or run.

import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isMain } from './layout-diff.mjs';
import { clean, parsePe, readDeclaredInterface } from './mod-index-intake.mjs';

const define = (text, name) => {
  const m = new RegExp(`^[ \\t]*#define[ \\t]+${name}[ \\t]+([0-9]+)`, 'm').exec(text);
  return m ? Number(m[1]) : null;
};

export function checkHeaders(sdkText, loaderText) {
  const min = define(loaderText, 'PLUGIN_INTERFACE_VERSION_MIN');
  const max = define(loaderText, 'PLUGIN_INTERFACE_VERSION_MAX');
  const version = define(sdkText, 'PLUGIN_INTERFACE_VERSION');
  // An SDK without a baseline has its plugins declare the header's own version.
  const hasBaseline = /^[ \t]*#define[ \t]+PLUGIN_INTERFACE_BASELINE\b/m.test(sdkText);
  const name = hasBaseline ? 'PLUGIN_INTERFACE_BASELINE' : 'PLUGIN_INTERFACE_VERSION';
  const declared = define(sdkText, name);
  const done = (ok, text) => ({ ok, min, max, text });
  if (min === null || max === null || declared === null) {
    return done(false, `::error::Could not read ${name} (SDK='${declared ?? ''}') or MIN/MAX (loader='${min ?? ''}'/'${max ?? ''}')`);
  }
  if (declared < min || declared > max) {
    return done(false, `::error::INTERFACE VERSION MISMATCH: plugins declare ${declared} (${name}) but the loader accepts [${min}, ${max}]; it will refuse them`);
  }
  if (version !== null && version > max) {
    return done(true, `::notice::The Plugin SDK is at interface ${version}, newer than the loader's ${max}. Plugins declare ${declared} unless their project needs more, so the loader still accepts them.`);
  }
  return done(true, `Interface version OK: plugins declare ${declared}, loader accepts [${min}, ${max}].`);
}

export function checkDll(file, bytes, min, max) {
  const fail = (text) => ({ ok: false, text: `::error::${text}` });
  let declared;
  try { declared = readDeclaredInterface(bytes, parsePe(bytes)); } catch (err) { return fail(`${file}: ${clean(err.message)}`); }
  if (declared === null) return fail(`${file}: could not read the interface level it declares (GetPluginInfo is not the expected simple stub)`);
  const who = declared.name ? `${declared.name} (${file})` : file;
  const v = declared.interfaceVersion;
  if (v < min || v > max) return fail(`INTERFACE VERSION MISMATCH: ${who} declares ${v} but the loader accepts [${min}, ${max}]; it will refuse it`);
  return { ok: true, text: `${who} declares interface ${v}, loader accepts [${min}, ${max}].` };
}

export function main(argv, env = process.env, log = console.log) {
  const [mode, ...rest] = argv;
  if (mode === 'headers' && rest.length === 2) {
    const r = checkHeaders(readFileSync(rest[0], 'utf8'), readFileSync(rest[1], 'utf8'));
    // Written before the verdict: the plugin jobs check their DLLs even when this fails.
    if (env.GITHUB_OUTPUT && r.min !== null && r.max !== null) appendFileSync(env.GITHUB_OUTPUT, `min=${r.min}\nmax=${r.max}\n`);
    log(r.text);
    return r.ok ? 0 : 1;
  }
  if (mode === 'dll' && rest.length >= 2) {
    const [min, max, ...files] = rest;
    if (!/^[0-9]+$/.test(min) || !/^[0-9]+$/.test(max)) {
      log(`::error::Could not read the loader's MIN/MAX (loader='${min}'/'${max}')`);
      return 1;
    }
    const results = files.map((f) => checkDll(basename(f), readFileSync(f), Number(min), Number(max)));
    for (const r of results) log(r.text);
    return results.every((r) => r.ok) ? 0 : 1;
  }
  log('::error::usage: interface-check.mjs headers <sdk.h> <loader.h> | dll <min> <max> [<plugin.dll> ...]');
  return 1;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
