"use strict";

// Compound File Binary (MS-CFB) reader for the streams inside a legacy Word
// .doc. The maintainer runs as a bundled script with no native converter, so
// this stays in-process and only materializes the streams the caller names.

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const SPECIAL = 0xfffffffa;

function fail() {
  throw new Error("doc_unreadable");
}

function readU32(buf, offset) {
  if (offset < 0 || offset + 4 > buf.length) fail();
  return buf.readUInt32LE(offset);
}

function sectorOffset(sector, sectorSize) {
  return (sector + 1) * sectorSize;
}

function readSector(bytes, sector, sectorSize) {
  if (!Number.isInteger(sector) || sector < 0 || sector >= SPECIAL) fail();
  const offset = sectorOffset(sector, sectorSize);
  if (offset + sectorSize > bytes.length) fail();
  return bytes.subarray(offset, offset + sectorSize);
}

function readChain(bytes, start, fat, sectorSize) {
  const parts = [];
  let sector = start;
  const seen = new Set();
  while (sector < SPECIAL) {
    if (seen.has(sector) || seen.size > fat.length) fail();
    seen.add(sector);
    parts.push(readSector(bytes, sector, sectorSize));
    if (sector >= fat.length) fail();
    sector = fat[sector];
  }
  return Buffer.concat(parts);
}

function buildFat(bytes, sectorSize) {
  const fatCount = readU32(bytes, 0x2c);
  if (fatCount <= 0 || fatCount > 1024) fail();
  const difat = [];
  for (let i = 0; i < 109 && difat.length < fatCount; i += 1) {
    const id = readU32(bytes, 0x4c + i * 4);
    if (id >= SPECIAL) break;
    difat.push(id);
  }
  let next = readU32(bytes, 0x44);
  const difatSectors = readU32(bytes, 0x48);
  let guard = 0;
  while (difat.length < fatCount && next < SPECIAL && guard <= difatSectors) {
    const sector = readSector(bytes, next, sectorSize);
    const entries = sectorSize / 4;
    for (let i = 0; i < entries - 1 && difat.length < fatCount; i += 1) {
      const id = sector.readUInt32LE(i * 4);
      if (id >= SPECIAL) break;
      difat.push(id);
    }
    next = sector.readUInt32LE((entries - 1) * 4);
    guard += 1;
  }
  if (difat.length !== fatCount) fail();
  const fat = [];
  for (const id of difat) {
    const sector = readSector(bytes, id, sectorSize);
    for (let offset = 0; offset < sector.length; offset += 4) {
      fat.push(sector.readUInt32LE(offset));
    }
  }
  return fat;
}

function entryName(entry) {
  const nameBytes = entry.readUInt16LE(64);
  if (nameBytes < 2 || nameBytes > 64 || nameBytes % 2 !== 0) return "";
  return entry.subarray(0, nameBytes - 2).toString("utf16le");
}

function entrySize(entry) {
  const low = entry.readUInt32LE(120);
  const high = entry.readUInt32LE(124);
  if (high !== 0) fail();
  return low;
}

function parseDirectory(dirBytes) {
  if (dirBytes.length < 128 || dirBytes.length % 128 !== 0) {
    // A short final sector is padding; drop an incomplete trailing entry.
    dirBytes = dirBytes.subarray(0, dirBytes.length - (dirBytes.length % 128));
  }
  if (dirBytes.length < 128) fail();
  const entries = [];
  for (let offset = 0; offset + 128 <= dirBytes.length; offset += 128) {
    const entry = dirBytes.subarray(offset, offset + 128);
    const type = entry.readUInt8(66);
    if (type === 0) continue;
    entries.push({
      index: offset / 128,
      name: entryName(entry),
      type,
      start: entry.readUInt32LE(116),
      size: entrySize(entry),
    });
  }
  return entries;
}

function sliceStream(chain, size) {
  if (size === 0) return Buffer.alloc(0);
  if (chain.length < size) fail();
  return chain.subarray(0, size);
}

/**
 * @param {Buffer} bytes
 * @returns {Map<string, Buffer>} stream name, lowercased, to its bytes
 */
function readOleStreams(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 512 || !buf.subarray(0, 8).equals(OLE_MAGIC)) fail();
  const major = buf.readUInt16LE(0x1a);
  const byteOrder = buf.readUInt16LE(0x1c);
  const sectorShift = buf.readUInt16LE(0x1e);
  const miniShift = buf.readUInt16LE(0x20);
  if ((major !== 3 && major !== 4) || byteOrder !== 0xfffe) fail();
  if (sectorShift !== 9 && sectorShift !== 12) fail();
  if (miniShift < 4 || miniShift > 12) fail();
  const sectorSize = 1 << sectorShift;
  const miniSize = 1 << miniShift;
  const cutoff = readU32(buf, 0x38);
  const fat = buildFat(buf, sectorSize);

  const readFat = (start) => {
    if (start >= SPECIAL) return Buffer.alloc(0);
    return readChain(buf, start, fat, sectorSize);
  };

  const dirBytes = readFat(readU32(buf, 0x30));
  const entries = parseDirectory(dirBytes);
  const root = entries.find((entry) => entry.index === 0 && entry.type === 5);
  if (!root) fail();

  let miniStream = null;
  let miniFat = null;
  const loadMini = () => {
    if (miniStream) return;
    miniStream = sliceStream(readFat(root.start), root.size);
    const miniFatStart = readU32(buf, 0x3c);
    const miniFatCount = readU32(buf, 0x40);
    if (miniFatCount === 0 || miniFatStart >= SPECIAL) {
      miniFat = [];
      return;
    }
    const raw = readChain(buf, miniFatStart, fat, sectorSize);
    const needed = Math.min(raw.length, miniFatCount * sectorSize);
    miniFat = [];
    for (let offset = 0; offset + 4 <= needed; offset += 4) {
      miniFat.push(raw.readUInt32LE(offset));
    }
  };

  const readMini = (start, size) => {
    if (size === 0 || start >= SPECIAL) return Buffer.alloc(0);
    loadMini();
    const parts = [];
    let sector = start;
    const seen = new Set();
    let remaining = size;
    while (sector < SPECIAL && remaining > 0) {
      if (seen.has(sector) || seen.size > miniFat.length) fail();
      seen.add(sector);
      const offset = sector * miniSize;
      if (offset >= miniStream.length) fail();
      const chunk = miniStream.subarray(offset, Math.min(offset + miniSize, miniStream.length));
      parts.push(chunk);
      remaining -= chunk.length;
      if (sector >= miniFat.length) fail();
      sector = miniFat[sector];
    }
    return sliceStream(Buffer.concat(parts), size);
  };

  const streams = new Map();
  for (const entry of entries) {
    if (entry.type !== 2 || !entry.name) continue;
    const data =
      entry.size < cutoff ? readMini(entry.start, entry.size) : sliceStream(readFat(entry.start), entry.size);
    streams.set(entry.name.toLowerCase(), data);
  }
  return streams;
}

module.exports = { readOleStreams };
