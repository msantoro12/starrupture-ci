#!/usr/bin/env node
// Compare every generated function wrapper and enum of a new SDK dump with the previous
// game build's dump, and write a report that flags what our public mods name. A plugin compiled
// against the older dump passes ProcessEvent a parameter buffer with the older layout, and an
// enum read as a number keeps the older numbering.
//
//   node ci/sdk-wrapper-param-diff.mjs --new DIR --sdk-repo DIR --report FILE [--json FILE] [--callers DIR]... [--side server]
//
// --new       the new client dump: DIR/SDK/ and DIR/build_cl.txt.
// --sdk-repo  a git clone of the Game SDK. The previous dump is Client/SDK at the newest commit of
//             the highest build number (Client/build_cl.txt) below the new one. Nothing is checked out.
// --side      client (the default) or server. No server dump is made with the client one, so the
//             server side compares the Game SDK's two newest Server/SDK dumps up to the build of
//             --new, and says so when neither is of that build.
// --callers   one mod's sources; repeatable. A directory that is not there is listed as not scanned.
//             The server side leaves out a mod whose projects have no Server configuration.
//
// Report only: the exit code is 0 whatever happens, and the report says what could not be done.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const git = (cwd, args, input) =>
  execFileSync('git', ['-C', cwd, ...args], { input, maxBuffer: 1 << 30, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

const clean = (text) => text.replace(/^\uFEFF/, '').replace(/\r/g, '');
const DUMP_FILE = /_(functions\.cpp|parameters\.hpp|structs\.hpp|classes\.hpp)$/;

// The dump files of a commit, read from git objects.
function filesAt(repo, ref, tree) {
  const entries = git(repo, ['ls-tree', '-r', '-z', ref, '--', `${tree}/SDK`]).toString('utf8').split('\0').filter(Boolean)
    .map((l) => { const [meta, path] = l.split('\t'); return { sha: meta.split(' ')[2], path }; })
    .filter((e) => DUMP_FILE.test(e.path));
  if (!entries.length) return [];
  const buf = git(repo, ['cat-file', '--batch'], entries.map((e) => e.sha).join('\n') + '\n');
  let pos = 0;
  for (const e of entries) {
    const nl = buf.indexOf(10, pos);
    const size = Number(buf.toString('utf8', pos, nl).split(' ')[2]);
    e.text = clean(buf.toString('utf8', nl + 1, nl + 1 + size));
    pos = nl + 1 + size + 1;
  }
  return entries;
}

// The files under a directory whose path passes the filter, with forward slashes.
function filesUnder(dir, filter) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length).replace(/\\/g, '/').replace(/^\//, ''))
    .filter(filter).sort()
    .map((path) => ({ path, text: clean(readFileSync(join(dir, path), 'utf8')) }));
}

// The newest commit of the highest build of one tree (Client or Server) below `cl`, or null.
function previousDump(repo, cl, tree) {
  let best = null;
  for (const sha of git(repo, ['log', '--format=%H', 'HEAD', '--', tree]).toString().split('\n').filter(Boolean)) {
    let n;
    try { n = Number(git(repo, ['show', `${sha}:${tree}/build_cl.txt`]).toString().replace(/^\uFEFF/, '').trim() || NaN); } catch { continue; }
    if (n < cl && (!best || n > best.cl)) best = { sha, cl: n };
  }
  return best;
}

// Split a generated file into blocks that start at a "// Function X" style marker line.
function blocks(text, re) {
  const lines = text.split('\n');
  const starts = [];
  lines.forEach((l, i) => { const m = re.exec(l); if (m) starts.push({ i, kind: m[1], name: m[2].trim() }); });
  return starts.map((s, n) => ({ ...s, lines: lines.slice(s.i + 1, n + 1 < starts.length ? starts[n + 1].i : lines.length) }));
}

const MEMBER = /^\t(.+?)[ \t]+([^ \t;\[\]:]+)((?:\[[^\]]*\])*)([ \t]*:[ \t]*\d+)?;[ \t]*\/\/ 0x([0-9A-F]+)\(0x([0-9A-F]+)\)\((.*)\)[ \t]*$/;

