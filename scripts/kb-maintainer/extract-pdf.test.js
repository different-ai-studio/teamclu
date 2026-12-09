"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractPdf,
  buildSimplePdf,
  buildUnicodePdf,
  buildGbkPdf,
  buildEncryptedPdf,
  parsePages,
  parseToUnicode,
  applyCmap,
  GBK_SAMPLE,
} = require("./extract-pdf");

const SHA = "cd".repeat(32);

test("extractPdf accepts a text PDF with page locators", async () => {
  const bytes = buildSimplePdf([{ text: "员工手册正文足够长，用来通过质量门禁。" }]);
  const result = await extractPdf({
    sourcePath: "documents/handbook/manual.pdf",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.equal(result.extractorName, "pdf-text-v1");
  assert.match(result.markdown, /source-locator: page=1/);
  assert.match(result.markdown, /员工手册正文/);
});

test("extractPdf does not concatenate low-quality text with vision output", async () => {
  const bytes = buildSimplePdf([{ text: "", imageOnly: true }]);
  const visionCalls = [];
  const result = await extractPdf({
    sourcePath: "documents/training/scan.pdf",
    bytes,
    sourceSha256: SHA,
    visionModel: "team-vision",
    promptVersion: "v1",
    visionExtract: async ({ pageNumber }) => {
      visionCalls.push(pageNumber);
      return `# 扫描课件\n第 ${pageNumber} 页的可读文字。`;
    },
  });
  assert.equal(result.quality, "accepted");
  assert.equal(result.extractorName, "pdf-vision-v1");
  assert.match(result.markdown, /source-locator: page=1/);
  assert.match(result.markdown, /可读文字/);
  assert.doesNotMatch(result.markdown, /imageOnly|XObject|\?\?\?\?/);
  assert.deepEqual(visionCalls, [1]);
});

test("extractPdf fails closed when quality is low and vision is unavailable", async () => {
  const bytes = buildSimplePdf([{ text: "", imageOnly: true }]);
  const result = await extractPdf({
    sourcePath: "documents/training/scan.pdf",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "vision_declined");
});

test("extractPdf reads Chinese from a ToUnicode PDF, including hex glyphs and object streams", async () => {
  const text = "员工手册：年假十五天。病假需要主管审批。";
  for (const bytes of [
    buildUnicodePdf([{ text }]),
    buildUnicodePdf([{ text }], { hex: true }),
    buildUnicodePdf([{ text }], { poison: true }),
    buildUnicodePdf([{ text }], { objectStream: true }),
  ]) {
    const pages = parsePages(bytes);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].quality, "accepted");
    assert.equal(pages[0].text, text);
    const result = await extractPdf({
      sourcePath: "documents/手册/员工手册.PDF",
      bytes,
      sourceSha256: SHA,
    });
    assert.equal(result.quality, "accepted");
    assert.match(result.markdown, /年假十五天/);
  }
});

test("extractPdf reads a GBK-encoded PDF that has no ToUnicode map", async () => {
  const result = await extractPdf({
    sourcePath: "documents/手册/制度.pdf",
    bytes: buildGbkPdf(),
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, new RegExp(GBK_SAMPLE.slice(0, 8)));
});

test("parseToUnicode applies bfchar and bfrange", () => {
  const cmap = parseToUnicode(`
    1 begincodespacerange
    <0000> <FFFF>
    endcodespacerange
    1 beginbfchar
    <0001> <5458>
    endbfchar
    1 beginbfrange
    <0002> <0003> <5DE5>
    endbfrange
  `);
  assert.equal(cmap.width, 2);
  assert.equal(applyCmap(Buffer.from([0x00, 0x01, 0x00, 0x02, 0x00, 0x03]), cmap), "员工左");
});

test("extractPdf keeps text pages when another page is a scan", async () => {
  const bytes = buildSimplePdf([
    { text: "员工手册正文足够长，用来通过质量门禁。" },
    { text: "", imageOnly: true },
  ]);
  const result = await extractPdf({
    sourcePath: "documents/手册/混合.pdf",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /员工手册正文/);
  assert.match(result.markdown, /source-locator: page=1/);
  assert.doesNotMatch(result.markdown, /page=2/);
});

test("extractPdf skips a password-protected PDF without failing closed as a crash", async () => {
  const result = await extractPdf({
    sourcePath: "documents/手册/加密.pdf",
    bytes: buildEncryptedPdf(),
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "pdf_encrypted");
  assert.equal(result.markdown.includes("员工"), false);
});

test("extractPdf reports a corrupt file instead of throwing", async () => {
  const result = await extractPdf({
    sourcePath: "documents/手册/损坏.pdf",
    bytes: Buffer.from("this is not a pdf"),
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "pdf_unreadable");
});

test("extractPdf reads a page whose /Length object id has two or more digits", () => {
  const text = "员工手册：年假十五天。病假需要主管审批。";
  const pages = parsePages(buildUnicodePdf([{ text }], { indirectLength: true }));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].quality, "accepted");
  assert.equal(pages[0].text, text);
});

test("extractPdf follows an indirect /Font dictionary to ToUnicode", () => {
  const text = "员工手册：年假十五天。病假需要主管审批。";
  const pages = parsePages(buildUnicodePdf([{ text }], { indirectFont: true }));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].quality, "accepted");
  assert.equal(pages[0].text, text);
});

test("extractPdf reads LibreOffice-shaped indirect length and indirect font together", () => {
  const text = "员工手册：年假十五天。病假需要主管审批。";
  const pages = parsePages(buildUnicodePdf([{ text }], { indirectLength: true, indirectFont: true }));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].quality, "accepted");
  assert.equal(pages[0].text, text);
});

