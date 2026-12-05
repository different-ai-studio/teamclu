"use strict";

// Builds a minimal Compound File Binary Word 97 document for tests. Layout
// follows MS-CFB / MS-DOC: small streams live in the mini stream, a stream of
// 4096 bytes or more lives in the FAT, matching what Word writes.

const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;
const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const FREESECT = 0xffffffff;

function writeEntry(file, dirOffset, index, entry) {
  const offset = dirOffset + index * 128;
  const name = Buffer.from(entry.name, "utf16le");
  name.copy(file, offset, 0, Math.min(name.length, 62));
  file.writeUInt16LE(Math.min(entry.name.length, 31) * 2 + 2, offset + 64);
  file.writeUInt8(entry.type, offset + 66);
  file.writeUInt8(1, offset + 67);
  file.writeUInt32LE(entry.left, offset + 68);
  file.writeUInt32LE(entry.right, offset + 72);
  file.writeUInt32LE(entry.child, offset + 76);
  file.writeUInt32LE(entry.start >>> 0, offset + 116);
  file.writeUInt32LE(entry.size >>> 0, offset + 120);
}

function buildCfb(namedStreams) {
  const fatStreams = [];
  const miniStreams = [];
  for (const stream of namedStreams) {
    if (stream.data.length >= CUTOFF) fatStreams.push(stream);
    else miniStreams.push(stream);
  }

  let miniSector = 0;
  const miniFatEntries = [];
  const miniParts = [];
  const miniPlaced = miniStreams.map((stream) => {
    if (stream.data.length === 0) {
      return { ...stream, start: ENDOFCHAIN, size: 0 };
    }
    const count = Math.ceil(stream.data.length / MINI);
    const start = miniSector;
    const padded = Buffer.alloc(count * MINI);
    stream.data.copy(padded);
    miniParts.push(padded);
    for (let i = 0; i < count; i += 1) {
      miniFatEntries[start + i] = i === count - 1 ? ENDOFCHAIN : start + i + 1;
    }
    miniSector += count;
    return { ...stream, start, size: stream.data.length };
  });
  const miniStream = miniParts.length > 0 ? Buffer.concat(miniParts) : Buffer.alloc(0);
  const hasMini = miniStream.length > 0;

  let cursor = 3;
  const fatPlaced = fatStreams.map((stream) => {
    const count = Math.max(1, Math.ceil(stream.data.length / SECTOR));
    const start = cursor;
    cursor += count;
    return { ...stream, start, count, size: stream.data.length };
  });
  const miniContainerStart = hasMini ? cursor : ENDOFCHAIN;
  const miniContainerCount = hasMini ? Math.ceil(miniStream.length / SECTOR) : 0;
  cursor += miniContainerCount;
  const totalSectors = cursor;
  if (totalSectors > 128) throw new Error("fixture exceeds one FAT sector");

  // Sector id N lives at (N + 1) * sectorSize. The header occupies the leading
  // sector, so the file is one sector longer than the highest sector id.
  const file = Buffer.alloc((totalSectors + 1) * SECTOR);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(file, 0);
  file.writeUInt16LE(0x003e, 0x18);
  file.writeUInt16LE(0x0003, 0x1a);
  file.writeUInt16LE(0xfffe, 0x1c);
  file.writeUInt16LE(9, 0x1e);
  file.writeUInt16LE(6, 0x20);
  file.writeUInt32LE(1, 0x2c);
  file.writeUInt32LE(1, 0x30);
  file.writeUInt32LE(CUTOFF, 0x38);
  file.writeUInt32LE(hasMini ? 2 : ENDOFCHAIN, 0x3c);
  file.writeUInt32LE(hasMini ? 1 : 0, 0x40);
  file.writeUInt32LE(ENDOFCHAIN, 0x44);
  file.writeUInt32LE(0, 0x4c);
  for (let i = 1; i < 109; i += 1) file.writeUInt32LE(FREESECT, 0x4c + i * 4);

  const fatOffset = SECTOR;
  for (let i = 0; i < 128; i += 1) file.writeUInt32LE(FREESECT, fatOffset + i * 4);
  file.writeUInt32LE(FATSECT, fatOffset);
  file.writeUInt32LE(ENDOFCHAIN, fatOffset + 4);
  if (hasMini) file.writeUInt32LE(ENDOFCHAIN, fatOffset + 8);

  for (const stream of fatPlaced) {
    for (let i = 0; i < stream.count; i += 1) {
      const sector = stream.start + i;
      const next = i === stream.count - 1 ? ENDOFCHAIN : sector + 1;
      file.writeUInt32LE(next, fatOffset + sector * 4);
    }
    stream.data.copy(file, (stream.start + 1) * SECTOR);
  }
  if (hasMini) {
    for (let i = 0; i < miniContainerCount; i += 1) {
      const sector = miniContainerStart + i;
      const next = i === miniContainerCount - 1 ? ENDOFCHAIN : sector + 1;
      file.writeUInt32LE(next, fatOffset + sector * 4);
    }
    miniStream.copy(file, (miniContainerStart + 1) * SECTOR);
    const miniFatOffset = (2 + 1) * SECTOR;
    for (let i = 0; i < 128; i += 1) {
      const value = miniFatEntries[i] === undefined ? FREESECT : miniFatEntries[i];
      file.writeUInt32LE(value, miniFatOffset + i * 4);
    }
  }

  const placed = [...fatPlaced, ...miniPlaced];
  const sorted = [...placed].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const nodes = sorted.map((stream, index) => ({
    stream,
    id: index + 1,
    left: FREESECT,
    right: FREESECT,
  }));
  const link = (lo, hi) => {
    if (lo > hi) return FREESECT;
    const mid = (lo + hi) >> 1;
    nodes[mid].left = link(lo, mid - 1);
    nodes[mid].right = link(mid + 1, hi);
    return nodes[mid].id;
  };
  const child = nodes.length > 0 ? link(0, nodes.length - 1) : FREESECT;
  const dirOffset = 2 * SECTOR;
  writeEntry(file, dirOffset, 0, {
    name: "Root Entry",
    type: 5,
    left: FREESECT,
    right: FREESECT,
    child,
    start: hasMini ? miniContainerStart : ENDOFCHAIN,
    size: miniStream.length,
  });
  for (const node of nodes) {
    writeEntry(file, dirOffset, node.id, {
      name: node.stream.name,
      type: 2,
      left: node.left,
      right: node.right,
      child: FREESECT,
      start: node.stream.start,
      size: node.stream.size,
    });
  }
  return file;
}

