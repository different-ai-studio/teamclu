"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractDoc } = require("./extract-doc");
const { extractSource } = require("./extract");
const { extractOffice } = require("./extract-office");
const { buildWord97Doc } = require("./doc-fixture");
const { zipStore } = require("./zip");
const { explainFailure } = require("./desktop-runner");

const SHA = "cd".repeat(32);

function extract(bytes, sourcePath = "documents/handbook/leave.doc") {
  return extractDoc({ sourcePath, bytes, sourceSha256: SHA });
}

test("extractDoc keeps Word 97 paragraphs, including a field result", () => {
  const bytes = buildWord97Doc({
    paragraphs: ["请假制度", "见\u0013 HYPERLINK \"http://x\" \u0014员工请假需提前申请。\u0015"],
  });
  const result = extract(bytes);
  assert.equal(result.quality, "accepted");
  assert.equal(result.extractorName, "office-doc-v1");
  assert.equal(result.extractorVersion, "1");
  assert.deepEqual(result.locators, ["para=1", "para=2"]);
  assert.match(result.markdown, /source-locator: para=1/);
  assert.match(result.markdown, /请假制度/);
  assert.match(result.markdown, /员工请假需提前申请/);
  assert.doesNotMatch(result.markdown, /HYPERLINK/);
  assert.match(result.markdown, /media_type: application\/msword/);
});

test("extractDoc reads a compressed Windows-1252 piece and a following Unicode piece", () => {
  const bytes = buildWord97Doc({
    pieces: [
      { text: "Leave policy\r", compressed: true },
      { text: "员工请假需提前申请。\r", compressed: false },
    ],
    prcPrefix: true,
    whichTable: 0,
  });
  const result = extract(bytes);
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /Leave policy/);
  assert.match(result.markdown, /员工请假需提前申请/);
  assert.ok(result.markdown.indexOf("Leave policy") < result.markdown.indexOf("员工请假需提前申请"));
});

test("extractDoc decodes a Far East compressed piece as GB18030", () => {
  const bytes = buildWord97Doc({
    pieces: [{ bytes: Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d]) }],
    farEast: true,
    lidFE: 0x0804,
  });
  const result = extract(bytes);
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /中文/);
});

test("extractDoc reads a Word stream stored in the FAT when it is at least 4096 bytes", () => {
  const bytes = buildWord97Doc({ paragraphs: ["制度"], padWordTo: 4096 });
  const result = extract(bytes);
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /制度/);
});

test("extractDoc reads a .doc name that is actually a docx package", () => {
  const bytes = zipStore([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>请假制度</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
  ]);
  const result = extract(bytes);
  assert.equal(result.quality, "accepted");
  assert.equal(result.extractorName, "office-doc-v1");
  assert.match(result.markdown, /请假制度/);
});

test("extractSource still dispatches a real .docx through the docx extractor", async () => {
  const bytes = zipStore([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>制度</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
  ]);
  const office = await extractSource({
    sourcePath: "documents/handbook/leave.docx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(office.extractorName, "office-docx-v1");
  assert.match(office.markdown, /制度/);
  const direct = await extractOffice({ sourcePath: "documents/handbook/leave.docx", bytes, sourceSha256: SHA });
  assert.equal(direct.extractorName, "office-docx-v1");
});

test("extractDoc skips a password-protected or obfuscated Word file", () => {
  for (const options of [{ encrypted: true }, { obfuscated: true }, { encryptionOnly: true }]) {
    const result = extract(buildWord97Doc(options));
    assert.equal(result.quality, "doc_encrypted", JSON.stringify(options));
    assert.equal(
      explainFailure(`extraction ${result.quality}`, "documents/handbook/leave.doc"),
      "This Word document is password-protected, so it was skipped.",
    );
  }
});

test("extractDoc skips an unreadable or pre-Word-97 file with a specific reason", () => {
  const cases = [
    { bytes: Buffer.from("not a word document"), quality: "doc_unreadable" },
    { bytes: Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(16)]), quality: "doc_unreadable" },
    { bytes: buildWord97Doc({ corruptIdent: true }), quality: "doc_unreadable" },
    { bytes: buildWord97Doc({ legacy: true }), quality: "doc_legacy" },
    { bytes: buildWord97Doc({ ident: 0xa5dc }), quality: "doc_legacy" },
  ];
  for (const item of cases) {
    const result = extract(item.bytes);
    assert.equal(result.quality, item.quality);
  }
  assert.equal(
    explainFailure("extraction doc_unreadable", "documents/handbook/leave.doc"),
    "This Word document is damaged or could not be parsed, so it was skipped.",
  );
  assert.equal(
    explainFailure("extraction doc_legacy", "documents/handbook/leave.doc"),
    "This Word document is older than Word 97, so it was skipped.",
  );
});