test("extractPdf keeps a contents page whose leader dots are ellipses", async () => {
  const line = `一、课程性质 ${"…".repeat(24)} 1`;
  const text = `${line}\n`.repeat(4).trim();
  const bytes = buildSimplePdf([{ text }]);
  const pages = parsePages(bytes);
  assert.equal(pages[0].quality, "accepted");
  assert.match(pages[0].text, /课程性质/);
  assert.match(pages[0].text, /…/);
  const midline = buildSimplePdf([{ text: `${"附录 "}${"⋯".repeat(24)} 80`.repeat(4) }]);
  assert.equal(parsePages(midline)[0].quality, "accepted");
  const leaders = buildSimplePdf([{ text: `${"附录 "}${"‥".repeat(24)} 80`.repeat(4) }]);
  assert.equal(parsePages(leaders)[0].quality, "accepted");
  const result = await extractPdf({
    sourcePath: "documents/手册/目录.pdf",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /课程性质/);
});

test("extractPdf treats tab-separated prose as readable", () => {
  const text = `${"甲\t".repeat(40)}员工手册正文足够长`;
  const pages = parsePages(buildSimplePdf([{ text }]));
  assert.equal(pages[0].quality, "accepted");
  assert.match(pages[0].text, /员工手册正文足够长/);
});

test("extractPdf does not accept control-character mojibake", async () => {
  const controls = Array.from({ length: 40 }, (_, i) => String.fromCharCode(1 + (i % 8))).join("");
  const text = `${controls}${"\n".repeat(40)}${"NOT_READABLE_MARKER".repeat(8)}`;
  const bytes = buildSimplePdf([{ text }]);
  const pages = parsePages(bytes);
  assert.equal(pages[0].quality, "garbled");
  const result = await extractPdf({
    sourcePath: "documents/手册/乱码.pdf",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "vision_declined");
  assert.equal(result.markdown.includes("NOT_READABLE_MARKER"), false);
  const stray = parsePages(buildSimplePdf([{ text: "员工手册正文足够长，用来通过质量门禁。\u0001" }]));
  assert.equal(stray[0].quality, "accepted");
  assert.match(stray[0].text, /员工手册正文足够长/);
});

test("extractPdf caches vision pages by extractor cache key", async () => {
  const bytes = buildSimplePdf([{ text: "", imageOnly: true }]);
  const cache = new Map();
  let calls = 0;
  const opts = {
    sourcePath: "documents/training/scan.pdf",
    bytes,
    sourceSha256: SHA,
    visionModel: "team-vision",
    promptVersion: "v1",
    cache,
    visionExtract: async () => {
      calls += 1;
      return "缓存页";
    },
  };
  const first = await extractPdf(opts);
  const second = await extractPdf(opts);
  assert.equal(calls, 1);
  assert.equal(first.markdown, second.markdown);
});