function encodePiece(piece) {
  if (piece.bytes) {
    const bytes = Buffer.from(piece.bytes);
    return { bytes, chars: bytes.length, compressed: true };
  }
  const text = String(piece.text ?? "");
  if (piece.compressed) {
    const bytes = Buffer.from(text, "latin1");
    return { bytes, chars: bytes.length, compressed: true };
  }
  return { bytes: Buffer.from(text, "utf16le"), chars: text.length, compressed: false };
}

function buildClx(pieces, prcPrefix) {
  const plcSize = 4 * (pieces.length + 1) + 8 * pieces.length;
  const prc = prcPrefix ? Buffer.from([0x01, 0x00, 0x00]) : Buffer.alloc(0);
  const clx = Buffer.alloc(prc.length + 1 + 4 + plcSize);
  prc.copy(clx);
  const pcdt = prc.length;
  clx.writeUInt8(0x02, pcdt);
  clx.writeUInt32LE(plcSize, pcdt + 1);
  let cp = 0;
  const cpAt = pcdt + 5;
  for (let i = 0; i <= pieces.length; i += 1) {
    clx.writeUInt32LE(cp >>> 0, cpAt + i * 4);
    if (i < pieces.length) cp += pieces[i].chars;
  }
  const pcdAt = cpAt + (pieces.length + 1) * 4;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    const fc = piece.compressed ? (piece.offset * 2) | 0x40000000 : piece.offset;
    clx.writeUInt16LE(0, pcdAt + i * 8);
    clx.writeUInt32LE(fc >>> 0, pcdAt + i * 8 + 2);
    clx.writeUInt16LE(0, pcdAt + i * 8 + 6);
  }
  return clx;
}

function buildWord97Doc(options = {}) {
  const whichTable = options.whichTable === 0 ? 0 : 1;
  const legacy = Boolean(options.legacy);
  const paragraphs = options.paragraphs || ["请假制度", "员工请假需提前申请。"];
  const sourcePieces = options.pieces || [
    { text: `${paragraphs.join("\r")}\r`, compressed: Boolean(options.compressed), bytes: options.compressedBytes },
  ];
  const encoded = sourcePieces.map(encodePiece);
  const csw = 0x000e;
  const cslw = 0x0016;
  const cbRg = legacy ? 0x0005 : 0x005d;
  const fibSize = 32 + 2 + csw * 2 + 2 + cslw * 4 + 2 + cbRg * 8;
  const textParts = [];
  let textCursor = fibSize;
  for (const piece of encoded) {
    piece.offset = textCursor;
    textParts.push(piece.bytes);
    textCursor += piece.bytes.length;
  }
  const fib = Buffer.alloc(fibSize);
  fib.writeUInt16LE(options.ident ?? (options.corruptIdent ? 0 : 0xa5ec), 0);
  fib.writeUInt16LE(legacy ? 0x0065 : 0x00c1, 2);
  let flags = whichTable === 1 ? 0x0200 : 0;
  if (options.encrypted) flags |= 0x0100;
  if (options.obfuscated) flags |= 0x8000;
  if (options.farEast) flags |= 0x4000;
  fib.writeUInt16LE(flags, 0x0a);
  fib.writeUInt16LE(csw, 32);
  if (options.farEast) fib.writeUInt16LE(options.lidFE ?? 0x0804, 0x22 + 13 * 2);
  const cslwAt = 34 + csw * 2;
  fib.writeUInt16LE(cslw, cslwAt);
  const ccpText = encoded.reduce((sum, piece) => sum + piece.chars, 0);
  fib.writeUInt32LE(ccpText, cslwAt + 2 + 12);
  const cbAt = cslwAt + 2 + cslw * 4;
  fib.writeUInt16LE(cbRg, cbAt);
  const clx = buildClx(encoded, Boolean(options.prcPrefix));
  if (!legacy) {
    const clxAt = cbAt + 2 + 33 * 8;
    fib.writeUInt32LE(0, clxAt);
    fib.writeUInt32LE(clx.length, clxAt + 4);
  }
  let word = Buffer.concat([fib, ...textParts]);
  const padTo = Number(options.padWordTo) || 0;
  if (padTo > word.length) {
    const padded = Buffer.alloc(padTo);
    word.copy(padded);
    word = padded;
  }
  if (options.encryptionOnly) {
    return buildCfb([{ name: "EncryptionInfo", data: Buffer.from("encrypted") }]);
  }
  return buildCfb([
    { name: "WordDocument", data: word },
    { name: whichTable === 1 ? "1Table" : "0Table", data: clx },
  ]);
}

module.exports = { buildWord97Doc, buildCfb };
