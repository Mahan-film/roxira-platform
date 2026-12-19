import { promisify } from 'util';
import * as zlib from 'zlib';

const deflateRawAsync = promisify(zlib.deflateRaw);

/**
 * Pure Node.js zero-dependency ZIP archive creator (PKZIP 2.0 format).
 * Deflates all entries asynchronously (off the main event loop) and writes valid
 * Local File Headers, Central Directory, and End of Central Directory record.
 * Completely compliant with unzip, 7z, Windows Explorer, macOS Archive Utility, and Python zipfile.
 */
export async function createZipBuffer(files: Record<string, string | Buffer | Uint8Array>): Promise<Buffer> {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  // Encode valid MS-DOS timestamp (UTC) so strict extractors do not warn on zero date/time.
  const now = new Date();
  const dosTime =
    ((now.getUTCFullYear() >= 1980 ? now.getUTCHours() : 0) << 11) |
    ((now.getUTCFullYear() >= 1980 ? now.getUTCMinutes() : 0) << 5) |
    Math.floor((now.getUTCFullYear() >= 1980 ? now.getUTCSeconds() : 0) / 2);
  const dosDate =
    (((Math.max(1980, now.getUTCFullYear()) - 1980) & 0x7f) << 9) |
    ((now.getUTCMonth() + 1) << 5) |
    now.getUTCDate();

  for (const [name, content] of Object.entries(files)) {
    if (!name || name.includes('\0') || name.startsWith('/') || name.includes('..')) {
      throw new Error(`Invalid ZIP entry name: "${name}"`);
    }
    const nameBuf = Buffer.from(name, 'utf-8');
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP entry name exceeds 65535 bytes: "${name}"`);
    }
    const dataBuf = Buffer.isBuffer(content)
      ? content
      : typeof content === 'string'
        ? Buffer.from(content, 'utf-8')
        : Buffer.from(content);

    const deflated = await deflateRawAsync(dataBuf);
    const useStore = deflated.length >= dataBuf.length;
    const payload = useStore ? dataBuf : deflated;
    const method = useStore ? 0 : 8;
    const crc = computeCrc32(dataBuf);

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // signature PK\x03\x04
    lh.writeUInt16LE(20, 4); // version needed (2.0)
    lh.writeUInt16LE(0x0800, 6); // general purpose flags (bit 11 = UTF-8 filename)
    lh.writeUInt16LE(method, 8); // compression method (0 = store, 8 = deflate)
    lh.writeUInt16LE(dosTime, 10); // file modification time
    lh.writeUInt16LE(dosDate, 12); // file modification date
    lh.writeUInt32LE(crc >>> 0, 14); // crc-32
    lh.writeUInt32LE(payload.length, 18); // compressed size
    lh.writeUInt32LE(dataBuf.length, 22); // uncompressed size
    lh.writeUInt16LE(nameBuf.length, 26); // file name length
    lh.writeUInt16LE(0, 28); // extra field length

    // Central directory header (46 bytes + name)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); // signature PK\x01\x02
    ch.writeUInt16LE(20, 4); // version made by
    ch.writeUInt16LE(20, 6); // version needed
    ch.writeUInt16LE(0x0800, 8); // general purpose flags (bit 11 = UTF-8 filename)
    ch.writeUInt16LE(method, 10); // compression method
    ch.writeUInt16LE(dosTime, 12); // file modification time
    ch.writeUInt16LE(dosDate, 14); // file modification date
    ch.writeUInt32LE(crc >>> 0, 16); // crc-32
    ch.writeUInt32LE(payload.length, 20); // compressed size
    ch.writeUInt32LE(dataBuf.length, 24); // uncompressed size
    ch.writeUInt16LE(nameBuf.length, 28); // file name length
    ch.writeUInt16LE(0, 30); // extra field length
    ch.writeUInt16LE(0, 32); // comment length
    ch.writeUInt16LE(0, 34); // disk number start
    ch.writeUInt16LE(0, 36); // internal file attributes
    ch.writeUInt32LE(0, 38); // external file attributes
    ch.writeUInt32LE(offset, 42); // relative offset of local header

    localHeaders.push(lh, nameBuf, payload);
    centralHeaders.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + payload.length;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const b of centralHeaders) {
    centralDirSize += b.length;
  }

  const entryCount = Object.keys(files).length;

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk where central dir starts
  eocd.writeUInt16LE(entryCount, 8); // number of central directory records on this disk
  eocd.writeUInt16LE(entryCount, 10); // total number of central directory records
  eocd.writeUInt32LE(centralDirSize, 12); // size of central directory
  eocd.writeUInt32LE(centralDirOffset, 16); // offset of start of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localHeaders, ...centralHeaders, eocd]);
}

/** Uses native zlib.crc32 when available (Node >= 20.15/22.2), with IEEE 802.3 fallback for Node 20.9-20.14. */
function computeCrc32(buf: Buffer): number {
  const nativeCrc32 = (zlib as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof nativeCrc32 === 'function') {
    return nativeCrc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
