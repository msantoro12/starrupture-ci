// Tests for ci/sdk-wrapper-param-diff.mjs on small made-up dumps in Dumper-7's layout.
//
//   node --test ci/sdk-wrapper-param-diff.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'sdk-wrapper-param-diff.mjs');
const hex = (n, w = 4) => `0x${n.toString(16).toUpperCase().padStart(w, '0')}`;

// functions: [name, [[type, member, offset, size]], paramsSize, class = 'Thing']; ids: the Building ID numbers.
function dumpFiles({ functions, ids }) {
  const wrappers = functions.map(([name, , , cls = 'Thing']) => `// Function Game.${cls}.${name}
// (Native, Public)

void U${cls}::${name}(int32 Value)
{
	static class UFunction* Func = nullptr;

	Params::${cls}_${name} Parms{};

	UObject::ProcessEvent(Func, &Parms);
}

`).join('');
  const params = functions.map(([name, members, size, cls = 'Thing']) => `// Function Game.${cls}.${name}
// ${hex(size)} (${hex(size)} - 0x0000)
struct ${cls}_${name} final
{
public:
${members.map(([type, member, offset, bytes]) => `\t${type}     ${member};     // ${hex(offset)}(${hex(bytes)})(Parm, NativeAccessSpecifierPublic)`).join('\n')}
};
DUMPER7_ASSERTS_${cls}_${name};

`).join('');
  const enums = `// Enum Game.EBuildingID
// NumValues: 0x0002
enum class EBuildingID : uint8
{
${ids.map(([n, v]) => `\t${n}     = ${v},`).join('\n')}
};

`;
  return { 'Game_functions.cpp': wrappers, 'Game_parameters.hpp': params, 'Game_structs.hpp': enums };
}

const OLD = { functions: [
  ['SetCount', [['int32', 'Count', 0, 4]], 4],
  ['Same', [['int32', 'Value', 0, 4]], 4],
  ['Gone', [['int32', 'Value', 0, 4]], 4],
  ['Tick', [['int32', 'Delta', 0, 4]], 4],
], ids: [['Smelter', 1], ['Furnace', 2]] };
const NEW = { functions: [
  ['SetCount', [['int32', 'Count', 0, 4], ['int32', 'Extra', 4, 4]], 8],
  ['Same', [['int32', 'Value', 0, 4]], 4],
  ['Tick', [['float', 'Delta', 0, 4]], 4],
], ids: [['Smelter', 2], ['Furnace', 1]] };

const write = (root, files, cl) => {
  mkdirSync(join(root, 'SDK'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, 'SDK', name), `\uFEFF${text.replace(/\n/g, '\r\n')}`);
  writeFileSync(join(root, 'build_cl.txt'), `${cl}\r\n`);
};

// A scratch directory: a Game SDK repository with one commit per entry of `history`, the new dump and two mods.
function setup(t, { history = [[100, OLD]], cl = 200, next = NEW, server = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-param-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'game-sdk');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  for (const [n, dump] of history) {
    rmSync(join(repo, 'Client'), { recursive: true, force: true });
    write(join(repo, 'Client'), dumpFiles(dump), n);
    git('add', '-A');
    git('commit', '-q', '-m', `CL-${n}`, '--allow-empty');
  }
  for (const [n, dump] of server) {
    rmSync(join(repo, 'Server'), { recursive: true, force: true });
    write(join(repo, 'Server'), dumpFiles(dump), n);
    git('add', '-A');
    git('commit', '-q', '-m', `server CL-${n}`, '--allow-empty');
  }
  if (next) write(join(dir, 'new'), dumpFiles(next), cl);
  mkdirSync(join(dir, 'StarRupture-Plugin-Alpha', 'src'), { recursive: true });
  writeFileSync(join(dir, 'StarRupture-Plugin-Alpha', 'src', 'plugin.cpp'), [
    'void Run(SDK::UThing* thing) {', '  thing->SetCount(1);', '  auto id = SDK::EBuildingID::Smelter;', '  // thing->Gone(2);', '}', ''].join('\n'));
  mkdirSync(join(dir, 'StarRupture-Plugin-Beta'));
  writeFileSync(join(dir, 'StarRupture-Plugin-Beta', 'own.cpp'), 'void Own::Tick(float d) {}\nvoid f(Other* o) { o->Tick(1.f); }\n');
  return dir;
}

function run(dir, extra = []) {
  const report = join(dir, 'report.md');
  execFileSync(process.execPath, [script, '--new', join(dir, 'new'), '--sdk-repo', join(dir, 'game-sdk'), '--report', report,
    '--json', join(dir, 'report.json'), '--callers', join(dir, 'StarRupture-Plugin-Alpha'), '--callers', join(dir, 'StarRupture-Plugin-Beta'), ...extra], { windowsHide: true, stdio: 'pipe' });
  return readFileSync(report, 'utf8');
}
const section = (md, title) => (md.split(`### ${title}`)[1] ?? '').split('\n### ')[0];

test('changed parameters and renumbered enums are listed, and what the mods call is flagged', (t) => {
  const dir = setup(t);
  const md = run(dir);
  assert.match(md, /CL-100 to CL-200/);
  assert.ok(!/INCOMPLETE|not scanned:/.test(md), md);
  const called = section(md, 'Changed or removed functions our mods call');
  assert.match(called, /UThing::SetCount.*game writes past|UThing::SetCount.*paramsSize/);
  assert.match(called, /Alpha `src\/plugin\.cpp:2`/);
  assert.match(section(md, 'Renumbered enums'), /EBuildingID.*Smelter 1->2.*Alpha/);
  assert.match(section(md, 'Other removed functions'), /UThing::Gone/, 'a commented-out call is not a call');
  assert.ok(!md.includes('UThing::Same'), 'an unchanged function is not listed');
  const json = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  assert.equal(json.previous.cl, 100);
  assert.deepEqual(json.changed.map((c) => c.cpp).sort(), ['UThing::SetCount', 'UThing::Tick']);
});

test('a shared method name is set apart, and a mod\'s own method of that name is not a call', (t) => {
  const md = run(setup(t));
  const shared = section(md, 'Same method name, class not named by that mod');
  assert.match(shared, /UThing::Tick/);
  assert.match(shared, /Beta `own\.cpp:2`/);
  assert.ok(!shared.includes('own.cpp:1'), shared);
});

test('of two classes with a changed method of one name, only the one a mod names counts as called', (t) => {
  const both = (members, size) => ({ functions: ['Thing', 'Other'].map((cls) => ['SetCount', members, size, cls]), ids: OLD.ids });
  const dir = setup(t, { history: [[100, both([['int32', 'Count', 0, 4]], 4)]], next: both([['float', 'Count', 0, 4]], 4) });
  const md = run(dir);
  const called = section(md, 'Changed or removed functions our mods call');
  assert.match(called, /UThing::SetCount/);
  assert.ok(!called.includes('UOther::'), called);
  assert.match(section(md, 'Same method name, class not named by that mod'), /UOther::SetCount/);
  assert.match(md, /1 changed or removed functions they call, 1 more/);
});

test('the previous dump is the highest build below the new one', (t) => {
  const md = run(setup(t, { history: [[90, NEW], [100, OLD], [300, NEW], [200, NEW]] }));
  assert.match(md, /CL-100 to CL-200/);
});

test('it says so in the report, and exits 0, when there is nothing to compare or the script fails', (t) => {
  assert.match(run(setup(t, { history: [[200, OLD]] })), /No result: the Game SDK holds no client dump of a build before CL-200/);
  assert.match(run(setup(t, { next: null })), /No result: this run has no new dump/);
  const noRepo = setup(t);
  rmSync(join(noRepo, 'game-sdk'), { recursive: true, force: true });
  assert.match(run(noRepo), /No result: the diff script failed\./);
  assert.match(run(setup(t), ['--bogus', 'x']), /No result: the diff script failed\. unknown argument --bogus/);
});

test('a dump it cannot read fully is called incomplete, and a mod that is missing is named', (t) => {
  const dir = setup(t);
  writeFileSync(join(dir, 'new', 'SDK', 'Game_functions.cpp'), '// Function Game.Thing.SetCount\nnot a wrapper\n');
  const md = run(dir, ['--callers', join(dir, 'StarRupture-Plugin-Gamma')]);
  assert.match(md, /INCOMPLETE/);
  assert.match(md, /Sources not scanned: Gamma\./);
});

const SERVER = ['--side', 'server'];

test('the server side compares the two newest server dumps and flags the mods per class', (t) => {
  const dir = setup(t, { server: [[100, OLD], [200, NEW]] });
  const md = run(dir, SERVER);
  assert.match(md, /## Server SDK parameter diff: CL-100 to CL-200/);
  assert.ok(!/says nothing about|INCOMPLETE/.test(md), md);
  assert.match(section(md, 'Changed or removed functions our mods call'), /UThing::SetCount/);
  assert.match(md, /This pipeline makes none/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).server.runCl, 200);
  assert.ok(!run(dir).includes('Server SDK parameter diff'), 'the client side is unchanged by server dumps');
});

test('the server side leaves out a mod with no Server configuration, and names it', (t) => {
  const dir = setup(t, { server: [[100, OLD], [200, NEW]] });
  const project = (mod, configs) => writeFileSync(join(dir, mod, `${mod}.vcxproj`), configs.map((c) => `<ProjectConfiguration Include="${c}|x64">`).join('\r\n'));
  project('StarRupture-Plugin-Alpha', ['Client Release']);
  project('StarRupture-Plugin-Beta', ['Client Release', 'Server Release']);
  const md = run(dir, SERVER);
  assert.ok(!md.includes('Alpha `'), md);
  assert.match(md, /Client-only, so not scanned for the server \(no Server build configuration\): Alpha\./);
  assert.match(md, /scanned: Beta\./);
  assert.match(section(md, 'Same method name, class not named by that mod'), /Beta `own\.cpp:2`/);
  assert.match(run(dir), /Alpha `src\/plugin\.cpp:2`/, 'the client side still reads it');
});

test('a server dump that is missing for this build is said, and later builds are left out', (t) => {
  const md = run(setup(t, { server: [[90, OLD], [100, NEW], [300, OLD]] }), SERVER);
  assert.match(md, /CL-90 to CL-100/);
  assert.match(md, /holds no server dump of CL-200, this run's client build/);
});

test('with no new client dump the server side still compares, and says the build is not known', (t) => {
  const md = run(setup(t, { next: null, server: [[100, OLD], [200, NEW]] }), SERVER);
  assert.match(md, /CL-100 to CL-200/);
  assert.match(md, /build number could not be read/);
});

test('the server side says so, and exits 0, when there is no previous server dump or it fails', (t) => {
  assert.match(run(setup(t), SERVER), /## Server SDK parameter diff\n\nNo result: the Game SDK holds no server dump of CL-200 or an earlier build/);
  assert.match(run(setup(t, { server: [[200, NEW]] }), SERVER), /holds no previous server dump: CL-200 is the oldest/);
  const noRepo = setup(t);
  rmSync(join(noRepo, 'game-sdk'), { recursive: true, force: true });
  assert.match(run(noRepo, SERVER), /## Server SDK parameter diff\n\nNo result: the diff script failed\./);
  assert.match(run(setup(t), ['--side', 'both']), /No result: the diff script failed\. unknown side both/);
});

test('names that differ only in upper or lower case are listed, and the watched class is spelled out', (t) => {
  const member = (name) => `\tint32                                         ${name};     // 0x0000(0x0004)(NativeAccessSpecifierPublic)`;
  const classes = (cls, field, value) => ({
    'Game_classes.hpp': `// Class Game.${cls}
// 0x0004 (0x0004 - 0x0000)
class A${cls} final
{
public:
${member(field)}
};

// Enum Game.EColour
enum class EColour : uint8
{
\t${value}     = 0,
};
`,
  });
  const dir = setup(t);
  const write = (sdk, files) => Object.entries(files).forEach(([name, text]) => writeFileSync(join(sdk, name), text));
  write(join(dir, 'new', 'SDK'), classes('crpackagetransportreplicator', 'patch', 'red'));
  const previous = join(dir, 'game-sdk', 'Client', 'SDK');
  write(previous, classes('CrPackageTransportReplicator', 'PATCH', 'Red'));
  const git = (...args) => execFileSync('git', ['-C', join(dir, 'game-sdk'), '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { windowsHide: true });
  git('add', '-A');
  git('commit', '-q', '-m', 'classes');
  const md = run(dir);
  assert.match(md, /### Spelling of the class CrPackageTransportReplicator\n\n- CL-100: `CrPackageTransportReplicator`\n- CL-200: `crpackagetransportreplicator`\n/);
  assert.match(md, /### Names that differ only in upper or lower case \(3\)/);
  assert.match(md, /\| Class \|  \| `Game\.CrPackageTransportReplicator` \| `Game\.crpackagetransportreplicator` \|/);
  assert.match(md, /\| Member \| `Game\.crpackagetransportreplicator` \| `PATCH` \| `patch` \|/);
  assert.match(md, /\| Enum value \| `Game\.EColour` \| `Red` \| `red` \|/);
  const json = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  assert.equal(json.caseOnly.length, 3);
});

test('a dump without the watched class says so, and equal spellings list nothing', (t) => {
  const md = run(setup(t));
  assert.match(md, /- CL-100: `?not in this dump`?\n- CL-200: `?not in this dump`?/);
  assert.match(md, /differ only in upper or lower case \(0\)\n\nNone\./);
});

// The case-only rows for one extra file, committed as the previous dump and written as the new one.
function spelledTwice(t, file, was, now) {
  const dir = setup(t);
  writeFileSync(join(dir, 'game-sdk', 'Client', 'SDK', file), was);
  writeFileSync(join(dir, 'new', 'SDK', file), now);
  const git = (...args) => execFileSync('git', ['-C', join(dir, 'game-sdk'), '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { windowsHide: true });
  git('add', '-A');
  git('commit', '-q', '-m', 'types');
  run(dir);
  return JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).caseOnly
    .map((c) => [c.kind, c.owner, c.from.join(), c.to.join()]);
}

const field = (name) => `\tint32                                         ${name};     // 0x0000(0x0004)(Edit)`;

for (const header of ['BlueprintGeneratedClass', 'WidgetBlueprintGeneratedClass', 'AnimBlueprintGeneratedClass', 'RigVMBlueprintGeneratedClass', 'UserDefinedStruct', 'PropertyBag']) {
  test(`a ${header} header names a type, and its members are its own`, (t) => {
    // The type stands after a native struct, which must not take its members.
    const dump = (type, member) => `// ScriptStruct Game.Before
struct FBefore
{
${field('Kept')}
};

// ${header} Game.${type}
struct F${type}
{
${field(member)}
};
`;
    assert.deepEqual(spelledTwice(t, 'Extra_structs.hpp', dump('Thing', 'Amount'), dump('thing', 'amount')), [
      [header, '', 'Game.Thing', 'Game.thing'],
      ['Member', 'Game.thing', 'Amount', 'amount'],
    ]);
  });
}

test('a UserDefinedEnum header names an enum, and its values are its own', (t) => {
  const dump = (type, value) => `// UserDefinedEnum Game.${type}
enum class ${type} : uint8
{
\t${value}     = 0,
};
`;
  assert.deepEqual(spelledTwice(t, 'Extra_structs.hpp', dump('EMood', 'Calm'), dump('emood', 'calm')), [
    ['UserDefinedEnum', '', 'Game.EMood', 'Game.emood'],
    ['Enum value', 'Game.emood', 'Calm', 'calm'],
  ]);
});

test('a Blueprint local of a function is not called a parameter', (t) => {
  const dump = (parm, local) => `// Function Game.Thing.Do
struct Thing_Do final
{
public:
\tint32                                         ${parm};     // 0x0000(0x0004)(Parm)
\tint32                                         ${local};     // 0x0004(0x0004)(ZeroConstructor)
};
`;
  assert.deepEqual(spelledTwice(t, 'Extra_parameters.hpp', dump('Count', 'Temp'), dump('count', 'temp')), [
    ['Parameter', 'Game.Thing.Do', 'Count', 'count'],
    ['Local', 'Game.Thing.Do', 'Temp', 'temp'],
  ]);
});

test('a parameter note whose type ends in Function is not taken for a header', (t) => {
  const dump = (name) => `// Function Game.Thing.Do Now
struct Thing_DoNow final
{
public:
// EViewTargetBlendFunction                       BlendFunc                                              (Parm)
\tint32                                         ${name};     // 0x0000(0x0004)(Parm)
};
`;
  assert.deepEqual(spelledTwice(t, 'Extra_parameters.hpp', dump('Count'), dump('count')), [
    ['Parameter', 'Game.Thing.Do Now', 'Count', 'count'],
  ]);
});
