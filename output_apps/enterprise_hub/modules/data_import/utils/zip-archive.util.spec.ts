import * as zlib from 'zlib';
import { createZipBuffer } from './zip-archive.util';

interface ZipEntry {
  name: string;
  method: number;
  crc32: number;
  dosTime: number;
  dosDate: number;
  content: Buffer;
}

function parseZipEntries(zip: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const dosTime = zip.readUInt16LE(offset + 10);
    const dosDate = zip.readUInt16LE(offset + 12);
    const crc32 = zip.readUInt32LE(offset + 14);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const uncompressedSize = zip.readUInt32LE(offset + 22);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zip.subarray(nameStart, nameStart + nameLen).toString('utf-8');
    const payload = zip.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? zlib.inflateRawSync(payload) : Buffer.from(payload);
    expect(content.length).toBe(uncompressedSize);
    entries.push({ name, method, crc32, dosTime, dosDate, content });
    offset = dataStart + compressedSize;
  }
  expect(zip.readUInt32LE(offset)).toBe(0x02014b50); // Central directory follows
  return entries;
}

describe('createZipBuffer (Zero-dependency ZIP archive generator)', () => {
  it('round-trips multiple UTF-8 and JSON files with valid CRC-32 and MS-DOS dates', async () => {
    const files = {
      'customers.csv': 'id,name,role\n1,شرکت آلفا,customer\n2,شرکت بتا,supplier',
      'invoices.csv': 'id,number,amount\nINV-001,1001,15000000',
      'metadata.json': JSON.stringify({ version: '1.0', tenantId: 'tenant-123' }),
    };

    const zipBuffer = await createZipBuffer(files);
    const entries = parseZipEntries(zipBuffer);
    expect(entries).toHaveLength(3);

    for (const entry of entries) {
      const expected = Buffer.from(files[entry.name as keyof typeof files], 'utf-8');
      expect(entry.content.equals(expected)).toBe(true);
      expect(entry.dosDate).toBeGreaterThan(0);
      if (typeof (zlib as { crc32?: (d: Buffer) => number }).crc32 === 'function') {
        expect(entry.crc32).toBe((zlib as { crc32: (d: Buffer) => number }).crc32(expected) >>> 0);
      }
    }
  });

  it('handles empty and binary buffers cleanly', async () => {
    const binary = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const zipBuffer = await createZipBuffer({
      'empty.txt': '',
      'bin.dat': binary,
    });

    const entries = parseZipEntries(zipBuffer);
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.name === 'empty.txt')?.content.length).toBe(0);
    expect(entries.find((e) => e.name === 'bin.dat')?.content.equals(binary)).toBe(true);
  });

  it('rejects path-traversal entry names', async () => {
    await expect(createZipBuffer({ '../evil.txt': 'x' })).rejects.toThrow(/Invalid ZIP entry name/);
    await expect(createZipBuffer({ '/abs.txt': 'x' })).rejects.toThrow(/Invalid ZIP entry name/);
  });
});
