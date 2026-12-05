"use strict";

const { convertDocxBytes } = require("./extract-office");
const { withRawFrontmatter } = require("./extract-text");
const { readOleStreams } = require("./ole");

// Word 97–2003 binary (.doc) is a Compound File, not a zip. Text lives in the
// WordDocument stream at the offsets named by the piece table in 0Table/1Table
// (MS-DOC). No host converter is required. Macros are never executed.
// Password-protected and Word 6/95 files are skipped with their own reason.
const EXTRACTOR = { name: "office-doc-v1", version: "1", mediaType: "application/msword" };
const WORD_IDENT = 0xa5ec;
const WORD_97_NFIB = 0x00c1;
const FC_CLX_INDEX = 33;
const ENCRYPTED = 0x0100;
const WHICH_TABLE = 0x0200;
const FAR_EAST = 0x4000;
const OBFUSCATED = 0x8000;

function skipped(opts, quality) {
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: EXTRACTOR,
    mediaType: EXTRACTOR.mediaType,
    body: "",
    locators: [],
    quality,
  });
}

function accepted(opts, converted) {
  const prose = converted.body.replace(/<!-- source-locator: .*? -->/g, "").trim();
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: EXTRACTOR,
    mediaType: EXTRACTOR.mediaType,
    body: converted.body,
    locators: converted.locators,
    quality: prose ? "accepted" : "empty",
  });
}

function isZip(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

function codePage(flags, lidFE) {
  if ((flags & FAR_EAST) === 0) return "windows-1252";
  switch (lidFE) {
    case 0x0804:
    case 0x0004:
    case 0x1004:
      return "gb18030";
    case 0x0404:
    case 0x0c04:
    case 0x1404:
      return "big5";
    case 0x0411:
      return "shift_jis";
    case 0x0412:
      return "euc-kr";
    default:
      return "windows-1252";
  }
}

function readClx(table, offset, length) {
  if (offset < 0 || length < 5 || offset + length > table.length) {
    throw new Error("doc_unreadable");
  }
  let cursor = offset;
  const end = offset + length;
  while (cursor < end && table[cursor] === 0x01) {
    if (cursor + 3 > end) throw new Error("doc_unreadable");
    const grpSize = table.readUInt16LE(cursor + 1);
    cursor += 3 + grpSize;
  }
  if (cursor + 5 > end || table[cursor] !== 0x02) throw new Error("doc_unreadable");
  const lcb = table.readUInt32LE(cursor + 1);
  const plc = cursor + 5;
  if (lcb < 4 || plc + lcb > end || (lcb - 4) % 12 !== 0) throw new Error("doc_unreadable");
  const pieces = (lcb - 4) / 12;
  const cps = [];
  for (let i = 0; i <= pieces; i += 1) cps.push(table.readUInt32LE(plc + i * 4));
  const pcds = plc + (pieces + 1) * 4;
  const piecesOut = [];
  for (let i = 0; i < pieces; i += 1) {
    if (cps[i + 1] < cps[i]) throw new Error("doc_unreadable");
    const fc = table.readUInt32LE(pcds + i * 8 + 2);
    piecesOut.push({
      start: cps[i],
      end: cps[i + 1],
      compressed: (fc & 0x40000000) !== 0,
      offset: (fc & 0x40000000) !== 0 ? Math.floor((fc & 0x3fffffff) / 2) : fc & 0x3fffffff,
    });
  }
  return piecesOut;
}

function decodePiece(word, piece, encoding) {
  const chars = piece.end - piece.start;
  if (!Number.isInteger(piece.offset) || !Number.isInteger(chars) || chars < 0) {
    throw new Error("doc_unreadable");
  }
  if (chars === 0) return "";
  if (piece.offset < 0 || piece.offset >= word.length) throw new Error("doc_unreadable");
  const need = piece.compressed ? chars : chars * 2;
  if (piece.offset + need > word.length) throw new Error("doc_unreadable");
  const slice = word.subarray(piece.offset, piece.offset + need);
  if (piece.compressed) return new TextDecoder(encoding).decode(slice);
  return slice.toString("utf16le");
}

function visibleText(raw) {
  let out = "";
  const stack = [];
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === 0x13) {
      stack.push("code");
      continue;
    }
    if (code === 0x14 && stack.length > 0) {
      stack[stack.length - 1] = "result";
      continue;
    }
    if (code === 0x15 && stack.length > 0) {
      stack.pop();
      continue;
    }
    if (stack[stack.length - 1] === "code") continue;
    if (code === 0x0d || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x07) {
      out += "\n";
      continue;
    }
    if (code < 0x20 || code === 0xfffc || code === 0xfffd) continue;
    out += ch;
  }
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+\u00a0|\u00a0/g, " ").trim())
    .filter(Boolean);
}