function structBody(block, where, problems) {
  const s = { members: [], size: null, align: null, name: null, base: null };
  let inBody = false;
  for (const line of block.lines) {
    let m;
    if (!inBody) {
      if ((m = /^\/\/ 0x([0-9A-F]+) \(0x([0-9A-F]+) - 0x([0-9A-F]+)\)/.exec(line))) s.size = parseInt(m[2], 16);
      else if ((m = /^(?:struct|class)\s+(?:alignas\((0x[0-9A-F]+)\)\s+)?(\w+)(?:\s+final)?(?:\s*:\s*public\s+([\w:]+))?\s*$/.exec(line))) {
        s.align = m[1] ?? null; s.name = m[2]; s.base = m[3] ?? null; inBody = true;
      }
      continue;
    }
    if (line.startsWith('};')) break;
    if (!line.startsWith('\t')) continue;
    if ((m = MEMBER.exec(line))) {
      const [, type, name, dim, bits, off, size, flags] = m;
      if (/^(Pad_|BitPad_)/.test(name)) continue;
      const bit = /BitIndex: (0x[0-9A-F]+)/.exec(flags);
      s.members.push({ name, type: type.trim() + dim + (bits ? ' :1' : ''), offset: parseInt(off, 16), size: parseInt(size, 16), bit: bit ? bit[1] : null, flags });
    } else if (line.includes(';')) {
      problems.push(`${where}: unparsed member line: ${line.trim()}`);
    }
  }
  return s;
}

// Every name a dump declares, grouped by its spelling in lower case. The game compares names
// without case but keeps the spelling it registered first, so a plugin or a save that holds one
// as text can meet another spelling on another build. Members are grouped within their owner.
// The generator names a type's own class in its header, so Blueprint classes, user defined
// structs and enums and property bags are declared under other words than the native ones. The
// name is a dotted path, which tells a header from a "// EBlendFunction  Value" parameter note.
const HEADER = /^\/\/ (\w*Class|\w*Struct|\w*Enum|\w*Function|PropertyBag) ([^\s.]+\..+)$/;
// Always reported: a public mod depends on how this class is spelled.
const WATCHED = 'CrPackageTransportReplicator';

function readNames(files) {
  const names = new Map(); // "kind|owner|name" in lower case -> { kind, owner, spellings }
  const watched = new Set();
  const note = (kind, owner, name) => {
    const key = `${kind}|${owner}|${name}`.toLowerCase();
    if (!names.has(key)) names.set(key, { kind, owner, spellings: new Set() });
    names.get(key).spellings.add(name);
  };
  for (const f of files) {
    let head = null;
    for (const line of f.text.split('\n')) {
      let m;
      if ((m = HEADER.exec(line))) {
        head = { kind: m[1], name: m[2].trim() };
        note(head.kind, '', head.name);
        const leaf = head.name.slice(head.name.lastIndexOf('.') + 1);
        if (head.kind.endsWith('Class') && leaf.toLowerCase() === WATCHED.toLowerCase()) watched.add(leaf);
      } else if (!head) {
        continue;
      } else if (head.kind.endsWith('Enum')) {
        if ((m = /^\s+(\w+)\s*=\s*-?\d+/.exec(line))) note('Enum value', head.name, m[1]);
      } else if ((m = MEMBER.exec(line)) && !/^(Pad_|BitPad_)/.test(m[2])) {
        const kind = !head.kind.endsWith('Function') ? 'Member' : isParm({ flags: m[7] }) ? 'Parameter' : 'Local';
        note(kind, head.name, m[2]);
      }
    }
  }
  return { names, watched: [...watched].sort() };
}

// Names that both dumps have, spelled with other upper or lower case in one than in the other.
function caseOnly(da, db) {
  const out = [];
  for (const [key, a] of da.names) {
    const b = db.names.get(key);
    if (!b) continue;
    const from = [...a.spellings].sort(), to = [...b.spellings].sort();
    if (from.join() !== to.join()) out.push({ kind: a.kind, owner: b.owner, from, to });
  }
  return out;
}

