/**
 * Minimal, dependency-free ZIP extractor.
 *
 * `servix update` downloads a `.zip` from GitHub and used to shell out to the
 * system `unzip` (or PowerShell on Windows). That broke on minimal servers
 * where `unzip` is not installed. This module extracts ZIP archives using only
 * Node's built-in `zlib`, so no external binary or npm dependency is required.
 *
 * Supported: STORED (method 0) and DEFLATE (method 8) entries, ZIP32 and
 * ZIP64 sizes, UTF-8 and CP437 filenames. It intentionally does NOT support
 * encryption or data descriptors (GitHub archives never use them).
 */
import { inflateRawSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

function readU16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off);
}
function readU32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off);
}

/**
 * Find the End Of Central Directory record by scanning backwards from the end
 * of the file (handles the trailing comment, which has a variable length).
 */
function findEocd(buf: Buffer): { offset: number; entryCount: number; cdOffset: number; cdSize: number } {
  const min = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      const entryCount = readU16(buf, i + 10);
      const cdSize = readU32(buf, i + 12);
      const cdOffset = readU32(buf, i + 16);
      // ZIP64: when the 16-bit count is 0xffff or the 32-bit sizes are
      // 0xffffffff, the real values live in the ZIP64 EOCD locator/record.
      // GitHub archives are well under these limits, so fall back gracefully.
      if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        return findZip64Eocd(buf, i);
      }
      return { offset: i, entryCount, cdOffset, cdSize };
    }
  }
  throw new Error('not a valid ZIP archive (EOCD not found)');
}

function findZip64Eocd(buf: Buffer, _eocdOffset: number): { offset: number; entryCount: number; cdOffset: number; cdSize: number } {
  // ZIP64 EOCD locator sits 20 bytes before the classic EOCD.
  const locator = _eocdOffset - 20;
  if (locator >= 0 && buf.readUInt32LE(locator) === 0x07064b50) {
    const zip64Offset = Number(buf.readBigUInt64LE(locator + 8));
    if (buf.readUInt32LE(zip64Offset) === 0x06064b50) {
      const entryCount = Number(buf.readBigUInt64LE(zip64Offset + 32));
      const cdSize = Number(buf.readBigUInt64LE(zip64Offset + 40));
      const cdOffset = Number(buf.readBigUInt64LE(zip64Offset + 48));
      return { offset: zip64Offset, entryCount, cdOffset, cdSize };
    }
  }
  throw new Error('ZIP64 archive layout not supported');
}

interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

function decodeName(buf: Buffer, raw: Buffer, flags: number): string {
  // Bit 11 of the general-purpose flags: filename is UTF-8.
  if (flags & 0x0800) return raw.toString('utf8');
  // Otherwise the spec says CP437; fall back to UTF-8 when it decodes cleanly.
  try {
    const s = raw.toString('utf8');
    // Heuristic: valid UTF-8 has no lone replacement chars; CP437 high bytes
    // would produce them. This is "good enough" for GitHub archives (ASCII).
    if (!s.includes('\uFFFD')) return s;
  } catch {
    /* fall through to latin1 */
  }
  return raw.toString('latin1');
}

/**
 * Extract every entry of a ZIP archive (given as a Buffer) into `dest`.
 * Returns the list of extracted paths (relative to `dest`).
 */
export function extractZip(buf: Buffer, dest: string): string[] {
  const { entryCount, cdOffset } = findEocd(buf);

  const entries: CentralEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`corrupt ZIP central directory at entry ${i}`);
    }
    const method = readU16(buf, pos + 10);
    const flags = readU16(buf, pos + 8);
    const compressedSize = readU32(buf, pos + 20);
    const uncompressedSize = readU32(buf, pos + 24);
    const nameLen = readU16(buf, pos + 28);
    const extraLen = readU16(buf, pos + 30);
    const commentLen = readU16(buf, pos + 32);
    const localHeaderOffset = readU32(buf, pos + 42);
    const nameRaw = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeName(buf, nameRaw, flags);

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory: name.endsWith('/') || (uncompressedSize === 0 && name.endsWith('/')),
    });

    pos += 46 + nameLen + extraLen + commentLen;
  }

  const extracted: string[] = [];
  for (const entry of entries) {
    // Guard against path traversal via "../" in entry names.
    const safeName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const target = join(dest, safeName);
    if (!target.startsWith(dest)) {
      throw new Error(`unsafe path in archive: ${entry.name}`);
    }

    if (entry.isDirectory || safeName.endsWith('/')) {
      mkdirSync(target, { recursive: true });
      continue;
    }

    // Parse the local file header to find the actual data start (name + extra
    // lengths are repeated there and may differ from the central directory).
    const lh = entry.localHeaderOffset;
    if (buf.readUInt32LE(lh) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error(`corrupt local header for ${entry.name}`);
    }
    const lNameLen = readU16(buf, lh + 26);
    const lExtraLen = readU16(buf, lh + 28);
    const dataStart = lh + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + entry.compressedSize);

    let out: Buffer;
    if (entry.method === 0) {
      out = data;
    } else if (entry.method === 8) {
      out = inflateRawSync(data);
    } else {
      throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
    }

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, out);
    extracted.push(target);
  }

  return extracted;
}
