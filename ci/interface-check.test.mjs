// Tests for the interface level check (ci/interface-check.mjs).
//
//   node --test ci/interface-check.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDll, checkHeaders, main } from './interface-check.mjs';
import { buildPe } from './fixtures/plugin-dll.mjs';

const loader = (min = 70, max = 84) => `#define PLUGIN_INTERFACE_VERSION_MIN ${min}\r\n#define PLUGIN_INTERFACE_VERSION_MAX ${max}\r\n`;
const sdk = (version, baseline) => `#define PLUGIN_INTERFACE_VERSION ${version}\n${baseline === undefined ? '' : `#define PLUGIN_INTERFACE_BASELINE ${baseline}\n`}`;

test('headers: an SDK newer than the loader passes with a notice when the baseline is accepted', () => {
  const r = checkHeaders(sdk(85, 75), loader());
  assert.equal(r.ok, true);
  assert.match(r.text, /^::notice::.*interface 85, newer than the loader's 84.*declare 75/);
});

test('headers: within range passes without a notice', () => {
  const r = checkHeaders(sdk(84, 75), loader());
  assert.equal(r.ok, true);
  assert.ok(!r.text.startsWith('::'));
});

test('headers: a baseline outside the range fails', () => {
  for (const l of [loader(70, 74), loader(76, 84)]) {
    const r = checkHeaders(sdk(85, 75), l);
    assert.equal(r.ok, false);
    assert.match(r.text, /^::error::INTERFACE VERSION MISMATCH: plugins declare 75 \(PLUGIN_INTERFACE_BASELINE\)/);
  }
});

test('headers: an SDK without a baseline is judged by its own version', () => {
  assert.equal(checkHeaders(sdk(84), loader()).ok, true);
  for (const v of [69, 85]) assert.equal(checkHeaders(sdk(v), loader()).ok, false);
});

test('headers: a value that cannot be read fails', () => {
  assert.equal(checkHeaders('', loader()).ok, false);
  assert.equal(checkHeaders(sdk(85, 'PLUGIN_INTERFACE_VERSION'), loader()).ok, false);
  assert.equal(checkHeaders(sdk(84, 75), '#define PLUGIN_INTERFACE_VERSION_MAX 84\n').ok, false);
});

test('dll: a declared level outside the range fails and names the plugin', () => {
  assert.equal(checkDll('Test.dll', buildPe({ interfaceVersion: 75 }), 70, 84).ok, true);
  const r = checkDll('Test.dll', buildPe({ interfaceVersion: 85 }), 70, 84);
  assert.equal(r.ok, false);
  assert.match(r.text, /^::error::INTERFACE VERSION MISMATCH: TestPlugin \(Test\.dll\) declares 85/);
});

test('dll: a level that cannot be read fails', () => {
  for (const bytes of [buildPe({ stub: false }), Buffer.from('not a dll')]) assert.equal(checkDll('Test.dll', bytes, 70, 84).ok, false);
});

test('main: writes min and max even on a mismatch, and checks every DLL it is given', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iface-'));
  try {
    const put = (name, data) => { writeFileSync(join(dir, name), data); return join(dir, name); };
    const out = put('out', '');
    const quiet = () => {};
    assert.equal(main(['headers', put('sdk.h', sdk(85)), put('loader.h', loader())], { GITHUB_OUTPUT: out }, quiet), 1);
    assert.equal(readFileSync(out, 'utf8'), 'min=70\nmax=84\n');
    const good = put('a.dll', buildPe({ interfaceVersion: 75 }));
    const bad = put('b.dll', buildPe({ interfaceVersion: 85 }));
    assert.equal(main(['dll', '70', '84', good], {}, quiet), 0);
    assert.equal(main(['dll', '70', '84', good, bad], {}, quiet), 1);
    assert.equal(main(['dll', '70', '84'], {}, quiet), 0, 'no DLL: the build step already failed');
    assert.equal(main(['dll', '', '', good], {}, quiet), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
