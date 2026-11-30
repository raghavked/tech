/**
 * A zip archive written as a stream, with no dependency: every entry is stored (not
 * compressed) behind a local header that already carries its size and CRC-32, and the central
 * directory follows the last entry. Only the directory is held in memory, a few dozen bytes
 * per entry, so an archive of any size leaves as it is made. Past 65,535 entries or 4 GiB the
 * zip64 records are written, which every current unzip reads.
 *
 * `readZip` is the other direction for an archive held in a buffer: the tests read back what
 * was written, and it documents the layout for anyone who reads an export without Henosis.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** The CRC-32 a zip entry carries (IEEE 802.3, the one `cksum -o 3` and every unzip compute). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++)
    c = (CRC_TABLE[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const U32 = 0xffffffff;
const U16 = 0xffff;
/** Names are UTF-8 (general purpose bit 11). */
const FLAG_UTF8 = 0x0800;

interface Entry {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
}

function dosTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getUTCFullYear());
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

/** A path inside the archive: forward slashes, no leading slash, no `..`, no control characters. */
export function zipName(raw: string): string {
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => Array.from(p, (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join(""))
    .filter((p) => p !== "" && p !== "." && p !== "..");
  return parts.join("/") || "unnamed";
}

export class ZipWriter {
  private readonly entries: Entry[] = [];
  private offset = 0;
  private ended = false;

  /** `write` takes each chunk in order; a promise it returns is awaited (back-pressure). */
  constructor(private readonly write: (chunk: Buffer) => Promise<void> | void) {}

  /** How many entries were written so far. */
  get count(): number {
    return this.entries.length;
  }

  /** Bytes written so far. */
  get bytes(): number {
    return this.offset;
  }

  private async put(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    await this.write(chunk);
  }

  async add(rawName: string, content: Buffer | string, at: Date = new Date()): Promise<void> {
    if (this.ended) throw new Error("the archive is closed");
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    if (data.length >= U32) throw new Error(`${rawName} is too large for one archive entry`);
    const name = Buffer.from(zipName(rawName), "utf8");
    const { time, date } = dosTime(at);
    const entry: Entry = {
      name,
      crc: crc32(data),
      size: data.length,
      offset: this.offset,
      time,
      date,
    };
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(FLAG_UTF8, 6);
    head.writeUInt16LE(0, 8); // stored
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(entry.crc, 14);
    head.writeUInt32LE(entry.size, 18);
    head.writeUInt32LE(entry.size, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    await this.put(Buffer.concat([head, name]));
    if (data.length) await this.put(data);
    this.entries.push(entry);
  }

  /** Write the central directory; nothing is added after. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    const start = this.offset;
    for (const e of this.entries) {
      const far = e.offset >= U32;
      const extra = far ? Buffer.alloc(12) : Buffer.alloc(0);
      if (far) {
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(8, 2);
        extra.writeBigUInt64LE(BigInt(e.offset), 4);
      }
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0);
      head.writeUInt16LE((3 << 8) | 45, 4); // made on unix, by version 4.5
      head.writeUInt16LE(far ? 45 : 20, 6);
      head.writeUInt16LE(FLAG_UTF8, 8);
      head.writeUInt16LE(0, 10);
      head.writeUInt16LE(e.time, 12);
      head.writeUInt16LE(e.date, 14);
      head.writeUInt32LE(e.crc, 16);
      head.writeUInt32LE(e.size, 20);
      head.writeUInt32LE(e.size, 24);
      head.writeUInt16LE(e.name.length, 28);
      head.writeUInt16LE(extra.length, 30);
      head.writeUInt16LE(0, 32);
      head.writeUInt16LE(0, 34);
      head.writeUInt16LE(0, 36);
      head.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      head.writeUInt32LE(far ? U32 : e.offset, 42);
      await this.put(Buffer.concat([head, e.name, extra]));
    }
    const size = this.offset - start;
    const count = this.entries.length;
    const big = count >= U16 || start >= U32 || size >= U32;
    if (big) {
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0);
      rec.writeBigUInt64LE(44n, 4);
      rec.writeUInt16LE((3 << 8) | 45, 12);
      rec.writeUInt16LE(45, 14);
      rec.writeUInt32LE(0, 16);
      rec.writeUInt32LE(0, 20);
      rec.writeBigUInt64LE(BigInt(count), 24);
      rec.writeBigUInt64LE(BigInt(count), 32);
      rec.writeBigUInt64LE(BigInt(size), 40);
      rec.writeBigUInt64LE(BigInt(start), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeUInt32LE(0, 4);
      loc.writeBigUInt64LE(BigInt(this.offset), 8);
      loc.writeUInt32LE(1, 16);
      await this.put(Buffer.concat([rec, loc]));
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(Math.min(count, U16), 8);
    eocd.writeUInt16LE(Math.min(count, U16), 10);
    eocd.writeUInt32LE(Math.min(size, U32), 12);
    eocd.writeUInt32LE(Math.min(start, U32), 16);
    eocd.writeUInt16LE(0, 20);
    await this.put(eocd);
  }
}

/**
 * Read a stored-only archive back: every entry's name and bytes, each checked against the
 * CRC-32 its header carries. Throws on an archive it cannot read (a compressed entry, a bad sum).
 */
export function readZip(buf: Buffer): Map<string, Buffer> {
  let at = buf.length - 22;
  while (at >= 0 && buf.readUInt32LE(at) !== 0x06054b50) at--;
  if (at < 0) throw new Error("not a zip archive: no end record");
  let count = buf.readUInt16LE(at + 10);
  let start = buf.readUInt32LE(at + 16);
  if (count === U16 || start === U32) {
    const loc = at - 20;
    if (loc < 0 || buf.readUInt32LE(loc) !== 0x07064b50) throw new Error("zip64 locator missing");
    const rec = Number(buf.readBigUInt64LE(loc + 8));
    if (buf.readUInt32LE(rec) !== 0x06064b50) throw new Error("zip64 end record missing");
    count = Number(buf.readBigUInt64LE(rec + 32));
    start = Number(buf.readBigUInt64LE(rec + 48));
  }
  const out = new Map<string, Buffer>();
  let p = start;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    if (offset === U32) offset = Number(buf.readBigUInt64LE(p + 46 + nameLen + 4));
    if (method !== 0) throw new Error(`${name} is compressed; this reader takes stored entries`);
    if (buf.readUInt32LE(offset) !== 0x04034b50) throw new Error(`${name}: bad local header`);
    const dataAt = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(dataAt, dataAt + size);
    if (crc32(data) !== crc) throw new Error(`${name}: checksum does not match`);
    out.set(name, Buffer.from(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
