"use strict";

const { extractText, extensionOf, extractorCacheKey, withRawFrontmatter } = require("./extract-text");
const { extractOffice } = require("./extract-office");
const { extractDoc } = require("./extract-doc");
const { extractPdf } = require("./extract-pdf");
const { extractImage } = require("./extract-image");
const { readCachedResult, storeCachedResult } = require("./vision");

const TEXT_EXTS = new Set(["md", "txt", "html", "htm", "csv", "json", "yaml", "yml"]);
const OFFICE_EXTS = new Set(["docx", "pptx", "xlsx"]);
const DOC_EXTS = new Set(["doc"]);
const PDF_EXTS = new Set(["pdf"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp"]);
const AV_EXTS = new Set(["mp3", "mp4", "mov", "wav", "m4a"]);
const PIPELINE_VERSION = "2";
// Bumped when text decoding learned GBK and UTF-16, including UTF-16 without a
// BOM, so text cached as mojibake is read again. Other formats keep their
// cache: a vision result costs money.
const TEXT_PIPELINE_VERSION = "4";

function cacheIdentity(opts, ext) {
  const vision = typeof opts.visionExtract === "function" ? "ocr" : "text";
  return extractorCacheKey({
    sourceSha256: opts.sourceSha256,
    extractorName: `pipeline-${ext || "unknown"}`,
    extractorVersion: TEXT_EXTS.has(ext) ? TEXT_PIPELINE_VERSION : PIPELINE_VERSION,
    visionModel: `${vision}:${opts.visionModel || ""}`,
    promptVersion: opts.promptVersion || "",
  });
}

async function dispatchExtract(opts) {
  const ext = extensionOf(opts.sourcePath);
  if (TEXT_EXTS.has(ext)) return extractText(opts);
  if (DOC_EXTS.has(ext)) return extractDoc(opts);
  if (OFFICE_EXTS.has(ext)) return extractOffice(opts);
  if (PDF_EXTS.has(ext)) return extractPdf(opts);
  if (IMAGE_EXTS.has(ext)) return extractImage(opts);
  if (AV_EXTS.has(ext)) {
    return withRawFrontmatter({
      sourcePath: opts.sourcePath,
      sourceSha256: opts.sourceSha256,
      bytes: opts.bytes,
      extractor: { name: "av-unsupported-v1", version: "1" },
      mediaType: "application/octet-stream",
      body: "",
      locators: [],
      quality: "unsupported",
    });
  }
  throw new Error(`unsupported source extension: ${ext || "(none)"}`);
}

async function extractSource(opts) {
  const ext = extensionOf(opts.sourcePath);
  const cacheKey = cacheIdentity(opts, ext);
  const cached = readCachedResult(opts, cacheKey);
  if (cached) return { ...cached, cached: true };
  const result = await dispatchExtract(opts);
  if (result && result.quality === "accepted") {
    storeCachedResult(opts, cacheKey, result);
  }
  return result;
}

/** Compile-state identity for text sources. Empty for other formats, whose
 * extractor version is recorded only after extraction. */
function compileExtractorCacheKey({ sourcePath, sourceSha256 }) {
  const ext = extensionOf(sourcePath);
  if (!TEXT_EXTS.has(ext) || !sourceSha256) return "";
  return extractorCacheKey({
    sourceSha256,
    extractorName: `text-pipeline-${ext}`,
    extractorVersion: TEXT_PIPELINE_VERSION,
  });
}

module.exports = { extractSource, PIPELINE_VERSION, TEXT_PIPELINE_VERSION, compileExtractorCacheKey };
