// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

/** An sfnt with one UTF-16BE family-name record, for setup's metadata parser. */
export function fontFixture(family: string): Buffer {
  const name = Buffer.from(family, 'utf16le').swap16();
  const bytes = Buffer.alloc(46 + name.length);
  bytes.writeUInt32BE(0x00010000, 0);
  bytes.writeUInt16BE(1, 4);
  bytes.write('name', 12, 'ascii');
  bytes.writeUInt32BE(28, 20);
  bytes.writeUInt32BE(18 + name.length, 24);
  bytes.writeUInt16BE(1, 30);
  bytes.writeUInt16BE(18, 32);
  bytes.writeUInt16BE(3, 34);
  bytes.writeUInt16BE(1, 36);
  bytes.writeUInt16BE(0x409, 38);
  bytes.writeUInt16BE(1, 40);
  bytes.writeUInt16BE(name.length, 42);
  name.copy(bytes, 46);
  return bytes;
}
