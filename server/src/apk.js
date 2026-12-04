// Reads package name and version from an APK without any dependency:
// find AndroidManifest.xml in the zip, inflate it, and walk Android's binary XML until the <manifest> tag.
import fs from 'node:fs';
import zlib from 'node:zlib';

const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

/** @returns {{ package: string, versionCode: number, versionName: string }} or throws with a readable message. */
export function readApk(file) {
  const manifest = zipEntry(file, 'AndroidManifest.xml');
  if (!manifest) throw new Error('This file is not an Android app (APK)');
  const m = manifestTag(manifest);
  if (!m || !m.package || !(m.versionCode > 0)) throw new Error('Could not read the app version from this APK');
  return m;
}

function zipEntry(file, wanted) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return null;
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff + cdSize > size) return null;
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) return null;
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      const local = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      p += 46 + nameLen + extraLen + commentLen;
      if (name !== wanted) continue;
      const lh = Buffer.alloc(30);
      fs.readSync(fd, lh, 0, 30, local);
      if (lh.readUInt32LE(0) !== 0x04034b50) return null;
      const dataOff = local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const data = Buffer.alloc(csize);
      fs.readSync(fd, data, 0, csize, dataOff);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      return null;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function manifestTag(b) {
  if (b.length < 8 || b.readUInt16LE(0) !== 0x0003) return null;
  let strings = [];
  let resIds = [];
  let p = b.readUInt16LE(2); // first chunk after the file header
  while (p + 8 <= b.length) {
    const type = b.readUInt16LE(p), headerSize = b.readUInt16LE(p + 2), chunkSize = b.readUInt32LE(p + 4);
    if (chunkSize < 8) return null;
    if (type === 0x0001) strings = stringPool(b, p);
    else if (type === 0x0180) for (let i = p + headerSize; i < p + chunkSize; i += 4) resIds.push(b.readUInt32LE(i));
    else if (type === 0x0102) {
      const ext = p + headerSize;
      const name = strings[b.readUInt32LE(ext + 4)];
      if (name === 'manifest') {
        const attrStart = b.readUInt16LE(ext + 8), attrSize = b.readUInt16LE(ext + 10), attrCount = b.readUInt16LE(ext + 12);
        const out = { package: '', versionCode: 0, versionName: '' };
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          const ni = b.readUInt32LE(a + 4);
          const raw = b.readInt32LE(a + 8);
          const dataType = b.readUInt8(a + 15);
          const data = b.readUInt32LE(a + 16);
          const attr = strings[ni];
          const id = resIds[ni];
          const str = raw >= 0 ? strings[raw] : dataType === 0x03 ? strings[data] : null;
          if (attr === 'package') out.package = str || '';
          else if (attr === 'versionCode' || id === ATTR_VERSION_CODE) out.versionCode = dataType >= 0x10 && dataType <= 0x11 ? data : Number(str) || 0;
          else if (attr === 'versionName' || id === ATTR_VERSION_NAME) out.versionName = str ?? String(data);
        }
        return out;
      }
    }
    p += chunkSize;
  }
  return null;
}

function stringPool(b, p) {
  const count = b.readUInt32LE(p + 8);
  const flags = b.readUInt32LE(p + 16);
  const start = p + b.readUInt32LE(p + 20);
  const utf8 = (flags & 0x100) !== 0;
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    let s = start + b.readUInt32LE(p + b.readUInt16LE(p + 2) + i * 4);
    if (utf8) {
      s += (b[s] & 0x80) ? 2 : 1;              // length in UTF-16 units (skipped)
      let len = b[s];
      if (len & 0x80) { len = ((len & 0x7f) << 8) | b[s + 1]; s += 2; } else s += 1;
      out[i] = b.toString('utf8', s, s + len);
    } else {
      let len = b.readUInt16LE(s);
      if (len & 0x8000) { len = ((len & 0x7fff) << 16) | b.readUInt16LE(s + 2); s += 4; } else s += 2;
      out[i] = b.toString('utf16le', s, s + len * 2);
    }
  }
  return out;
}
