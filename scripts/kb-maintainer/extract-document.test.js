"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { zipStore } = require("./zip");
const { buildSimplePdf } = require("./extract-pdf");
const { extractDocument } = require("./extract-document");
const { extractSource } = require("./extract");

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function docxBytes(text) {
  return zipStore([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
  ]);
}

test("extractDocument reads PDF, DOCX, and keeps the source hash", async () => {
  const pdf = await extractDocument({
    sourcePath: "documents/handbook/manual.pdf",
    bytes: buildSimplePdf([{ text: "员工手册正文足够长，用来通过质量门禁。" }]),
  });
  assert.equal(pdf.ok, true);
  assert.match(pdf.text, /员工手册正文/);
  assert.equal(pdf.sourceSha256.length, 64);
  assert.equal(pdf.usedOcr, false);

  const docx = await extractDocument({
    sourcePath: "documents/handbook/leave.docx",
    bytes: docxBytes("员工请假需提前申请。"),
  });
  assert.equal(docx.ok, true);
  assert.match(docx.text, /员工请假需提前申请/);
});

test("extractDocument OCRs a scanned PDF and degrades when vision fails", async () => {
  const bytes = buildSimplePdf([{ text: "", imageOnly: true }]);
  const scanned = await extractDocument({
    sourcePath: "documents/training/scan.pdf",
    bytes,
    ocr: true,
    visionExtract: async () => "扫描件上的请假规定。",
  });
  assert.equal(scanned.ok, true);
  assert.equal(scanned.usedOcr, true);
  assert.match(scanned.text, /扫描件上的请假规定/);

  const degraded = await extractDocument({
    sourcePath: "documents/training/scan.pdf",
    bytes,
    ocr: true,
    visionExtract: async () => {
      throw new Error("vision_unsupported");
    },
  });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.degradedReason, "vision_unsupported");
});

test("extractDocument skips a second OCR when the content hash is unchanged", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-extract-cache-"));
  let calls = 0;
  const opts = {
    sourcePath: "documents/handbook/notice.png",
    bytes: PNG,
    ocr: true,
    cacheDir,
    visionModel: "team-vision",
    promptVersion: "v1",
    visionExtract: async () => {
      calls += 1;
      return "明天放假";
    },
  };
  const first = await extractDocument(opts);
  const second = await extractDocument({
    ...opts,
    visionExtract: async () => {
      calls += 1;
      return "should not run";
    },
  });
  assert.equal(first.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.text, first.text);
  assert.equal(calls, 1);
});

test("extractSource reuses a cached docx extraction", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-extract-docx-"));
  const bytes = docxBytes("缓存后的制度正文足够识别。");
  const first = await extractSource({
    sourcePath: "documents/handbook/leave.docx",
    bytes,
    sourceSha256: "cd".repeat(32),
    cacheDir,
  });
  const second = await extractSource({
    sourcePath: "documents/handbook/leave.docx",
    bytes,
    sourceSha256: "cd".repeat(32),
    cacheDir,
  });
  assert.equal(first.quality, "accepted");
  assert.equal(second.cached, true);
  assert.equal(second.markdown, first.markdown);
});
