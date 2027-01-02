// Judges one launch for sr-pinned-launch.yml from the loader's log and boot.json.
// Prints counts, yes/no answers and a fixed reason code, never a line or a name from either file.
//
//   node ci/pinned-launch-judge.mjs <out folder>
//   node ci/pinned-launch-judge.mjs --install-code <rig-reason.txt>   the code of a failed install

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PINS = { loader: 'v1.29.0', cl: '128786', seq: '1798854318' };

export function judge(log, boot, pins = PINS) {
  const r = { init: false, errors: 0, fatals: 0, featuresOff: 0, crash: false, map: false, exitCode: null, reason: 'UNREADABLE' };
  if (typeof log !== 'string' || !log || !boot || typeof boot !== 'object') return r;
  const lines = log.split(/\r?\n/);
  const count = (rx) => lines.filter((l) => rx.test(l)).length;
  const has = (s) => lines.some((l) => l.includes(s));
  const initialized = count(/\[ModLoader\] Plugin initialized: /);
  r.init = initialized === 1;
  r.errors = count(/\[ERROR\s*\]/);
  r.fatals = count(/\[FATAL\s*\]/);
  // A feature is off by a miss (WARN) or because this build lacks what it lists (INFO): one
  // feature can log both, so count each plugin and title once.
  r.featuresOff = new Set(lines.map((l) => l.match(/\[Map\] (.*: feature ".*") (?:is off|is not in this game version): /)?.[1]).filter(Boolean)).size;
  const died = boot.crash_dialog !== null || !Array.isArray(boot.crash_files) || boot.crash_files.length > 0 || has('FATAL ENGINE CRASH');
  // The rig launches again after an early exit and clears the crash folders, so an earlier
  // attempt counts as a crash unless Steam's load error ended it.
  const attempts = Array.isArray(boot.attempts) && boot.attempts.length > 0
    && boot.attempts.every((a) => typeof a?.steam_load_error === 'boolean') ? boot.attempts : null;
  const lostEarlier = attempts !== null && attempts.slice(0, -1).some((a) => !a.steam_load_error);
  r.crash = died || lostEarlier;
  r.map = lines.some((l) => {
    const m = l.match(/\[VersionFeed\] Feed seq (\d+) \(key k2\): (\d+) rows from the feed/);
    return m !== null && m[1] === pins.seq && Number(m[2]) > 0;
  }) && count(new RegExp(`\\[VersionFeed\\]\\s+CL ${pins.cl} \\(this exe\\)`)) > 0;
  r.exitCode = Number.isInteger(boot.exit_code) ? boot.exit_code : null;
  const checks = [
    ['CRASH', !died],
    ['EARLIER_ATTEMPT_LOST', !lostEarlier],
    ['ATTEMPTS_UNREADABLE', attempts !== null],
    ['GAME_NOT_ALIVE', boot.alive_at_end === true && boot.exited_early === false],
    ['BOOT_NOT_FINISHED', Number.isInteger(boot.boot_finished_s)],
    ['LOADER_VERSION', has(`[init] Build: ${pins.loader} (client)`)],
    ['GAME_BUILD', lines.some((l) => l.includes('Game version OK: ') && new RegExp(`CL-${pins.cl}(?!\\d)`).test(l))],
    ['VERSION_MAP', r.map],
    ['PLUGIN_COUNT', initialized <= 1],
    ['PLUGIN_NOT_INITIALIZED', r.init],
    ['FATAL_LINES', r.fatals === 0],
    ['ERROR_LINES', r.errors === 0],
  ];
  r.reason = checks.find(([, ok]) => !ok)?.[0] ?? 'OK';
  return r;
}

// The reasons ci/client-rig-launch.ps1 gives for a failed install. Each must be the whole text:
// anything else is OTHER, so no part of a message reaches the log.
const INSTALL_REASONS = [
  ['LOGIN_REJECTED', /^Steam rejected the saved CI login: run steam-ci-login\.ps1 -Renew$/],
  ['RATE_LIMITED', /^Steam rate-limited the CI login; run the rig again later$/],
  ['NO_LICENSE', /^The CI Steam account does not own StarRupture \(app \d+\)$/],
  ['WRONG_BUILD', /^Steam installed the wrong thing for branch [\w.]+: branch '[\w.]*', build '\d*'$/],
  ['NOT_INSTALLED', /^The game client did not install$/],
];

export function installCode(text) {
  if (typeof text !== 'string') return 'OTHER';
  const reason = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  return INSTALL_REASONS.find(([, rx]) => rx.test(reason))?.[0] ?? 'OTHER';
}

export function report(r) {
  const yn = (v) => (v ? 'yes' : 'no');
  return [
    `Init finished: ${yn(r.init)}`, `ERROR lines: ${r.errors}`, `FATAL lines: ${r.fatals}`,
    `Features off: ${r.featuresOff}`, `Crash: ${yn(r.crash)}`, `Version map used: ${yn(r.map)}`,
    `Game exit code: ${r.exitCode ?? 'none'}`, `${r.reason === 'OK' ? 'PASS' : 'FAIL'} ${r.reason}`,
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--install-code') {
    let text = null;
    try { text = readFileSync(process.argv[3], 'utf8'); } catch { /* no reason was written: OTHER */ }
    console.log(installCode(text));
  } else {
    let r;
    try {
      const dir = process.argv[2];
      const boot = JSON.parse(readFileSync(join(dir, 'boot.json'), 'utf8').replace(/^\uFEFF/, ''));
      r = judge(readFileSync(join(dir, 'modloader.log'), 'utf8'), boot);
    } catch { r = judge('', null); }
    console.log(report(r));
    process.exitCode = r.reason === 'OK' ? 0 : 1;
  }
}
