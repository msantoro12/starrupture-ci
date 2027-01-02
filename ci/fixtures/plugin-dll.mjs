// A synthetic plugin DLL for the tests that read one statically.

const IMAGE_BASE = 0x180000000n;
export const SECTION_VA = 0x1000;
export const SECTION_RAW = 0x200;
const SECTION_SIZE = 0x600;

// A minimal x64 DLL: one section holding the GetPluginInfo stub (lea rax,[rip+disp32]; ret), the PluginInfo table,
// two strings and the export directory.
export function buildPe({ machine = 0x8664, characteristics = 0x2022, exports = ['GetPluginInfo', 'PluginInit', 'PluginShutdown'], stub = true, interfaceVersion = 73 } = {}) {
  const b = Buffer.alloc(SECTION_RAW + SECTION_SIZE);
  const rva = (x) => SECTION_VA + x;
  const at = (x) => SECTION_RAW + x;
  b.writeUInt16LE(0x5a4d, 0);
  b.writeUInt32LE(0x40, 0x3c);
  b.writeUInt32LE(0x4550, 0x40);
  b.writeUInt16LE(machine, 0x44);
  b.writeUInt16LE(1, 0x46);
  b.writeUInt16LE(240, 0x54);
  b.writeUInt16LE(characteristics, 0x56);
  const opt = 0x58;
  b.writeUInt16LE(0x20b, opt);
  b.writeBigUInt64LE(IMAGE_BASE, opt + 24);
  b.writeUInt32LE(16, opt + 108);
  b.writeUInt32LE(rva(0x200), opt + 112);
  b.writeUInt32LE(0x100, opt + 116);
  const sec = opt + 240;
  b.write('.all', sec);
  b.writeUInt32LE(SECTION_SIZE, sec + 8);
  b.writeUInt32LE(SECTION_VA, sec + 12);
  b.writeUInt32LE(SECTION_SIZE, sec + 16);
  b.writeUInt32LE(SECTION_RAW, sec + 20);
  // GetPluginInfo stub at 0: lea rax,[rip + (0x40 - 7)] ; ret
  if (stub) { b.set([0x48, 0x8d, 0x05], at(0)); b.writeInt32LE(0x40 - 7, at(3)); b[at(7)] = 0xc3; } else b.fill(0x90, at(0), at(8));
  b[at(0x10)] = 0xc3;
  b[at(0x20)] = 0xc3;
  // PluginInfo table at 0x40
  b.writeBigUInt64LE(IMAGE_BASE + BigInt(rva(0x100)), at(0x40));
  b.writeBigUInt64LE(IMAGE_BASE + BigInt(rva(0x110)), at(0x48));
  b.writeInt32LE(interfaceVersion, at(0x40 + 32));
  b.writeInt32LE(2, at(0x40 + 36));
  b.write('TestPlugin\0', at(0x100), 'latin1');
  b.write('1.2.3\0', at(0x110), 'latin1');
  // export directory at 0x200: functions at 0x240, names at 0x260, ordinals at 0x280, name text at 0x290
  b.writeUInt32LE(exports.length, at(0x200 + 20));
  b.writeUInt32LE(exports.length, at(0x200 + 24));
  b.writeUInt32LE(rva(0x240), at(0x200 + 28));
  b.writeUInt32LE(rva(0x260), at(0x200 + 32));
  b.writeUInt32LE(rva(0x280), at(0x200 + 36));
  let text = 0x290;
  exports.forEach((name, i) => {
    b.writeUInt32LE(rva(name === 'GetPluginInfo' ? 0 : 0x10), at(0x240 + i * 4));
    b.writeUInt32LE(rva(text), at(0x260 + i * 4));
    b.writeUInt16LE(i, at(0x280 + i * 2));
    b.write(`${name}\0`, at(text), 'latin1');
    text += name.length + 1;
  });
  return b;
}
