// Tests for ci/retry.ps1, the retries of the loader downloads.
//
//   node --test ci/retry.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'retry.ps1');
const powershell = ['pwsh', 'powershell'].find((exe) => spawnSync(exe, ['-NoProfile', '-Command', '1'], { windowsHide: true }).status === 0);

// Runs `body` with retry.ps1 loaded and Start-Sleep recording the waits instead of waiting.
const run = (body) => {
  const file = join(mkdtempSync(join(tmpdir(), 'retry-')), 'run.ps1');
  writeFileSync(file, '﻿' + [
    "$ErrorActionPreference = 'Stop'; Set-StrictMode -Version Latest",
    'Add-Type -AssemblyName System.Net.Http',
    '$script:waits = @()',
    'function Start-Sleep { param($Seconds) $script:waits += $Seconds }',
    `. '${script}'`,
    // A failure with an HTTP answer, as the web cmdlets throw it.
    'function New-HttpFailure([int]$code) { $ex = [System.Exception]::new("HTTP $code"); Add-Member -InputObject $ex -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $code }); $ex }',
    '$script:tries = 0',
    body,
    'Write-Output ("tries=" + $script:tries)',
    "Write-Output ('waits=' + ($script:waits -join ','))",
  ].join('\n'));
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true });
  const get = (name) => new RegExp(`^${name}=(.*?)\\r?$`, 'm').exec(r.stdout)?.[1];
  return { r, text: `${r.stdout}\n${r.stderr}`, tries: Number(get('tries')), waits: get('waits'), got: get('got'), error: get('error') };
};
const attempt = (failure, succeedAt = 99) => `try { $v = Invoke-WithRetry { $script:tries++; if ($script:tries -lt ${succeedAt}) { throw ${failure} }; 'ok' }; Write-Output "got=$v" } catch { Write-Output ("error=" + $_.Exception.Message) }`;

test('retry: a transient failure is tried again with growing waits that add up to 10 minutes, then thrown as it came', { skip: !powershell }, () => {
  const x = run(attempt('(New-HttpFailure 503)'));
  assert.equal(x.waits, '15,30,60,120,180,195', x.text);
  assert.equal(x.waits.split(',').reduce((a, b) => a + Number(b), 0), 600);
  assert.equal(x.tries, 7);
  assert.equal(x.error, 'HTTP 503');
  const y = run(attempt('(New-HttpFailure 503)', 3));
  assert.equal(y.got, 'ok', y.text);
  assert.equal(y.waits, '15,30');
});

test('retry: 408, 429, 5xx and a request with no answer are transient', { skip: !powershell }, () => {
  for (const failure of [
    '(New-HttpFailure 408)', '(New-HttpFailure 429)', '(New-HttpFailure 500)', '(New-HttpFailure 502)',
    "([System.Net.Http.HttpRequestException]::new('no route'))",
    "([System.Threading.Tasks.TaskCanceledException]::new('timed out'))",
    "([System.IO.IOException]::new('connection reset'))",
    "([System.Exception]::new('send failed', [System.Net.Sockets.SocketException]::new(10054)))",
  ]) {
    const x = run(attempt(failure, 2));
    assert.equal(x.got, 'ok', `${failure}: ${x.text}`);
    assert.equal(x.tries, 2, failure);
  }
});

test('retry: a 404, a 401 and a local error fail at once', { skip: !powershell }, () => {
  for (const failure of ['(New-HttpFailure 401)', '(New-HttpFailure 403)', '(New-HttpFailure 404)', "([System.IO.DirectoryNotFoundException]::new('no folder'))", "'no commit'"]) {
    const x = run(attempt(failure));
    assert.equal(x.tries, 1, `${failure}: ${x.text}`);
    assert.equal(x.waits, '', failure);
    assert.ok(x.error, failure);
  }
});

test('retry: the calls of one step share the 10 minutes', { skip: !powershell }, () => {
  const x = run([attempt('(New-HttpFailure 503)'), attempt('(New-HttpFailure 503)')].join('\n'));
  assert.equal(x.waits, '15,30,60,120,180,195', x.text);
  assert.equal(x.tries, 8);
});

test('every step that loads retry.ps1 runs after its own job checked it out to that folder', () => {
  const file = join(dirname(script), '..', '.github', 'workflows', 'sr-client-check.yml');
  const jobs = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split(/\n(?=  [\w-]+:\n)/);
  let loads = 0;
  for (const job of jobs) {
    const steps = job.split(/\n(?=      - )/);
    steps.forEach((step, i) => {
      for (const [, folder] of step.matchAll(/^\s*\. \.\\([\w-]+)\\ci\\retry\.ps1\s*$/gm)) {
        loads++;
        const checkedOut = steps.slice(0, i).some((s) =>
          new RegExp(`^ +path: ${folder}$`, 'm').test(s) && /^ +sparse-checkout: \|\n(?: {12}.*\n)*? {12}ci\/retry\.ps1$/m.test(s));
        assert.ok(checkedOut, `${job.trim().split(':')[0]}: ${folder} is loaded without a checkout of ci/retry.ps1`);
      }
    });
  }
  assert.equal(loads, 3);
});
