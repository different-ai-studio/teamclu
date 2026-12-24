"use strict";

const { unzip } = require("./zip");
const { extractorCacheKey, withRawFrontmatter } = require("./extract-text");
const { xlsxSheets, markdownHeader, markdownRow } = require("./table-source");
const { classifyVisionError, imageLooksReadable, readCachedResult, storeCachedResult } = require("./vision");

const MIN_COMPACT_CHARS = 8;
const TEXT_META = {
  docx: {
    name: "office-docx-v1",
    version: "2",
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  pptx: {
    name: "office-pptx-v1",
    version: "2",
    mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
  xlsx: {
    name: "office-xlsx-v1",
    version: "2",
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
};
const VISION_META = {
  docx: { name: "office-docx-vision-v1", version: "1", mediaType: TEXT_META.docx.mediaType },
  pptx: { name: "office-pptx-vision-v1", version: "1", mediaType: TEXT_META.pptx.mediaType },
};

function xmlTexts(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g");
  let match;
  while ((match = re.exec(xml))) {
    out.push(decodeXml(match[1].replace(/<[^>]+>/g, "")));
  }
  return out;
}

function decodeXml(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function compactLength(text) {
  return String(text || "").replace(/\s+/g, "").length;
}

function headingLevel(style) {
  const value = String(style || "").trim();
  if (!value) return 0;
  if (/^(title|标题)$/i.test(value)) return 1;
  const numbered = /(?:heading|标题)\s*([1-6])/i.exec(value);
  if (numbered) return Number(numbered[1]);
  return 0;
}

function paragraphText(block) {
  return xmlTexts(block, "w:t").join("").trim();
}

function paragraphStyle(block) {
  const match = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/.exec(block);
  return match ? match[1] : "";
}

function nextTag(xml, from) {
  const slice = xml.slice(from);
  const tableAt = slice.search(/<w:tbl[\s>]/);
  const paraAt = slice.search(/<w:p[\s>]/);
  if (tableAt < 0 && paraAt < 0) return null;
  if (tableAt >= 0 && (paraAt < 0 || tableAt < paraAt)) {
    return { kind: "tbl", at: from + tableAt };
  }
  return { kind: "p", at: from + paraAt };
}

function closeTag(xml, openAt, tag) {
  const open = new RegExp(`<${tag}[\\s>]`, "g");
  const close = `</${tag}>`;
  let depth = 0;
  let cursor = openAt;
  while (cursor < xml.length) {
    open.lastIndex = cursor;
    const nextOpen = open.exec(xml);
    const nextClose = xml.indexOf(close, cursor);
    if (nextClose < 0) return xml.length;
    if (nextOpen && nextOpen.index < nextClose) {
      depth += 1;
      cursor = nextOpen.index + tag.length + 1;
      continue;
    }
    depth -= 1;
    cursor = nextClose + close.length;
    if (depth <= 0) return cursor;
  }
  return xml.length;
}

function extractTable(block) {
  const rows = [];
  const rowRe = /<w:tr[\s>][\s\S]*?<\/w:tr>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(block))) {
    const cells = [];
    const cellRe = /<w:tc[\s>][\s\S]*?<\/w:tc>/g;
    let cellMatch;
    while ((cellMatch = cellRe.exec(rowMatch[0]))) {
      cells.push(xmlTexts(cellMatch[0], "w:t").join("").trim());
    }
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows;
}

function mediaTypeForName(name) {
  const ext = String(name || "").split(".").pop().toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  return "";
}

function imageExt(name) {
  const ext = String(name || "").split(".").pop().toLowerCase();
  return ext === "jpeg" ? "jpg" : ext;
}

function resolveTarget(baseDir, target) {
  const raw = String(target || "").replace(/\\/g, "/");
  if (!raw || raw.startsWith("/")) return raw.replace(/^\//, "");
  const parts = `${baseDir}/${raw}`.split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function relationshipTargets(files, relsPath, baseDir) {
  const xml = files.get(relsPath);
  if (!xml) return [];
  const text = xml.toString("utf8");
  const targets = [];
  for (const match of text.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = match[1];
    const type = /\bType="([^"]+)"/.exec(attrs);
    const target = /\bTarget="([^"]+)"/.exec(attrs);
    if (!target) continue;
    if (type && !/image/i.test(type[1]) && !/\.(png|jpe?g|webp)$/i.test(target[1])) continue;
    targets.push(resolveTarget(baseDir, target[1]));
  }
  return targets;
}

function readableImages(files, names) {
  const images = [];
  for (const name of names) {
    const bytes = files.get(name);
    if (!bytes) continue;
    const ext = imageExt(name);
    if (!imageLooksReadable(ext === "jpg" ? "jpg" : ext, bytes)) continue;
    images.push({ name, bytes, mediaType: mediaTypeForName(name) });
  }
  return images;
}

function extractDocx(files) {
  const xmlFile = files.get("word/document.xml");
  if (!xmlFile) throw new Error("docx missing word/document.xml");
  const xml = xmlFile.toString("utf8");
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(xml);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;
  const locators = [];
  const parts = [];
  let paraIndex = 0;
  let tableIndex = 0;
  let cursor = 0;
  while (cursor < bodyXml.length) {
    const next = nextTag(bodyXml, cursor);
    if (!next) break;
    if (next.kind === "tbl") {
      const end = closeTag(bodyXml, next.at, "w:tbl");
      const rows = extractTable(bodyXml.slice(next.at, end));
      cursor = end;
      if (rows.length === 0) continue;
      tableIndex += 1;
      const locator = `table=${tableIndex}`;
      locators.push(locator);
      const width = Math.max(...rows.map((row) => row.length));
      const lines = [markdownRow(rows[0], width), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
      for (const row of rows.slice(1)) lines.push(markdownRow(row, width));
      parts.push(`<!-- source-locator: ${locator} -->\n${lines.join("\n")}`);
      continue;
    }
    const end = closeTag(bodyXml, next.at, "w:p");
    const block = bodyXml.slice(next.at, end);
    cursor = end;
    const text = paragraphText(block);
    if (!text) continue;
    paraIndex += 1;
    const level = headingLevel(paragraphStyle(block));
    const locator = level ? `heading=${text}` : `para=${paraIndex}`;
    locators.push(locator);
    const rendered = level ? `${"#".repeat(level)} ${text}` : text;
    parts.push(`<!-- source-locator: ${locator} -->\n${rendered}`);
  }
  const images = readableImages(
    files,
    [...files.keys()].filter((name) => /^word\/media\//i.test(name)),
  );
  return { body: parts.length ? `${parts.join("\n\n")}\n` : "", locators, images };
}

function parsePptxSlides(files) {
  const slides = [...files.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => Number(/\d+/.exec(a)[0]) - Number(/\d+/.exec(b)[0]));
  return slides.map((name) => {
    const num = Number(/\d+/.exec(name)[0]);
    const xml = files.get(name).toString("utf8");
    const text = xmlTexts(xml, "a:t").join("\n").trim();
    const rels = relationshipTargets(files, `ppt/slides/_rels/slide${num}.xml.rels`, "ppt/slides");
    const images = readableImages(files, rels);
    const needsVision = compactLength(text) < MIN_COMPACT_CHARS && images.length > 0;
    return { number: num, text, images, needsVision };
  });
}

function extractPptx(files) {
  const slides = parsePptxSlides(files);
  const locators = [];
  const parts = slides.map((slide) => {
    const locator = `slide=${slide.number}`;
    locators.push(locator);
    return `<!-- source-locator: ${locator} -->\n${slide.text}`;
  });
  return {
    body: `${parts.join("\n\n")}\n`,
    locators,
    slides,
    images: slides.flatMap((slide) => slide.images),
  };
}

function extractXlsx(bytes) {
  const sheets = xlsxSheets(bytes);
  const locators = [];
  const parts = [];
  for (const sheet of sheets) {
    sheet.rows.forEach((row, rowIndex) => {
      const locator = `sheet=${sheet.name}&row=${rowIndex + 1}`;
      locators.push(locator);
      const width = row.length;
      const line = rowIndex === 0 && sheet.rows.length > 1
        ? markdownHeader(row).join("\n")
        : markdownRow(row, width);
      parts.push(`<!-- source-locator: ${locator} -->\n${line}`);
    });
  }
  return { body: parts.length ? `${parts.join("\n\n")}\n` : "", locators };
}

function convertDocxBytes(bytes) {
  return extractDocx(unzip(bytes));
}

function proseOf(body) {
  return String(body || "").replace(/<!-- source-locator: .*? -->/g, "").trim();
}

function skippedOffice(opts, meta, quality) {
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: meta,
    mediaType: meta.mediaType,
    body: "",
    locators: [],
    quality,
  });
}

function acceptedOffice(opts, meta, converted) {
  return withRawFrontmatter({
    sourcePath: opts.sourcePath,
    sourceSha256: opts.sourceSha256,
    bytes: opts.bytes,
    extractor: meta,
    mediaType: meta.mediaType,
    body: converted.body,
    locators: converted.locators,
    quality: proseOf(converted.body) ? "accepted" : "empty",
  });
}

async function ocrImages(opts, images, pageNumber) {
  const texts = [];
  for (const image of images) {
    let text = "";
    try {
      text = await opts.visionExtract({
        pageNumber,
        sourcePath: opts.sourcePath,
        sourceSha256: opts.sourceSha256,
        visionModel: opts.visionModel || "",
        promptVersion: opts.promptVersion || "",
        bytes: image.bytes,
        mediaType: image.mediaType,
      });
    } catch (error) {
      throw classifyVisionError(error);
    }
    if (String(text || "").trim()) texts.push(String(text).trim());
  }
  return texts.join("\n\n");
}

async function extractOffice(opts) {
  const ext = opts.sourcePath.split(".").pop().toLowerCase();
  const meta = TEXT_META[ext];
  if (!meta) throw new Error(`unsupported office extension ${ext}`);
  let files;
  try {
    files = unzip(opts.bytes);
  } catch {
    return skippedOffice(opts, meta, `${ext}_unreadable`);
  }

  if (ext === "xlsx") {
    try {
      return acceptedOffice(opts, meta, extractXlsx(opts.bytes));
    } catch {
      return skippedOffice(opts, meta, "xlsx_unreadable");
    }
  }

  let converted;
  try {
    converted = ext === "docx" ? extractDocx(files) : extractPptx(files);
  } catch {
    return skippedOffice(opts, meta, `${ext}_unreadable`);
  }

  const slidesNeedingVision = ext === "pptx" ? converted.slides.filter((slide) => slide.needsVision) : [];
  const docxNeedsVision = ext === "docx" && compactLength(proseOf(converted.body)) < MIN_COMPACT_CHARS && converted.images.length > 0;
  const needsVision = slidesNeedingVision.length > 0 || docxNeedsVision;
  if (!needsVision) return acceptedOffice(opts, meta, converted);

  if (typeof opts.visionExtract !== "function") {
    if (proseOf(converted.body)) return acceptedOffice(opts, meta, converted);
    return skippedOffice(opts, VISION_META[ext], "vision_declined");
  }

  const maxVisionPages = Number.isFinite(opts.maxVisionPages) ? opts.maxVisionPages : 30;
  const visionCount = ext === "pptx" ? slidesNeedingVision.length : converted.images.length;
  if (visionCount > maxVisionPages) {
    if (proseOf(converted.body)) return acceptedOffice(opts, meta, converted);
    throw new Error("vision_too_many_pages");
  }

  const cacheKey = extractorCacheKey({
    sourceSha256: opts.sourceSha256,
    extractorName: VISION_META[ext].name,
    extractorVersion: VISION_META[ext].version,
    visionModel: opts.visionModel || "",
    promptVersion: opts.promptVersion || "",
  });
  const cached = readCachedResult({ cache: opts.cache, cacheDir: opts.cacheDir }, cacheKey);
  if (cached) return cached;

  if (ext === "docx") {
    const text = await ocrImages(opts, converted.images, 1);
    if (!text) throw new Error("vision_empty");
    converted = {
      body: `<!-- source-locator: image=1 -->\n${text}\n`,
      locators: ["image=1"],
    };
  } else {
    const locators = [];
    const parts = [];
    for (const slide of converted.slides) {
      const locator = `slide=${slide.number}`;
      locators.push(locator);
      let text = slide.text;
      if (slide.needsVision) {
        text = await ocrImages(opts, slide.images, slide.number);
        if (!text) throw new Error("vision_empty");
      }
      parts.push(`<!-- source-locator: ${locator} -->\n${text}`);
    }
    converted = { body: `${parts.join("\n\n")}\n`, locators };
  }

  const result = acceptedOffice(opts, VISION_META[ext], converted);
  storeCachedResult({ cache: opts.cache, cacheDir: opts.cacheDir }, cacheKey, result);
  return result;
}

function officeVisionPages(sourcePath, bytes) {
  const ext = sourcePath.split(".").pop().toLowerCase();
  if (ext !== "pptx" && ext !== "docx") return { pages: 0, unreadable: false };
  let files;
  try {
    files = unzip(bytes);
  } catch {
    return { pages: 0, unreadable: true };
  }
  try {
    if (ext === "docx") {
      const converted = extractDocx(files);
      if (compactLength(proseOf(converted.body)) >= MIN_COMPACT_CHARS) return { pages: 0, unreadable: false };
      return { pages: converted.images.length, unreadable: false };
    }
    const slides = parsePptxSlides(files);
    return { pages: slides.filter((slide) => slide.needsVision).length, unreadable: false };
  } catch {
    return { pages: 0, unreadable: true };
  }
}

module.exports = {
  extractOffice,
  convertDocxBytes,
  parsePptxSlides,
  officeVisionPages,
};
