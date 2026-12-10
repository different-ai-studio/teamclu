"use strict";

const zlib = require("node:zlib");
const { extractorCacheKey, withRawFrontmatter } = require("./extract-text");
const { classifyVisionError, readCachedResult, storeCachedResult } = require("./vision");

// pdf-text-v1 version 3 reads a real text layer: Flate streams, ToUnicode (bfchar /
// bfrange), Identity-H, and the common CJK encodings. Indirect /Length values
// and indirect /Font dictionaries (LibreOffice writes both) are resolved, so a
// page is not emptied or decoded without its ToUnicode map. A page that still
// has no text (a scan) stays on the vision path. Password-protected and corrupt
// files are skipped on their own; they do not stop the rest of the folder.
// Text past maxExtractedChars is split on page boundaries, then within a page,
// once the person chooses "compile in parts" — the same gate as other sources.
const TEXT_EXTRACTOR = { name: "pdf-text-v1", version: "3", mediaType: "application/pdf" };
const VISION_EXTRACTOR = { name: "pdf-vision-v1", version: "1", mediaType: "application/pdf" };
const MIN_COMPACT_CHARS = 8;
// Control characters are left out on purpose. Tab is readable whitespace.
// U+2025/U+2026/U+22EF are the leader dots and ellipses table-of-contents
// pages use; without them a contents page is marked garbled and dropped.
const PRINTABLE_RE = /[\t\n\r\x20-\x7e\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u2025\u2026\u22ef]/;
const CONTROL_GARBLED_RATIO = 0.1;

function pdfLiteralString(text) {
  const raw = Buffer.from(text, "utf8");
  const out = [Buffer.from("(")];
  for (const byte of raw) {
    if (byte === 0x5c || byte === 0x28 || byte === 0x29) out.push(Buffer.from([0x5c, byte]));
    else out.push(Buffer.from([byte]));
  }
  out.push(Buffer.from(")"));
  return Buffer.concat(out);
}

function objectBuffer(id, body) {
  return Buffer.concat([Buffer.from(`${id} 0 obj\n`), Buffer.from(body), Buffer.from("\nendobj\n")]);
}

function streamObject(id, content) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return objectBuffer(
    id,
    Buffer.concat([
      Buffer.from(`<< /Length ${data.length} >>\nstream\n`),
      data,
      Buffer.from("endstream"),
    ]),
  );
}

function buildSimplePdf(pages) {
  const objs = [];
  objs[3] = objectBuffer(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objs[4] = Buffer.concat([
    Buffer.from("4 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n"),
    Buffer.from([0]),
    Buffer.from("endstream\nendobj\n"),
  ]);

  const pageIds = [];
  let next = 5;
  for (const page of pages) {
    const text = page.text || "";
    const content =
      page.imageOnly && !text
        ? Buffer.from("q 100 0 0 100 72 500 cm /Im0 Do Q")
        : Buffer.concat([Buffer.from("BT /F1 12 Tf 72 720 Td "), pdfLiteralString(text), Buffer.from(" Tj ET")]);
    const contentId = next;
    next += 1;
    const pageId = next;
    next += 1;
    objs[contentId] = streamObject(contentId, content);
    const resources = page.imageOnly
      ? "<< /Font << /F1 3 0 R >> /XObject << /Im0 4 0 R >> >>"
      : "<< /Font << /F1 3 0 R >> >>";
    objs[pageId] = objectBuffer(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objs[2] = objectBuffer(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );
  objs[1] = objectBuffer(1, "<< /Type /Catalog /Pages 2 0 R >>");

  const header = Buffer.from("%PDF-1.4\n");
  const chunks = [header];
  const offsets = [0];
  let offset = header.length;
  const maxId = next - 1;
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = offset;
    offset += objs[id].length;
    chunks.push(objs[id]);
  }
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer));
  return Buffer.concat(chunks);
}