function paragraphsFromPieces(word, pieces, ccpText, encoding) {
  const parts = [];
  for (const piece of pieces) {
    if (piece.end <= piece.start) continue;
    if (piece.start >= ccpText) continue;
    const clipped = {
      ...piece,
      start: Math.max(piece.start, 0),
      end: Math.min(piece.end, ccpText),
    };
    if (clipped.end <= clipped.start) continue;
    const delta = clipped.start - piece.start;
    const offset = piece.offset + (piece.compressed ? delta : delta * 2);
    parts.push(decodePiece(word, { ...clipped, offset, start: 0, end: clipped.end - clipped.start }, encoding));
  }
  const paragraphs = visibleText(parts.join(""));
  const joined = paragraphs.join("\n");
  const broken = [...joined].filter((ch) => ch === "\uFFFD").length;
  if (joined.length > 0 && broken / joined.length > 0.05) throw new Error("doc_unreadable");
  return paragraphs;
}

function wrapParagraphs(paragraphs) {
  const locators = [];
  const body = paragraphs
    .map((para, index) => {
      const locator = `para=${index + 1}`;
      locators.push(locator);
      return `<!-- source-locator: ${locator} -->\n${para}`;
    })
    .join("\n\n");
  return { body: body ? `${body}\n` : "", locators };
}

function extractBinaryDoc(bytes) {
  const streams = readOleStreams(bytes);
  if (!streams.has("worddocument") && (streams.has("encryptioninfo") || streams.has("encryptedpackage"))) {
    throw new Error("doc_encrypted");
  }
  const word = streams.get("worddocument");
  if (!word || word.length < 0x20) throw new Error("doc_unreadable");
  const ident = word.readUInt16LE(0);
  // 0xA5DC is Word 6 / Word 95. The piece table below is the Word 97 FIB.
  if (ident === 0xa5dc) throw new Error("doc_legacy");
  if (ident !== WORD_IDENT) throw new Error("doc_unreadable");
  const nFib = word.readUInt16LE(2);
  if (nFib < WORD_97_NFIB) throw new Error("doc_legacy");
  const flags = word.readUInt16LE(0x0a);
  if ((flags & ENCRYPTED) !== 0 || (flags & OBFUSCATED) !== 0) throw new Error("doc_encrypted");
  const csw = word.readUInt16LE(32);
  if (csw < 14 || 34 + csw * 2 + 2 > word.length) throw new Error("doc_unreadable");
  const lidFE = word.readUInt16LE(0x22 + 13 * 2);
  const cslwAt = 34 + csw * 2;
  const cslw = word.readUInt16LE(cslwAt);
  const rgLw = cslwAt + 2;
  if (cslw < 4 || rgLw + 16 > word.length) throw new Error("doc_unreadable");
  const ccpText = word.readUInt32LE(rgLw + 12);
  const cbAt = rgLw + cslw * 4;
  if (cbAt + 2 > word.length) throw new Error("doc_unreadable");
  const cbRg = word.readUInt16LE(cbAt);
  if (cbRg <= FC_CLX_INDEX) throw new Error("doc_legacy");
  const rgStart = cbAt + 2;
  const clxAt = rgStart + FC_CLX_INDEX * 8;
  if (clxAt + 8 > word.length) throw new Error("doc_unreadable");
  const fcClx = word.readUInt32LE(clxAt);
  const lcbClx = word.readUInt32LE(clxAt + 4);
  const tableName = (flags & WHICH_TABLE) !== 0 ? "1table" : "0table";
  const table = streams.get(tableName) || streams.get(tableName === "1table" ? "0table" : "1table");
  if (!table) throw new Error("doc_unreadable");
  if (ccpText === 0) return [];
  const pieces = readClx(table, fcClx, lcbClx);
  return paragraphsFromPieces(word, pieces, ccpText, codePage(flags, lidFE));
}

function extractDoc(opts) {
  const bytes = Buffer.isBuffer(opts.bytes) ? opts.bytes : Buffer.from(opts.bytes || []);
  try {
    if (isZip(bytes)) {
      let converted;
      try {
        converted = convertDocxBytes(bytes);
      } catch {
        throw new Error("doc_unreadable");
      }
      return accepted({ ...opts, bytes }, converted);
    }
    const paragraphs = extractBinaryDoc(bytes);
    return accepted({ ...opts, bytes }, wrapParagraphs(paragraphs));
  } catch (error) {
    const message = String(error && error.message ? error.message : error || "");
    if (message === "doc_encrypted" || message === "doc_legacy" || message === "doc_unreadable") {
      return skipped({ ...opts, bytes }, message);
    }
    return skipped({ ...opts, bytes }, "doc_unreadable");
  }
}

module.exports = { extractDoc };
