// ---------------------------------------------------------------------------
// zip.mjs - the one ZIP writer. The release download (tools/release.mjs) and a
// fight sent to the project (src/submit.mjs) are both written here; each used
// to carry a copy of its own.
//
// The base format (APPNOTE 4.3): each entry's local header and bytes, then the
// central directory, then its end record. An entry is deflated (node:zlib,
// raw) unless that would not make it smaller, when it is stored; names are
// UTF-8 (flag bit 11). No zip64: more than 65,534 entries, or 4 GB in one
// entry or in all, is refused.
//
//   zipBytes(entries, { date, local, level }) -> Buffer
//     entries  [{ name, data, mode? }], written in the order given. `data` is
//              a Buffer, bytes or text; `name` a relative path of plain parts,
//              each name once. `mode` - a UNIX st_mode such as 0o100755 - goes
//              into the entry's external attributes under "made by UNIX",
//              which is what makes an extractor restore it (an executable
//              script); an entry with none is made by MS-DOS, attributes 0.
//     date     the one time every entry carries: a Date, epoch ms or ISO text,
//              now when not given. The same entries, date and options make the
//              same bytes.
//     local    false (the default): the date's UTC fields, so the bytes do not
//              depend on the time zone of the machine that wrote them - what a
//              bundle whose SHA-256 a receipt holds needs. true: its local
//              fields, which is how an extractor reads a zip's time back - what
//              a download wants.
//     level    the deflate level, 0-9 (default: zlib's own)
//   Throws ZipError; `tooBig` is set when what is refused is a size.
//
//   crc32(bytes)  the CRC-32 zip, gzip and PNG share (0xEDB88320, reflected).
//                 node:zlib has one only from Node 22, and the bench runs on 18.
//   dosStamp(date, { local }) -> { time, day }  the MS-DOS time and date a zip
//                 entry carries, clamped to what they can hold (1980 to 2107,
//                 even seconds)
//   toBytes(data) a Buffer of a Buffer, bytes or text; null for anything else
// ---------------------------------------------------------------------------

import { deflateRawSync } from 'node:zlib';

export class ZipError extends Error {
  constructor(message, { tooBig = false } = {}) {
    super(message);
    this.name = 'ZipError';
    this.tooBig = tooBig;
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function dosStamp(date, { local = false } = {}) {
  let d = date instanceof Date ? date : new Date(date ?? Date.now());
  const year = (x) => (local ? x.getFullYear() : x.getUTCFullYear());
  if (!Number.isFinite(d.getTime()) || year(d) < 1980) d = local ? new Date(1980, 0, 1) : new Date(Date.UTC(1980, 0, 1));
  if (year(d) > 2107) d = local ? new Date(2107, 11, 31, 23, 59, 58) : new Date(Date.UTC(2107, 11, 31, 23, 59, 58));
  const [h, mi, s, y, mo, da] = local
    ? [d.getHours(), d.getMinutes(), d.getSeconds(), d.getFullYear(), d.getMonth(), d.getDate()]
    : [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  return { time: (h << 11) | (mi << 5) | (s >> 1), day: ((y - 1980) << 9) | ((mo + 1) << 5) | da };
}

export function toBytes(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

const count = (n) => Number(n).toLocaleString('en-US');

export function zipBytes(entries, { date = null, local = false, level = undefined } = {}) {
  if (!Array.isArray(entries) || !entries.length) throw new ZipError('A zip needs at least one file.');
  if (entries.length > 0xfffe) throw new ZipError(`A zip of ${count(entries.length)} files is past what this writer makes.`, { tooBig: true });
  const { time, day } = dosStamp(date, { local });
  const locals = [];
  const centrals = [];
  const seen = new Set();
  let offset = 0;
  for (const e of entries) {
    const name = e?.name;
    if (typeof name !== 'string' || !name || name.length > 255 || /[\\\u0000-\u001f]/.test(name) || name.startsWith('/')
      || name.split('/').some((p) => p === '..' || p === '')) {
      throw new ZipError(`${JSON.stringify(String(name).slice(0, 80))} is not a name a zip entry is given here (a relative path of plain parts).`);
    }
    if (seen.has(name)) throw new ZipError(`The zip would hold ${name} twice.`);
    seen.add(name);
    const raw = toBytes(e.data);
    if (raw === null) throw new ZipError(`${name} holds neither text nor bytes.`);
    if (raw.length >= 0xffffffff) throw new ZipError(`${name} is past the 4 GB a zip entry holds without zip64.`, { tooBig: true });
    const crc = crc32(raw);
    const packed = level === undefined ? deflateRawSync(raw) : deflateRawSync(raw, { level });
    // Deflate is bigger than the input on bytes that are already compressed
    // (an .ico) or very short: those are stored.
    const deflate = packed.length < raw.length;
    const body = deflate ? packed : raw;
    const nameBytes = Buffer.from(name, 'utf8');
    const unix = e.mode != null;

    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);                  // version needed: 2.0 (deflate)
    head.writeUInt16LE(0x0800, 6);              // flags: the name is UTF-8
    head.writeUInt16LE(deflate ? 8 : 0, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(day, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBytes.length, 26);
    head.writeUInt16LE(0, 28);                  // no extra field
    locals.push(head, nameBytes, body);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    // Made by UNIX (0x03), spec 3.0, when the entry carries a mode - which is
    // what makes an extractor read the mode in the external attributes below;
    // else made by MS-DOS, spec 2.0, with no attributes.
    dir.writeUInt16LE(unix ? 0x031e : 20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(deflate ? 8 : 0, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(day, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    // extra, comment, disk number and internal attributes: all 0
    dir.writeUInt32LE(unix ? (e.mode << 16) >>> 0 : 0, 38);
    dir.writeUInt32LE(offset, 42);
    centrals.push(dir, nameBytes);

    offset += 30 + nameBytes.length + body.length;
    if (offset >= 0xffffffff) throw new ZipError('The zip is past the 4 GB a zip holds without zip64.', { tooBig: true });
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);                     // no archive comment
  return Buffer.concat([...locals, ...centrals, end]);
}