const GBK_ENCODINGS = new Set([
  "GBK-EUC-H",
  "GB-EUC-H",
  "GB-EUC-V",
  "GBpc-EUC-H",
  "GBpc-EUC-V",
  "GBK2K-H",
  "GBKp-EUC-H",
]);
const UCS2_ENCODINGS = new Set([
  "UniGB-UCS2-H",
  "UniGB-UCS2-V",
  "UniGB-UTF16-H",
  "UniGB-UTF16-V",
  "UniCNS-UCS2-H",
  "UniCNS-UCS2-V",
  "UniJIS-UCS2-H",
  "UniJIS-UCS2-V",
  "UniKS-UCS2-H",
  "UniKS-UCS2-V",
]);
// Windows-1252 bytes 0x80–0x9F. Empty slots stay as the raw byte.
const WIN_ANSI_80 = [
  "€", "\u0081", "‚", "ƒ", "„", "…", "†", "‡", "ˆ", "‰", "Š", "‹", "Œ", "\u008d", "Ž", "\u008f",
  "\u0090", "‘", "’", "“", "”", "•", "–", "—", "˜", "™", "š", "›", "œ", "\u009d", "ž", "Ÿ",
];
const GBK_SAMPLE_HEX =
  "c4eabcd9caaecee5cceca1a3d0e8d2aad6f7b9dcc9f3c5faa1a3d5e2b6cecec4d7d6d7e3b9bbcda8b9fdd6cac1bfc3c5bdfba1a3";
const GBK_SAMPLE = "年假十五天。需要主管审批。这段文字足够通过质量门禁。";

function pdfLiteralBytes(bytes) {
  const out = [Buffer.from("(")];
  for (const byte of bytes) {
    if (byte === 0x5c || byte === 0x28 || byte === 0x29) out.push(Buffer.from([0x5c, byte]));
    else out.push(Buffer.from([byte]));
  }
  out.push(Buffer.from(")"));
  return Buffer.concat(out);
}

function assemblePdf(objs) {
  const ids = Object.keys(objs)
    .map(Number)
    .filter((id) => objs[id])
    .sort((a, b) => a - b);
  const maxId = ids[ids.length - 1];
  const header = Buffer.from("%PDF-1.4\n");
  const chunks = [header];
  const offsets = [0];
  let offset = header.length;
  for (let id = 1; id <= maxId; id += 1) {
    offsets[id] = offset;
    const piece = objs[id];
    if (!piece) {
      const missing = objectBuffer(id, "<< >>");
      offset += missing.length;
      chunks.push(missing);
      continue;
    }
    offset += piece.length;
    chunks.push(piece);
  }
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer));
  return Buffer.concat(chunks);
}

function unicodePieces(text, options = {}) {
  const assignments = [];
  const seen = new Map();
  const codes = [];
  for (const ch of text) {
    if (ch === "\n" || ch === "\r") continue;
    let cid = seen.get(ch);
    if (!cid) {
      cid = seen.size + 1;
      seen.set(ch, cid);
      assignments.push({ cid, char: ch });
    }
    codes.push((cid >> 8) & 0xff, cid & 0xff);
  }
  const lines = [
    "/CIDInit /ProcSet findresource begin",
    "begincmap",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    `${assignments.length} beginbfchar`,
  ];
  for (const item of assignments) {
    const src = item.cid.toString(16).padStart(4, "0").toUpperCase();
    const dest = item.char.codePointAt(0).toString(16).padStart(4, "0").toUpperCase();
    lines.push(`<${src}> <${dest}>`);
  }
  lines.push("endbfchar", "endcmap");
  const shown = options.hex
    ? Buffer.from(`<${Buffer.from(codes).toString("hex")}>`)
    : pdfLiteralBytes(Buffer.from(codes));
  const content = Buffer.concat([Buffer.from("BT /F1 12 Tf 72 720 Td "), shown, Buffer.from(" Tj ET")]);
  return { content, cmap: `${lines.join("\n")}\n` };
}

/**
 * A text PDF whose glyphs are CIDs, the shape Word / WPS / fpdf write for
 * Chinese. `poison` puts the bytes `endobj` inside an earlier stream so a
 * scanner that ignores /Length drops the real page. `objectStream` stores the
 * page dictionary in a PDF 1.5 object stream. `indirectLength` stores the
 * content-stream length as object 69 (two or more digits — the case a direct
 * `/Length` match used to truncate). `indirectFont` points `/Font` at a
 * separate dictionary, the way LibreOffice writes page resources.
 */