function parseDump(files) {
  const dump = {
    ...readNames(files),
    wrappers: new Map(), types: new Map(), enums: new Map(), problems: [],
    cov: { headers: 0, processEventCalls: 0, wrappers: 0, paramStructs: 0, paramAsserts: 0 },
  };
  const params = new Map(); // "<package file>|<struct name>" -> struct
  const byFull = new Map(); // "Package.Class.Function" -> struct
  for (const f of files) {
    const pkg = f.path.split('/').pop().replace(/_(functions\.cpp|parameters\.hpp|structs\.hpp|classes\.hpp)$/, '');
    if (f.path.endsWith('_parameters.hpp')) {
      dump.cov.paramAsserts += (f.text.match(/^DUMPER7_ASSERTS_/gm) ?? []).length;
      for (const b of blocks(f.text, /^\/\/ (\w*Function) (.+)$/)) {
        const s = structBody(b, `${f.path} ${b.name}`, dump.problems);
        if (!s.name) { dump.problems.push(`${f.path} ${b.name}: no struct after header`); continue; }
        s.full = b.name; s.file = f.path;
        params.set(`${pkg}|${s.name}`, s);
        // Interface functions are repeated on every implementing class; their struct lives
        // with the interface's package, so it is also found by the function's full name.
        if (byFull.has(s.full)) dump.problems.push(`${f.path} ${b.name}: two params structs for one function`);
        byFull.set(s.full, s);
        dump.cov.paramStructs++;
      }
    } else if (f.path.endsWith('_structs.hpp') || f.path.endsWith('_classes.hpp')) {
      for (const b of blocks(f.text, /^\/\/ (\w*Struct|PropertyBag|\w*Enum) ([^\s.]+\..+)$/)) {
        if (!b.kind.endsWith('Enum')) {
          const s = structBody(b, `${f.path} ${b.name}`, []);
          if (s.name) dump.types.set(s.name, s);
        } else {
          const head = b.lines.find((l) => /^enum class /.test(l));
          if (!head) continue;
          const [, name, underlying] = /^enum class (\w+)(?:\s*:\s*(\w+))?/.exec(head);
          const values = [];
          for (const l of b.lines.slice(b.lines.indexOf(head) + 1)) {
            if (l.startsWith('};')) break;
            const m = /^\s*(\w+)\s*=\s*(-?\d+)/.exec(l);
            if (m) values.push([m[1], Number(m[2])]);
          }
          dump.enums.set(name, { underlying: underlying ?? 'int', values });
        }
      }
    }
  }
  for (const f of files) {
    if (!f.path.endsWith('_functions.cpp')) continue;
    const pkg = f.path.split('/').pop().replace(/_functions\.cpp$/, '');
    dump.cov.processEventCalls += (f.text.match(/(?:->|::)ProcessEvent\(/g) ?? []).length;
    for (const b of blocks(f.text, /^\/\/ (Function) (.+)$/)) {
      dump.cov.headers++;
      const flagLine = b.lines.find((l) => l.startsWith('// ('));
      const defAt = b.lines.findIndex((l) => /^\S.*\b\w+::\w+\(.*\)( const)?\s*$/.test(l) && !l.startsWith('//'));
      if (!flagLine || defAt < 0) { dump.problems.push(`${f.path} ${b.name}: no flag line or definition`); continue; }
      const def = b.lines[defAt];
      const m = /^(.*?)\s*\b(\w+)::(\w+)\((.*)\)( const)?\s*$/.exec(def);
      const end = b.lines.indexOf('}', defAt);
      const body = b.lines.slice(defAt, end).join('\n');
      const calls = (body.match(/(?:->|::)ProcessEvent\(/g) ?? []).length;
      if (calls !== 1) { dump.problems.push(`${f.path} ${b.name}: ${calls} ProcessEvent calls`); continue; }
      const used = /Params::(\w+) Parms\{\}/.exec(body);
      let ps = null;
      let borrowed = false;
      if (used) {
        ps = params.get(`${pkg}|${used[1]}`);
        if (!ps && byFull.get(b.name)?.name === used[1]) ps = byFull.get(b.name);
        if (!ps) {
          // Two assets with one class name: the generator emits one struct and both wrappers
          // name it, so take what the compiler would take, if there is exactly one.
          const same = [...params.values()].filter((p) => p.name === used[1]);
          if (same.length === 1) { ps = same[0]; borrowed = true; }
        }
        if (!ps) { dump.problems.push(`${f.path} ${b.name}: params struct ${used[1]} not found`); continue; }
        if (!borrowed && ps.full !== b.name) dump.problems.push(`${f.path} ${b.name}: params struct header says ${ps.full}`);
        if (ps.size === null) dump.problems.push(`${ps.file} ${ps.full}: no size`);
      } else if (!/ProcessEvent\(Func, nullptr\)/.test(body)) {
        dump.problems.push(`${f.path} ${b.name}: unknown parameter form`);
      }
      const w = {
        full: b.name, cpp: `${m[2]}::${m[3]}`,
        returns: m[1].replace(/^static\s+/, ''), args: m[4], isConst: !!m[5],
        flags: flagLine.slice(4, flagLine.lastIndexOf(')')).split(', '),
        size: ps ? ps.size : 0, align: ps ? ps.align : null, members: ps ? ps.members : [],
      };
      // One game function can have several wrappers (interface copies), so the C++ name is part of the key.
      const key = `${w.full} [${w.cpp}]`;
      if (dump.wrappers.has(key)) dump.problems.push(`${f.path} ${b.name}: duplicate key ${key}`);
      dump.wrappers.set(key, w);
      dump.cov.wrappers++;
    }
  }
  const c = dump.cov;
  if (!c.wrappers) dump.problems.push('coverage: no function wrapper was read');
  if (!dump.enums.size) dump.problems.push('coverage: no enum was read');
  if (c.wrappers !== c.processEventCalls) dump.problems.push(`coverage: ${c.wrappers} wrappers parsed, ${c.processEventCalls} ProcessEvent calls`);
  if (c.wrappers !== c.headers) dump.problems.push(`coverage: ${c.wrappers} wrappers parsed, ${c.headers} function headers`);
  if (c.paramStructs !== c.paramAsserts) dump.problems.push(`coverage: ${c.paramStructs} param structs parsed, ${c.paramAsserts} assert lines`);
  return dump;
}

// Names of the by-value structs and enums a parameter type pulls in, through bases and members.
function byValueTypes(dump, typeText, seen = new Set()) {
  // Pointers and class references carry no layout the caller depends on.
  const text = typeText.replace(/(?:class|struct)?\s*\w+\s*\*/g, '').replace(/T(?:SubclassOf|SoftObjectPtr|SoftClassPtr|WeakObjectPtr|LazyObjectPtr|ScriptInterface)<[^<>]*>/g, '');
  for (const name of text.match(/\b[FE]\w+/g) ?? []) {
    if (seen.has(name)) continue;
    const t = dump.types.get(name);
    if (!t && !dump.enums.has(name)) continue;
    seen.add(name);
    if (t) {
      if (t.base) byValueTypes(dump, t.base, seen);
      for (const m of t.members) byValueTypes(dump, m.type, seen);
    }
  }
  return seen;
}

// A by-value struct or enum of the same name that is different inside between two dumps.
function innerChange(name, da, db) {
  const ea = da.enums.get(name), eb = db.enums.get(name);
  if (ea && eb) {
    if (ea.underlying !== eb.underlying) return { field: 'innerLayout', from: `${name} : ${ea.underlying}`, to: `${name} : ${eb.underlying}` };
    const now = new Map(eb.values);
    const moved = ea.values.filter(([n, v]) => !/(_MAX|_Count)$/.test(n) && now.has(n) && now.get(n) !== v);
    if (moved.length) return { field: 'enumRenumbered', from: `${name}: ` + moved.slice(0, 4).map(([n, v]) => `${n}=${v}`).join(', '), to: moved.slice(0, 4).map(([n]) => `${n}=${now.get(n)}`).join(', ') + (moved.length > 4 ? ` (${moved.length} values)` : '') };
    const was = new Set(ea.values.map(([n]) => n));
    const added = eb.values.filter(([n]) => !was.has(n) && !/(_MAX|_Count)$/.test(n));
    return added.length ? { field: 'enumExtended', from: name, to: added.map(([n, v]) => `${n}=${v}`).slice(0, 6).join(', ') } : null;
  }
  const a = da.types.get(name), b = db.types.get(name);
  if (!a || !b) return null;
  // Names are left out of the slot list so that a pure rename is not a difference.
  const slots = (t) => t.members.map((m) => `${m.offset}+${m.size}${m.bit ?? ''}:${m.type}`).join(';');
  const at = new Map(b.members.map((m) => [m.name, m.offset]));
  const moved = a.members.filter((m) => at.has(m.name) && at.get(m.name) !== m.offset);
  if (a.size === b.size && a.base === b.base && slots(a) === slots(b) && !moved.length) return null;
  const what = moved.slice(0, 3).map((m) => `${m.name} 0x${m.offset.toString(16)}->0x${at.get(m.name).toString(16)}`).join(', ');
  return { field: 'innerLayout', from: `${name} size 0x${(a.size ?? 0).toString(16)}`, to: `size 0x${(b.size ?? 0).toString(16)}${what ? `; ${what}` : ''}` };
}

// Only members flagged Parm cross the ProcessEvent boundary. A Blueprint function's struct also
// lists its local variables, which the game keeps in its own frame.
const isParm = (m) => /\b(Parm|ReturnParm)\b/.test(m.flags);
const isOut = (m) => /\b(OutParm|ReturnParm)\b/.test(m.flags) && !/\bConstParm\b/.test(m.flags);
const extent = (w) => Math.max(0, ...w.members.filter(isParm).map((m) => m.offset + m.size));

function compare(a, b, da, db) {
  const changes = [];
  const add = (field, from, to, member, local) => changes.push({ field, ...(member ? { member } : {}), from, to, ...(local ? { local: true } : {}) });
  if (extent(a) !== extent(b)) add('parmsExtent', extent(a), extent(b));
  if (a.size !== b.size) add('paramsSize', a.size, b.size);
  if (a.align !== b.align) add('paramsAlign', a.align, b.align);
  const byName = new Map(b.members.map((m) => [m.name, m]));
  const gone = a.members.filter((m) => !byName.has(m.name));
  const aNames = new Set(a.members.map((m) => m.name));
  const fresh = b.members.filter((m) => !aNames.has(m.name));
  // Same slot, type and size under a new name is a rename, which ProcessEvent cannot see.
  for (const g of [...gone]) {
    const r = fresh.find((m) => m.offset === g.offset && m.size === g.size && m.type === g.type && m.bit === g.bit && isParm(m) === isParm(g));
    if (!r) continue;
    add('memberRenamed', g.name, r.name, g.name, !isParm(g));
    if (g.flags !== r.flags) add('memberFlags', g.flags, r.flags, r.name, !isParm(g));
    gone.splice(gone.indexOf(g), 1);
    fresh.splice(fresh.indexOf(r), 1);
  }
  const brief = (m) => `${m.type} @0x${m.offset.toString(16)}+0x${m.size.toString(16)} (${m.flags})`;
  for (const m of gone) add('memberRemoved', brief(m), null, m.name, !isParm(m));
  for (const m of fresh) add('memberAdded', null, brief(m), m.name, !isParm(m));
  for (const m of a.members) {
    const n = byName.get(m.name);
    if (!n) continue;
    const local = !isParm(m) && !isParm(n);
    if (m.offset !== n.offset) add('memberOffset', m.offset, n.offset, m.name, local);
    if (m.size !== n.size) add('memberSize', m.size, n.size, m.name, local);
    if (m.bit !== n.bit) add('memberBit', m.bit, n.bit, m.name, local);
    if (m.type !== n.type) add('memberType', m.type, n.type, m.name, local);
    if (m.flags !== n.flags) add('memberFlags', m.flags, n.flags, m.name, local);
    if (m.type === n.type && !local) {
      const inB = byValueTypes(db, n.type);
      for (const t of byValueTypes(da, m.type)) {
        const d = inB.has(t) && innerChange(t, da, db);
        if (d) add(d.field, d.from, d.to, m.name);
      }
    }
  }
  const ret = (w) => { const r = w.members.find((m) => /\bReturnParm\b/.test(m.flags)); return r ? `${r.type} @0x${r.offset.toString(16)}+0x${r.size.toString(16)}` : 'none'; };
  if (ret(a) !== ret(b)) add('returnValue', ret(a), ret(b));
  const flagsAdded = b.flags.filter((f) => !a.flags.includes(f));
  const flagsRemoved = a.flags.filter((f) => !b.flags.includes(f));
  if (flagsAdded.length || flagsRemoved.length) add('functionFlags', flagsRemoved, flagsAdded, null, [...flagsAdded, ...flagsRemoved].every((f) => f === 'HasDefaults'));
  const sig = (w) => `${w.returns} (${w.args})${w.isConst ? ' const' : ''}`;
  if (sig(a) !== sig(b)) add('cppSignature', sig(a), sig(b));
  return changes;
}

// What a plugin compiled with one build sees when it calls the function in a game of the other.
function classify(changes) {
  if (!changes.length) return null;
  const seen = changes.filter((c) => !c.local);
  const has = (...f) => seen.some((c) => f.includes(c.field));
  if (has('parmsExtent', 'memberOffset', 'memberSize', 'memberBit', 'memberAdded', 'memberRemoved', 'returnValue')) return 'layout';
  if (has('memberType')) return 'type';
  if (has('innerLayout')) return 'inner-layout';
  if (has('enumRenumbered')) return 'enum-renumbered';
  if (has('functionFlags')) return 'function-flags';
  if (has('memberFlags')) return 'member-flags';
  if (has('enumExtended')) return 'enum-extended';
  if (has('memberRenamed')) return 'name-only';
  return 'locals-only';
}

// Whether a plugin built with `plugin` hands a game running `game` too small a buffer.
function shortBuffer(plugin, game) {
  if (extent(game) <= plugin.size) return null;
  const writes = game.members.some((m) => isParm(m) && isOut(m) && m.offset + m.size > plugin.size);
  return writes ? 'game writes past the plugin buffer' : 'game reads past the plugin buffer';
}
// Enums present in both dumps whose value names moved to another number.
function renumberedEnums(da, db) {
  const out = [];
  for (const [name, ea] of da.enums) {
    const eb = db.enums.get(name);
    if (!eb) continue;
    const now = new Map(eb.values);
    const moved = ea.values.filter(([n, v]) => !/(_MAX|_Count)$/.test(n) && now.has(n) && now.get(n) !== v)
      .map(([n, v]) => ({ value: n, from: v, to: now.get(n) }));
    if (moved.length) out.push({ name, moved });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

// Every source line of the mods that names one of the wanted functions, its params struct or a
// wanted enum. Name matches only: the receiver's class is not checked. namesClass() says whether a
// mod names a class anywhere, which sets apart the functions that only share a method name.
// A mod whose Visual Studio projects declare no Server configuration is never built for a server.
// A mod with no project file is not known to be one, so it is scanned.
function clientOnly(dir) {
  const projects = filesUnder(dir, (p) => /\.vcxproj$/i.test(p));
  return projects.length > 0 && !projects.some((p) => /<ProjectConfiguration Include="[^"]*Server/.test(p.text));
}

function findCallers(dirs, functions, enums, serverSide) {
  const wanted = new Map(); // method -> Set of class names
  for (const cpp of functions) {
    const [c, m] = cpp.split('::');
    if (!wanted.has(m)) wanted.set(m, new Set());
    wanted.get(m).add(c);
  }
  const params = new Map(); // params struct name -> method
  for (const [method, classes] of wanted) for (const c of classes) params.set(`${c.slice(1)}_${method}`, method);
  const hits = { functions: new Map(), enums: new Map() };
  const scanned = [], missing = [], skipped = [];
  const sources = new Map(); // mod -> every capitalised name in its sources
  const hit = (map, key, where) => { if (!map.has(key)) map.set(key, []); map.get(key).push(where); };
  for (const dir of dirs) {
    const mod = basename(dir).replace(/^StarRupture-(Plugin-)?/, '');
    const files = existsSync(dir) ? filesUnder(dir, (p) => /\.(cpp|h|hpp|inl)$/i.test(p)
      && !/(^|\/)(\.git|SDK|Game SDK|GameSDK|StarRupture SDK|StarRupture-ImGui|imgui|third_party|external|vendor)\//i.test(p)) : [];
    if (!files.length) { missing.push(mod); continue; }
    if (serverSide && clientOnly(dir)) { skipped.push(mod); continue; }
    scanned.push(mod);
    sources.set(mod, new Set(files.flatMap((f) => f.text.replace(/\/\/.*$/gm, '').match(/\b[AU]?[A-Z]\w+/g) ?? [])));
    for (const f of files) {
      f.text.split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        const found = new Set();
        for (const m of code.matchAll(/(->|\.)\s*(\w+)\s*\(/g)) if (wanted.has(m[2])) found.add(m[2]);
        // Qualified: only by the function's own class, so a mod's own Foo::Tick is not one.
        for (const m of code.matchAll(/(\w+)\s*::\s*(\w+)\s*\(/g)) if (wanted.get(m[2])?.has(m[1])) found.add(m[2]);
        for (const m of code.matchAll(/GetFunction\(\s*"(\w+)"\s*,\s*"(\w+)"/g)) if (wanted.has(m[2])) found.add(m[2]);
        for (const m of code.matchAll(/(?:STR|TEXT|L)\(?\s*"(\w+)"/g)) if (wanted.has(m[1])) found.add(m[1]);
        for (const m of code.matchAll(/Params::(\w+)/g)) if (params.has(m[1])) found.add(params.get(m[1]));
        for (const method of found) hit(hits.functions, method, { mod, file: f.path, line: i + 1 });
        for (const name of new Set(code.match(/\bE\w+/g) ?? [])) if (enums.has(name)) hit(hits.enums, name, { mod, file: f.path, line: i + 1 });
      });
    }
  }
  const namesClass = (mod, cls) => sources.get(mod).has(cls) || sources.get(mod).has(cls.slice(1));
  return { hits, namesClass, scanned, missing, skipped };
}

const code = (s) => '`' + String(s).replace(/`/g, "'").replace(/\|/g, '\\|') + '`';
const ROWS = 200;
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.slice(0, ROWS).map((r) => `| ${r.join(' | ')} |`),
  ...(rows.length > ROWS ? [``, `${rows.length - ROWS} more are in the JSON file of this report.`] : [])];
const namedIn = (where) => {
  const list = where.slice(0, 3).map((w) => `${w.mod} ${code(`${w.file}:${w.line}`)}`);
  return list.join('<br>') + (where.length > 3 ? `<br>and ${where.length - 3} more lines` : '');
};
function describe(changes) {
  const short = (v) => { const s = Array.isArray(v) ? v.join(', ') : String(v); return s.length > 80 ? `${s.slice(0, 77)}...` : s; };
  const seen = changes.filter((c) => !c.local && c.field !== 'cppSignature');
  const list = (seen.length ? seen : changes).map((c) => `${c.field}${c.member ? ` ${c.member}` : ''}: ${c.from === null ? '' : `${short(c.from)} `}-> ${c.to === null ? 'gone' : short(c.to)}`);
  return list.slice(0, 4).map(code).join('<br>') + (list.length > 4 ? `<br>and ${list.length - 4} more` : '');
}

function diffDumps(da, db, callerDirs, serverSide) {
  const changed = [], removed = [];
  let common = 0, localsOnly = 0;
  for (const [key, a] of da.wrappers) {
    const b = db.wrappers.get(key);
    if (!b) { removed.push({ cpp: a.cpp, full: a.full }); continue; }
    common++;
    const changes = compare(a, b, da, db);
    const cls = classify(changes);
    if (!cls) continue;
    if (cls === 'locals-only') { localsOnly++; continue; }
    changed.push({ cpp: b.cpp, full: b.full, class: cls, size: [a.size, b.size], ...(cls === 'layout' ? { overflow: shortBuffer(a, b) } : {}), changes });
  }
  const added = [...db.wrappers.keys()].filter((k) => !da.wrappers.has(k)).length;
  const enums = renumberedEnums(da, db);
  const { hits, namesClass, scanned, missing, skipped } = findCallers(callerDirs, [...changed, ...removed].map((c) => c.cpp), new Set(enums.map((e) => e.name)), serverSide);
  for (const c of [...changed, ...removed]) {
    const [cls, method] = c.cpp.split('::');
    c.namedIn = (hits.functions.get(method) ?? []).map((w) => ({ ...w, classNamed: namesClass(w.mod, cls) }))
      .sort((x, y) => y.classNamed - x.classNamed);
    c.classNamed = c.namedIn.some((w) => w.classNamed);
  }
  for (const e of enums) e.namedIn = hits.enums.get(e.name) ?? [];
  const watched = [da.watched, db.watched];
  return { common, added, localsOnly, changed, removed, enums, watched, caseOnly: caseOnly(da, db), scanned, missing, skipped };
}

function render(d, previous, cl, problems, server) {
  const flagged = [...d.changed, ...d.removed.map((r) => ({ ...r, class: 'removed', changes: [] }))].filter((c) => c.namedIn.length);
  const flaggedEnums = d.enums.filter((e) => e.namedIn.length);
  const what = (c) => c.class === 'removed' ? 'the function is not in the new dump' : `${c.overflow ? `**${c.overflow}**<br>` : ''}${describe(c.changes)}`;
  const moved = (e) => e.moved.slice(0, 6).map((m) => code(`${m.value} ${m.from}->${m.to}`)).join(', ') + (e.moved.length > 6 ? ` and ${e.moved.length - 6} more` : '');
  const likely = flagged.filter((c) => c.classNamed);
  const nameOnly = flagged.filter((c) => !c.classNamed);
  const commit = (dump) => `Game SDK commit ${code(dump.sha.slice(0, 8))}`;
  const md = [`## ${server ? 'Server ' : ''}SDK parameter diff: CL-${previous.cl} to CL-${cl}`, '',
    `Report only, nothing in this run depends on it. Previous dump: ${commit(previous)}; new dump: ${server ? `${commit(server.latest)}. Server SDK.` : "this run's. Client SDK."}`, ''];
  if (server && server.runCl !== cl) md.push(server.runCl
    ? `**The Game SDK holds no server dump of CL-${server.runCl}, this run's client build. The builds compared here are earlier ones, so this says nothing about CL-${server.runCl}.**`
    : "**This run's build number could not be read; these are the two newest server dumps in the Game SDK.**", '');
  if (problems.length) md.push(`**INCOMPLETE: the dumps were not fully read (${problems.length} problems), so a change can be missing below.**`, '', ...problems.slice(0, 10).map((p) => `- ${code(p)}`), '');
  if (d.missing.length) md.push(`**Sources not scanned: ${d.missing.join(', ')}. Their calls are not flagged below.**`, '');
  md.push(`Functions: ${d.common} in both, ${d.changed.length} with changed parameters or flags, ${d.removed.length} removed, ${d.added} added (${d.localsOnly} more differ in Blueprint locals only). Renumbered enums: ${d.enums.length}.`,
    `**Flagged for our mods: ${likely.length} changed or removed functions they call, ${nameOnly.length} more that share only the method name, ${flaggedEnums.length} renumbered enums they name.**`, '');
  const spelled = (list) => list.length ? list.map(code).join(', ') : 'not in this dump';
  md.push(`### Spelling of the class ${WATCHED}`, '', `- CL-${previous.cl}: ${spelled(d.watched[0])}`, `- CL-${cl}: ${spelled(d.watched[1])}`, '',
    `### Names that differ only in upper or lower case (${d.caseOnly.length})`, '',
    ...(d.caseOnly.length ? table(['Kind', 'In', `CL-${previous.cl}`, `CL-${cl}`], d.caseOnly.map((c) => [c.kind, c.owner ? code(c.owner) : '', spelled(c.from), spelled(c.to)])) : ['None.']), '');
  const rows = (list) => table(['Function', 'What changed', 'Named in'], list.map((c) => [code(c.cpp), what(c), namedIn(c.namedIn)]));
  if (likely.length) md.push('### Changed or removed functions our mods call', '', ...rows(likely), '');
  if (nameOnly.length) md.push('### Same method name, class not named by that mod (check by eye)', '', ...rows(nameOnly), '');
  if (d.enums.length) md.push('### Renumbered enums', '', ...table(['Enum', 'Values (old->new)', 'Named in'], [...flaggedEnums, ...d.enums.filter((e) => !e.namedIn.length)].map((e) => [code(e.name), moved(e), e.namedIn.length ? namedIn(e.namedIn) : ''])), '');
  const others = d.changed.filter((c) => !c.namedIn.length);
  if (others.length) md.push('### Other changed functions', '', ...table(['Function', 'Kind', 'What changed'], others.map((c) => [code(c.cpp), c.class, what(c)])), '');
  const gone = d.removed.filter((c) => !c.namedIn.length);
  if (gone.length) md.push('### Other removed functions', '', gone.slice(0, ROWS).map((c) => code(c.cpp)).join(', ') + (gone.length > ROWS ? ` and ${gone.length - ROWS} more` : ''), '');
  md.push('### Limits', '',
    '- A flag is a name match in the source: the receiver class is not checked, and a call made some other way is missed. A call to an inherited function can sit in the name-only table.',
    `- Only the public default branches of these were scanned: ${d.scanned.join(', ') || 'none'}. Private mods and unreleased branches are not covered.`,
    ...(d.skipped.length ? [`- Client-only, so not scanned for the server (no Server build configuration): ${d.skipped.join(', ')}.`] : []),
    server ? '- The server dumps are the ones committed to the Game SDK. This pipeline makes none, so a build is compared only once its server dump is there.'
      : '- Client SDK only: the server SDK has its own report.',
    '- It compares declarations. The same types and sizes do not prove the game still does the same thing.');
  return md.join('\n') + '\n';
}

function options(argv) {
  const opt = { callers: [] };
  const names = { '--new': 'dir', '--sdk-repo': 'repo', '--report': 'report', '--json': 'json', '--side': 'side' };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--callers') opt.callers.push(argv[i + 1]);
    else if (names[argv[i]]) opt[names[argv[i]]] = argv[i + 1];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!['client', 'server'].includes(opt.side ?? 'client')) throw new Error(`unknown side ${opt.side}`);
  return opt;
}

function main(argv) {
  let reportPath = argv[argv.indexOf('--report') + 1];
  const title = argv[argv.indexOf('--side') + 1] === 'server' ? 'Server SDK' : 'SDK';
  const say = (text) => {
    const report = `## ${title} parameter diff\n\n${text}\n`;
    writeFileSync(reportPath, report);
    console.log(report);
  };
  try {
    const opt = options(argv);
    const clFile = join(opt.dir, 'build_cl.txt');
    const read = existsSync(clFile) ? clean(readFileSync(clFile, 'utf8')).trim() : '';
    const runCl = /^\d+$/.test(read) ? Number(read) : null;
    const dumpAt = (dump, tree) => parseDump(filesAt(opt.repo, dump.sha, tree));
    let cl, previous, da, db, server;
    if (opt.side === 'server') {
      const latest = previousDump(opt.repo, runCl === null ? Infinity : runCl + 1, 'Server');
      if (!latest) return say(`No result: the Game SDK holds no server dump${runCl === null ? '' : ` of CL-${runCl} or an earlier build`}.`);
      previous = previousDump(opt.repo, latest.cl, 'Server');
      if (!previous) return say(`No result: the Game SDK holds no previous server dump: CL-${latest.cl} is the oldest there is.`);
      cl = latest.cl;
      server = { latest, runCl };
      da = dumpAt(previous, 'Server');
      db = dumpAt(latest, 'Server');
    } else {
      if (runCl === null || !existsSync(join(opt.dir, 'SDK'))) return say('No result: this run has no new dump to compare (no SDK folder or build number).');
      cl = runCl;
      previous = previousDump(opt.repo, cl, 'Client');
      if (!previous) return say(`No result: the Game SDK holds no client dump of a build before CL-${cl}.`);
      da = dumpAt(previous, 'Client');
      db = parseDump(filesUnder(join(opt.dir, 'SDK'), (p) => DUMP_FILE.test(p)));
    }
    const problems = [...da.problems.map((p) => `CL-${previous.cl}: ${p}`), ...db.problems.map((p) => `CL-${cl}: ${p}`)];
    const d = diffDumps(da, db, opt.callers, !!server);
    const report = render(d, previous, cl, problems, server);
    writeFileSync(reportPath, report);
    if (opt.json) writeFileSync(opt.json, JSON.stringify({ previous, cl, ...(server ? { server } : {}), problems, ...d }, null, 1));
    console.log(report);
  } catch (e) {
    say(`No result: the diff script failed. ${String(e.message).split('\n')[0]}`);
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'sdk-wrapper-param-diff.mjs') main(process.argv.slice(2));
