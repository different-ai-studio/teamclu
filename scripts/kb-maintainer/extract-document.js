"use strict";

const crypto = require("node:crypto");
const { extractSource } = require("./extract");

const VISION_ERRORS = /^(vision_|Compiler model failed:)/;

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function bodyFromMarkdown(markdown) {
  const text = String(markdown || "");
  const match = /^---[\s\S]*?\n---\n/.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  return body.replace(/<!-- source-locator: .*? -->\n?/g, "").trim();
}

function emitProgress(onProgress, payload) {
  if (typeof onProgress === "function") onProgress(payload);
}

function productResult(extracted, sourceSha256, usedOcr, degradedReason = "") {
  const text = extracted && extracted.quality === "accepted" ? bodyFromMarkdown(extracted.markdown) : "";
  return {
    ok: Boolean(extracted && extracted.quality === "accepted" && text),
    quality: extracted ? extracted.quality : "unreadable",
    text,
    markdown: extracted && extracted.markdown ? extracted.markdown : "",
    sourceSha256,
    extractorName: extracted && extracted.extractorName ? extracted.extractorName : "",
    extractorVersion: extracted && extracted.extractorVersion ? extracted.extractorVersion : "",
    locators: extracted && extracted.locators ? extracted.locators : [],
    usedOcr: Boolean(usedOcr),
    cached: Boolean(extracted && extracted.cached),
    degradedReason: degradedReason || (extracted && extracted.quality !== "accepted" ? extracted.quality : ""),
  };
}

async function extractDocument(opts) {
  const bytes = Buffer.isBuffer(opts.bytes) ? opts.bytes : Buffer.from(opts.bytes || []);
  const sourceSha256 = opts.sourceSha256 || sha256Hex(bytes);
  const base = {
    sourcePath: opts.sourcePath,
    bytes,
    sourceSha256,
    visionModel: opts.visionModel || "",
    promptVersion: opts.promptVersion || "v1",
    maxVisionPages: opts.maxVisionPages,
    cache: opts.cache,
    cacheDir: opts.cacheDir,
  };

  emitProgress(opts.onProgress, { stage: "extract", path: opts.sourcePath, sourceSha256 });

  const textOnly = async () => extractSource({ ...base, visionExtract: undefined });
  const wantOcr = Boolean(opts.ocr) && typeof opts.visionExtract === "function";

  if (!wantOcr) {
    try {
      return productResult(await textOnly(), sourceSha256, false);
    } catch (error) {
      return productResult(null, sourceSha256, false, String(error && error.message ? error.message : error));
    }
  }

  emitProgress(opts.onProgress, { stage: "ocr", path: opts.sourcePath, sourceSha256 });
  try {
    const extracted = await extractSource({ ...base, visionExtract: opts.visionExtract });
    const usedOcr = String(extracted.extractorName || "").includes("vision");
    return productResult(extracted, sourceSha256, usedOcr);
  } catch (error) {
    const message = String(error && error.message ? error.message : error || "");
    if (!VISION_ERRORS.test(message) && message !== "vision_too_many_pages") {
      return productResult(null, sourceSha256, false, message);
    }
    try {
      const fallback = await textOnly();
      return productResult(fallback, sourceSha256, false, message);
    } catch (fallbackError) {
      return productResult(
        null,
        sourceSha256,
        false,
        String(fallbackError && fallbackError.message ? fallbackError.message : message),
      );
    }
  }
}

module.exports = { extractDocument, bodyFromMarkdown, sha256Hex };