function buildUnicodePdf(pages, options = {}) {
  const text = (pages || []).map((page) => page.text || "").join("\n") || "员工手册";
  const { content, cmap } = unicodePieces(text, options);
  const objs = [];
  objs[1] = objectBuffer(1, "<< /Type /Catalog /Pages 2 0 R >>");
  let contentId = 4;
  let fontId = 5;
  let cmapId = 6;
  let pageId = 7;
  const lengthId = options.indirectLength ? 69 : null;
  const fontDictId = options.indirectFont ? 70 : null;
  if (options.poison) {
    const poison = Buffer.from("endobj\n99 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n");
    objs[3] = streamObject(3, poison);
  }
  if (options.objectStream) {
    contentId = 3;
    fontId = 4;
    cmapId = 5;
    pageId = 10;
    const pageDict = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    const header = "10 0\n";
    const raw = Buffer.concat([Buffer.from(header), Buffer.from(pageDict)]);
    const compressed = zlib.deflateSync(raw);
    objs[6] = objectBuffer(
      6,
      Buffer.concat([
        Buffer.from(
          `<< /Type /ObjStm /N 1 /First ${Buffer.byteLength(header)} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
        ),
        compressed,
        Buffer.from("\nendstream"),
      ]),
    );
  } else {
    const fontResource = fontDictId ? `/Font ${fontDictId} 0 R` : `/Font << /F1 ${fontId} 0 R >>`;
    objs[pageId] = objectBuffer(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${fontResource} >> /Contents ${contentId} 0 R >>`,
    );
  }
  objs[2] = objectBuffer(2, `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`);
  if (lengthId && !options.objectStream) {
    const compressed = zlib.deflateSync(content);
    objs[contentId] = objectBuffer(
      contentId,
      Buffer.concat([
        Buffer.from(`<< /Filter /FlateDecode /Length ${lengthId} 0 R >>\nstream\n`),
        compressed,
        Buffer.from("\nendstream"),
      ]),
    );
    objs[lengthId] = objectBuffer(lengthId, String(compressed.length));
  } else {
    objs[contentId] = streamObject(contentId, content);
  }
  if (fontDictId && !options.objectStream) {
    objs[fontDictId] = objectBuffer(fontDictId, `<< /F1 ${fontId} 0 R >>`);
  }
  objs[cmapId] = streamObject(cmapId, cmap);
  objs[fontId] = objectBuffer(
    fontId,
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H /ToUnicode ${cmapId} 0 R >>`,
  );
  return assemblePdf(objs);
}

function buildGbkPdf() {
  const glyphs = Buffer.from(GBK_SAMPLE_HEX, "hex");
  const content = Buffer.concat([
    Buffer.from("BT /F1 12 Tf 72 720 Td "),
    pdfLiteralBytes(glyphs),
    Buffer.from(" Tj ET"),
  ]);
  const objs = [];
  objs[1] = objectBuffer(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objs[2] = objectBuffer(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  objs[3] = objectBuffer(
    3,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
  );
  objs[4] = streamObject(4, content);
  objs[5] = objectBuffer(
    5,
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H >>",
  );
  return assemblePdf(objs);
}

function buildEncryptedPdf() {
  return Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n4 0 obj\n<< /Filter /Standard /V 2 /R 3 /O <0000> /U <0000> /P -4 >>\nendobj\ntrailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R >>\nstartxref\n0\n%%EOF\n",
    "latin1",
  );
}

function looksEncrypted(bytes) {
  const latin = bytes.toString("latin1");
  const trailerAt = latin.lastIndexOf("trailer");
  if (trailerAt >= 0 && /\/Encrypt\b/.test(latin.slice(trailerAt, trailerAt + 800))) return true;
  const tail = latin.slice(Math.max(0, latin.length - 65536));
  return /\/Type\s*\/XRef\b[\s\S]{0,500}\/Encrypt\b/.test(tail);
}

function streamDataStart(latin, keywordAt) {
  let dataStart = keywordAt + "stream".length;
  if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") return dataStart + 2;
  if (latin[dataStart] === "\n" || latin[dataStart] === "\r") return dataStart + 1;
  return dataStart;
}

function indirectLengthId(header) {
  const indirect = /\/Length\s+(\d+)\s+\d+\s+R\b/.exec(header);
  return indirect ? Number(indirect[1]) : null;
}

function directLength(header) {
  // Resolve an indirect reference first. A direct-number pattern with a
  // negative lookahead backtracks: `/Length 69 0 R` matches as length 6,
  // because `9 0 R` does not look like another indirect reference.
  if (indirectLengthId(header) != null) return null;
  const direct = /\/Length\s+(\d+)\b/.exec(header);
  return direct ? Number(direct[1]) : null;
}

function lengthFromHeader(header, fileLatin) {
  const direct = directLength(header);
  if (direct != null) return direct;
  const id = indirectLengthId(header);
  if (id == null || !fileLatin) return null;
  const found = new RegExp(`(?:^|[^\\d])${id}\\s+\\d+\\s+obj\\s+(\\d+)\\s+endobj`).exec(fileLatin);
  return found ? Number(found[1]) : null;
}

function parseObjects(bytes) {
  const latin = bytes.toString("latin1");
  const objects = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = re.exec(latin))) {
    const id = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const endobj = latin.indexOf("endobj", bodyStart);
    if (endobj < 0) break;
    const streamAt = latin.indexOf("stream", bodyStart);
    let bodyEnd = endobj;
    if (streamAt !== -1 && streamAt < endobj) {
      const header = latin.slice(bodyStart, streamAt);
      const length = lengthFromHeader(header, latin);
      const dataStart = streamDataStart(latin, streamAt);
      const dataEnd = length == null ? latin.indexOf("endstream", dataStart) : dataStart + length;
      if (dataEnd < 0) break;
      const realEnd = latin.indexOf("endobj", dataEnd);
      if (realEnd < 0) break;
      bodyEnd = realEnd;
    }
    objects.set(id, latin.slice(bodyStart, bodyEnd));
    const next = bodyEnd + "endobj".length;
    if (next <= re.lastIndex) break;
    re.lastIndex = next;
  }
  expandObjectStreams(objects);
  return objects;
}

function objectStream(body, objects) {
  const start = /stream\r?\n/.exec(body);
  if (!start) return Buffer.alloc(0);
  const dict = body.slice(0, start.index);
  if (/\/Predictor\s+(?!1\b)\d+/.test(dict)) return Buffer.alloc(0);
  const dataStart = start.index + start[0].length;
  let length = directLength(dict);
  if (length == null && objects) {
    const id = indirectLengthId(dict);
    if (id != null) {
      const lenBody = objects.get(id) || "";
      const num = /^\s*(\d+)/.exec(lenBody);
      if (num) length = Number(num[1]);
    }
  }
  const raw = Buffer.from(body.slice(dataStart), "latin1");
  const data = length == null ? raw : raw.subarray(0, length);
  if (/\/Filter\s*\/FlateDecode/.test(dict) || /\/Filter\s*\[\s*\/FlateDecode/.test(dict)) {
    return zlib.inflateSync(data);
  }
  return data;
}

function expandObjectStreams(objects) {
  for (const body of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(body)) continue;
    let data;
    try {
      data = objectStream(body, objects);
    } catch {
      continue;
    }
    const count = Number((/\/N\s+(\d+)/.exec(body) || [])[1]);
    const first = Number((/\/First\s+(\d+)/.exec(body) || [])[1]);
    if (!Number.isFinite(count) || !Number.isFinite(first) || count <= 0) continue;
    const header = data.subarray(0, first).toString("latin1").trim().split(/\s+/);
    if (header.length < count * 2) continue;
    for (let index = 0; index < count; index += 1) {
      const objId = Number(header[index * 2]);
      const start = first + Number(header[index * 2 + 1]);
      const end = index + 1 < count ? first + Number(header[(index + 1) * 2 + 1]) : data.length;
      if (!Number.isFinite(objId) || start < 0 || end < start || end > data.length) continue;
      objects.set(objId, data.subarray(start, end).toString("latin1"));
    }
  }
}

function readLiteral(latin, start) {
  const bytes = [];
  let i = start + 1;
  while (i < latin.length) {
    const code = latin.charCodeAt(i);
    if (code === 0x29) return { bytes: Buffer.from(bytes), next: i + 1 };
    if (code !== 0x5c) {
      bytes.push(code & 0xff);
      i += 1;
      continue;
    }
    i += 1;
    const escaped = latin.charCodeAt(i);
    if (escaped === 0x6e) bytes.push(0x0a);
    else if (escaped === 0x72) bytes.push(0x0d);
    else if (escaped === 0x74) bytes.push(0x09);
    else if (escaped === 0x62) bytes.push(0x08);
    else if (escaped === 0x66) bytes.push(0x0c);
    else if (escaped === 0x28 || escaped === 0x29 || escaped === 0x5c) bytes.push(escaped);
    else if (escaped === 0x0d) {
      if (latin.charCodeAt(i + 1) === 0x0a) i += 1;
    } else if (escaped === 0x0a) {
      // A backslash at the end of a line is a line continuation, not a byte.
    } else if (escaped >= 0x30 && escaped <= 0x37) {
      let octal = String.fromCharCode(escaped);
      for (let extra = 0; extra < 2; extra += 1) {
        const digit = latin.charCodeAt(i + 1);
        if (digit < 0x30 || digit > 0x37) break;
        i += 1;
        octal += String.fromCharCode(digit);
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
    } else if (Number.isFinite(escaped)) bytes.push(escaped & 0xff);
    i += 1;
  }
  return { bytes: Buffer.from(bytes), next: i };
}

function readHex(latin, start) {
  let i = start + 1;
  let hex = "";
  while (i < latin.length && latin[i] !== ">") {
    if (/[0-9a-fA-F]/.test(latin[i])) hex += latin[i];
    i += 1;
  }
  if (hex.length % 2 === 1) hex += "0";
  return { bytes: Buffer.from(hex, "hex"), next: i + 1 };
}

function tokenizeContent(latin) {
  const tokens = [];
  let i = 0;
  while (i < latin.length) {
    const ch = latin[i];
    if (ch === "%") {
      while (i < latin.length && latin[i] !== "\n") i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      const literal = readLiteral(latin, i);
      tokens.push({ type: "str", bytes: literal.bytes });
      i = literal.next;
      continue;
    }
    if (ch === "<" && latin[i + 1] === "<") {
      i += 2;
      let depth = 1;
      while (i < latin.length && depth > 0) {
        if (latin[i] === "(") {
          i = readLiteral(latin, i).next;
          continue;
        }
        if (latin[i] === "<" && latin[i + 1] === "<") {
          depth += 1;
          i += 2;
          continue;
        }
        if (latin[i] === ">" && latin[i + 1] === ">") {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "<") {
      const hex = readHex(latin, i);
      tokens.push({ type: "str", bytes: hex.bytes });
      i = hex.next;
      continue;
    }
    if (ch === "[" || ch === "]") {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }
    if (ch === "/") {
      let j = i + 1;
      while (j < latin.length && !/[\s()<>[\]{}/%]/.test(latin[j])) j += 1;
      tokens.push({ type: "name", value: latin.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (/[0-9+.-]/.test(ch)) {
      let j = i;
      if (latin[j] === "+" || latin[j] === "-") j += 1;
      const start = j;
      while (j < latin.length && /[0-9.]/.test(latin[j])) j += 1;
      if (j > start) {
        tokens.push({ type: "num", value: Number(latin.slice(i, j)) });
        i = j;
        continue;
      }
    }
    let j = i + 1;
    while (j < latin.length && !/[\s()<>[\]{}/%]/.test(latin[j])) j += 1;
    tokens.push({ type: "op", value: latin.slice(i, j) });
    i = j;
  }
  return tokens;
}

function hexToUnits(hex) {
  const bytes = Buffer.from(hex, "hex");
  const units = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes[i] << 8) | bytes[i + 1]);
  return units;
}

function unitsToString(units) {
  const bytes = Buffer.alloc(units.length * 2);
  units.forEach((unit, index) => {
    bytes[index * 2] = (unit >> 8) & 0xff;
    bytes[index * 2 + 1] = unit & 0xff;
  });
  return new TextDecoder("utf-16be").decode(bytes);
}

function parseToUnicode(text) {
  const map = new Map();
  let width = 1;
  const space = /begincodespacerange([\s\S]*?)endcodespacerange/g;
  let block;
  while ((block = space.exec(text))) {
    for (const range of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      width = Math.max(width, range[1].length / 2, range[2].length / 2);
    }
  }
  const chars = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((block = chars.exec(text))) {
    for (const item of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      width = Math.max(width, item[1].length / 2);
      map.set(Number.parseInt(item[1], 16), unitsToString(hexToUnits(item[2])));
    }
  }
  const ranges = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((block = ranges.exec(text))) {
    for (const item of block[1].matchAll(
      /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g,
    )) {
      const start = Number.parseInt(item[1], 16);
      const end = Number.parseInt(item[2], 16);
      width = Math.max(width, item[1].length / 2);
      if (item[3]) {
        const units = hexToUnits(item[3]);
        for (let code = start; code <= end; code += 1) {
          map.set(code, unitsToString(units));
          units[units.length - 1] += 1;
        }
      } else {
        const dests = [...item[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((dest) =>
          unitsToString(hexToUnits(dest[1])),
        );
        for (let offset = 0; offset < dests.length && start + offset <= end; offset += 1) {
          map.set(start + offset, dests[offset]);
        }
      }
    }
  }
  return { map, width: width || 1 };
}

function applyCmap(bytes, cmap) {
  const width = cmap.width || 1;
  let out = "";
  for (let i = 0; i + width <= bytes.length; i += width) {
    let code = 0;
    for (let b = 0; b < width; b += 1) code = (code << 8) | bytes[i + b];
    const char = cmap.map.get(code);
    if (char) out += char;
  }
  return out;
}

function tryUtf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeWinAnsi(bytes) {
  let out = "";
  for (const byte of bytes) {
    out += byte >= 0x80 && byte <= 0x9f ? WIN_ANSI_80[byte - 0x80] : String.fromCharCode(byte);
  }
  return out;
}

function printableRatio(text) {
  const chars = [...text];
  if (chars.length === 0) return 0;
  return chars.filter((ch) => PRINTABLE_RE.test(ch)).length / chars.length;
}

function decodeTextBytes(bytes, font) {
  if (!bytes || bytes.length === 0) return "";
  if (font && font.cmap) return applyCmap(bytes, font.cmap);
  const encoding = font && font.encoding ? font.encoding : "";
  if (GBK_ENCODINGS.has(encoding)) return new TextDecoder("gbk").decode(bytes);
  if (
    UCS2_ENCODINGS.has(encoding) ||
    (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
  ) {
    const payload = bytes[0] === 0xfe && bytes[1] === 0xff ? bytes.subarray(2) : bytes;
    return new TextDecoder("utf-16be").decode(payload);
  }
  const utf8 = tryUtf8(bytes);
  if (utf8 != null && printableRatio(utf8) >= 0.7) return utf8;
  return decodeWinAnsi(bytes);
}

function resourceBody(body, objects) {
  const ref = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(body);
  if (!ref) return body;
  return objects.get(Number(ref[1])) || "";
}

function nameEnd(text, name, from = 0) {
  const needle = `/${name}`;
  let at = from;
  while ((at = text.indexOf(needle, at)) !== -1) {
    const next = text[at + needle.length];
    if (next == null || /[\s<>[\]/()]/.test(next)) return at + needle.length;
    at += needle.length;
  }
  return -1;
}

function dictInterior(text, openAt) {
  let depth = 0;
  for (let i = openAt; i < text.length - 1; i += 1) {
    if (text[i] === "<" && text[i + 1] === "<") {
      depth += 1;
      i += 1;
      continue;
    }
    if (text[i] === ">" && text[i + 1] === ">") {
      depth -= 1;
      i += 1;
      if (depth === 0) return text.slice(openAt + 2, i - 1);
    }
  }
  return "";
}

function fontEntries(resources, objects) {
  const at = nameEnd(resources, "Font");
  if (at < 0) return "";
  let i = at;
  while (resources[i] === " " || resources[i] === "\t" || resources[i] === "\n" || resources[i] === "\r") i += 1;
  if (resources.startsWith("<<", i)) return dictInterior(resources, i);
  const indirect = /^(\d+)\s+\d+\s+R\b/.exec(resources.slice(i));
  if (!indirect || !objects) return "";
  const body = objects.get(Number(indirect[1])) || "";
  const open = body.indexOf("<<");
  return open < 0 ? "" : dictInterior(body, open);
}

function fontMap(body, objects) {
  const fonts = new Map();
  const resources = resourceBody(body, objects);
  const entries = fontEntries(resources, objects);
  if (!entries) return fonts;
  for (const ref of entries.matchAll(/\/([^\s/<>]+)\s+(\d+)\s+\d+\s+R/g)) {
    const fontBody = objects.get(Number(ref[2])) || "";
    const encoding = (/\/Encoding\s*\/([^\s/<>]+)/.exec(fontBody) || [])[1] || "";
    let cmap = null;
    const toUnicode = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(fontBody);
    if (toUnicode) {
      try {
        cmap = parseToUnicode(objectStream(objects.get(Number(toUnicode[1])) || "", objects).toString("latin1"));
      } catch {
        cmap = null;
      }
    }
    fonts.set(ref[1], { encoding, cmap });
  }
  return fonts;
}

function xobjectMap(body, objects) {
  const map = new Map();
  const resources = resourceBody(body, objects);
  const dict = /\/XObject\s*<<([\s\S]*?)>>/.exec(resources);
  if (!dict) return map;
  for (const ref of dict[1].matchAll(/\/([^\s/<>]+)\s+(\d+)\s+\d+\s+R/g)) {
    map.set(ref[1], objects.get(Number(ref[2])) || "");
  }
  return map;
}

function extractMarkedContent(content, fonts, objects, xobjects, depth) {
  if (!content || content.length === 0 || depth > 3) return "";
  const tokens = tokenizeContent(content.toString("latin1"));
  let font = null;
  let textY = null;
  let pendingBreak = "";
  const parts = [];
  const push = (text) => {
    if (!text) return;
    if (parts.length > 0 && pendingBreak) parts.push(pendingBreak);
    pendingBreak = "";
    parts.push(text);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const after = tokens[index + 2];
    if (token.type === "name" && next && next.type === "num" && after && after.type === "op" && after.value === "Tf") {
      font = fonts.get(token.value) || font;
      index += 2;
      continue;
    }
    if (token.type === "op" && token.value === "T*") {
      pendingBreak = "\n";
      continue;
    }
    if (token.type === "num" && next && next.type === "num" && after && after.type === "op" && (after.value === "Td" || after.value === "TD")) {
      if (Math.abs(next.value) > 0.5) pendingBreak = "\n";
      index += 2;
      continue;
    }
    if (
      token.type === "num" &&
      tokens[index + 5] &&
      tokens[index + 5].type === "num" &&
      tokens[index + 6] &&
      tokens[index + 6].type === "op" &&
      tokens[index + 6].value === "Tm"
    ) {
      const y = tokens[index + 5].value;
      if (textY != null && Math.abs(y - textY) > 0.5) pendingBreak = "\n";
      textY = y;
      index += 6;
      continue;
    }
    if (token.type === "str" && next && next.type === "op" && (next.value === "Tj" || next.value === "'" || next.value === '"')) {
      if (next.value === "'") pendingBreak = pendingBreak || "\n";
      push(decodeTextBytes(token.bytes, font));
      index += 1;
      continue;
    }
    if (token.type === "]" && next && next.type === "op" && next.value === "TJ") {
      let start = index - 1;
      while (start >= 0 && tokens[start].type !== "[") start -= 1;
      let out = "";
      for (let cursor = start + 1; cursor < index; cursor += 1) {
        const item = tokens[cursor];
        if (item.type === "str") out += decodeTextBytes(item.bytes, font);
        else if (item.type === "num" && item.value <= -200) out += " ";
      }
      push(out);
      index += 1;
      continue;
    }
    if (token.type === "name" && next && next.type === "op" && next.value === "Do") {
      const form = xobjects.get(token.value) || "";
      if (/\/Subtype\s*\/Form\b/.test(form)) {
        try {
          const inner = objectStream(form, objects);
          push(extractMarkedContent(inner, fontMap(form, objects), objects, xobjectMap(form, objects), depth + 1));
        } catch {
          // A form that will not inflate is skipped; the page text around it still counts.
        }
      }
      index += 1;
    }
  }
  return parts.join("");
}

function contentStreams(body, objects) {
  const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(body);
  if (single) {
    try {
      return [objectStream(objects.get(Number(single[1])) || "", objects)];
    } catch {
      return [];
    }
  }
  const array = /\/Contents\s*\[([^\]]+)\]/.exec(body);
  if (!array) return [];
  const streams = [];
  for (const ref of array[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
    try {
      streams.push(objectStream(objects.get(Number(ref[1])) || "", objects));
    } catch {
      // One bad content stream does not discard the others.
    }
  }
  return streams;
}

function orderedPageBodies(objects) {
  for (const body of objects.values()) {
    if (!/\/Type\s*\/Catalog\b/.test(body)) continue;
    const pagesRef = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(body);
    if (!pagesRef) continue;
    const ordered = [];
    const seen = new Set();
    const walk = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      const pageBody = objects.get(id);
      if (!pageBody) return;
      if (/\/Type\s*\/Page\b/.test(pageBody) && !/\/Type\s*\/Pages\b/.test(pageBody)) {
        ordered.push({ id, body: pageBody });
        return;
      }
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(pageBody);
      if (!kids) return;
      for (const ref of kids[1].matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(ref[1]));
    };
    walk(Number(pagesRef[1]));
    if (ordered.length > 0) return ordered;
  }
  return [...objects.entries()]
    .filter(([, body]) => /\/Type\s*\/Page\b/.test(body) && !/\/Type\s*\/Pages\b/.test(body))
    .sort((a, b) => a[0] - b[0])
    .map(([id, body]) => ({ id, body }));
}

function pageHasImage(body, objects) {
  if (/\/Subtype\s*\/Image\b/.test(body)) return true;
  const resources = resourceBody(body, objects);
  return /\/XObject\b/.test(body) || /\/XObject\b/.test(resources);
}

function pageQuality(text, imageOnly) {
  const compact = text.replace(/\s+/g, "");
  if (compact.length === 0) return imageOnly ? "low" : "empty";
  const compactChars = [...compact];
  // Whitespace is already gone. What remains in the C0/C1 ranges is mojibake
  // from a truncated stream, not layout. Those bytes must not ride along with
  // ASCII punctuation and still clear the printable-ratio gate.
  const controls = compactChars.filter((ch) => {
    const code = ch.codePointAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  }).length;
  if (controls / compactChars.length >= CONTROL_GARBLED_RATIO) return "garbled";
  const printable = [...text].filter((ch) => PRINTABLE_RE.test(ch)).length;
  if (text.length > 0 && printable / text.length < 0.7) return "garbled";
  if (compactChars.length < MIN_COMPACT_CHARS) return "low";
  return "accepted";
}

function parsePages(bytes) {
  if (looksEncrypted(bytes)) throw new Error("pdf_encrypted");
  const objects = parseObjects(bytes);
  return orderedPageBodies(objects).map((page, index) => {
    const fonts = fontMap(page.body, objects);
    const xobjects = xobjectMap(page.body, objects);
    const text = contentStreams(page.body, objects)
      .map((stream) => extractMarkedContent(stream, fonts, objects, xobjects, 0))
      .filter(Boolean)
      .join("\n")
      .trim();
    const imageOnly = pageHasImage(page.body, objects) && text.length === 0;
    return {
      id: page.id,
      number: index + 1,
      text,
      imageOnly,
      quality: pageQuality(text, imageOnly),
    };
  });
}

function acceptedResult(opts, pages) {
  const converted = wrapPages(pages);
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: TEXT_EXTRACTOR,
    mediaType: TEXT_EXTRACTOR.mediaType,
    body: converted.body,
    locators: converted.locators,
    quality: "accepted",
  });
}

function skippedResult(opts, quality) {
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: TEXT_EXTRACTOR,
    mediaType: TEXT_EXTRACTOR.mediaType,
    body: "",
    locators: [],
    quality,
  });
}

function wrapPages(pages) {
  const locators = [];
  const body = pages
    .map((page) => {
      const locator = `page=${page.number}`;
      locators.push(locator);
      return `<!-- source-locator: ${locator} -->\n${page.text.trim()}`;
    })
    .join("\n\n");
  return { body: `${body}\n`, locators };
}

async function extractPdf(opts) {
  const {
    sourcePath,
    bytes,
    sourceSha256,
    visionExtract,
    visionModel = "",
    promptVersion = "",
    cache,
  } = opts;
  let pages;
  try {
    pages = parsePages(bytes);
  } catch (error) {
    const message = String(error && error.message ? error.message : error || "");
    if (message === "pdf_encrypted") return skippedResult(opts, "pdf_encrypted");
    if (message.startsWith("vision_") || message.startsWith("Compiler model failed:")) throw error;
    return skippedResult(opts, "pdf_unreadable");
  }
  if (pages.length === 0) return skippedResult(opts, "pdf_unreadable");
  const kept = pages.filter((page) => page.quality === "accepted");
  const needsVision = pages.filter((page) => page.quality !== "accepted");
  if (needsVision.length === 0) return acceptedResult(opts, pages);
  // A scanned page does not discard the pages that already have a text layer.
  if (typeof visionExtract !== "function") {
    if (kept.length === 0) return skippedResult(opts, "vision_declined");
    return acceptedResult(opts, kept);
  }
  const maxVisionPages = Number.isFinite(opts.maxVisionPages) ? opts.maxVisionPages : 30;
  if (needsVision.length > maxVisionPages) {
    if (kept.length === 0) throw new Error("vision_too_many_pages");
    return acceptedResult(opts, kept);
  }
  const cacheKey = extractorCacheKey({
    sourceSha256,
    extractorName: VISION_EXTRACTOR.name,
    extractorVersion: VISION_EXTRACTOR.version,
    visionModel,
    promptVersion,
  });
  const cached = readCachedResult({ cache, cacheDir: opts.cacheDir }, cacheKey);
  if (cached) return cached;
  const visionPages = [];
  for (const page of pages) {
    if (page.quality === "accepted") {
      visionPages.push({ number: page.number, text: page.text });
      continue;
    }
    let text = "";
    try {
      text = await visionExtract({
        pageNumber: page.number,
        sourcePath,
        sourceSha256,
        visionModel,
        promptVersion,
        bytes,
        mediaType: "application/pdf",
      });
    } catch (error) {
      throw classifyVisionError(error);
    }
    if (!String(text || "").trim()) throw new Error("vision_empty");
    visionPages.push({ number: page.number, text: String(text) });
  }
  const converted = wrapPages(visionPages);
  const result = withRawFrontmatter({
    sourcePath,
    sourceSha256,
    bytes,
    extractor: VISION_EXTRACTOR,
    mediaType: VISION_EXTRACTOR.mediaType,
    body: converted.body,
    locators: converted.locators,
    quality: "accepted",
  });
  storeCachedResult({ cache, cacheDir: opts.cacheDir }, cacheKey, result);
  return result;
}

module.exports = {
  extractPdf,
  buildSimplePdf,
  buildUnicodePdf,
  buildGbkPdf,
  buildEncryptedPdf,
  parsePages,
  parseToUnicode,
  applyCmap,
  GBK_SAMPLE,
};
