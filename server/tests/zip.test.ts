import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractZip } from '../src/cli/zip.ts';

/**
 * Build a minimal, valid ZIP archive in memory (STORED + DEFLATE entries,
 * nested directories) to exercise the dependency-free extractor.
 */
function buildZip(files: { name: string; data: string; method?: 0 | 8 }[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.data, 'utf8');
    const method = f.method ?? 8;
    const compressed = method === 0 ? raw : deflateRawSync(raw);

    // Local file header
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); // time
    local.writeUInt32LE(0, 12); // date
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    chunks.push(local, nameBuf, compressed);

    // Central directory entry
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 12);
    cd.writeUInt32LE(0, 14);
    cd.writeUInt32LE(crc32(raw), 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra
    cd.writeUInt16LE(0, 32); // comment
    cd.writeUInt16LE(0, 34); // disk
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42); // local header offset
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdOffset = offset;
  const cdSize = central.reduce((n, b) => n + b.length, 0);

  // End of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, ...central, eocd]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

describe('extractZip', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'servix-zip-test-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('extracts DEFLATE and STORED entries with nested directories', () => {
    const zip = buildZip([
      { name: 'Servix-main/package.json', data: '{"name":"servix"}', method: 8 },
      { name: 'Servix-main/server/src/index.ts', data: 'console.log("hi")', method: 8 },
      { name: 'Servix-main/README.md', data: 'hello world', method: 0 },
      { name: 'Servix-main/empty/', data: '', method: 0 },
    ]);

    extractZip(zip, dir);

    expect(readFileSync(join(dir, 'Servix-main', 'package.json'), 'utf8')).toBe('{"name":"servix"}');
    expect(readFileSync(join(dir, 'Servix-main', 'server', 'src', 'index.ts'), 'utf8')).toBe('console.log("hi")');
    expect(readFileSync(join(dir, 'Servix-main', 'README.md'), 'utf8')).toBe('hello world');
    expect(existsSync(join(dir, 'Servix-main', 'empty'))).toBe(true);
  });

  it('rejects a path-traversal entry name', () => {
    const zip = buildZip([{ name: '../evil.txt', data: 'x', method: 0 }]);
    expect(() => extractZip(zip, dir)).toThrow(/unsafe path/i);
  });

  it('rejects a corrupt archive', () => {
    expect(() => extractZip(Buffer.from('not a zip'), dir)).toThrow(/not a valid ZIP/i);
  });
});
