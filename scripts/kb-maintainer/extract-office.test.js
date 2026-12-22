"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { zipStore } = require("./zip");
const { extractOffice, officeVisionPages } = require("./extract-office");

const SHA = "ab".repeat(32);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

test("extractOffice keeps docx paragraphs with locators", async () => {
  const bytes = zipStore([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>请假制度</w:t></w:r></w:p><w:p><w:r><w:t>员工请假需提前申请。</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
  ]);
  const result = await extractOffice({
    sourcePath: "documents/handbook/leave.docx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.equal(result.extractorName, "office-docx-v1");
  assert.match(result.markdown, /source-locator: para=1/);
  assert.match(result.markdown, /请假制度/);
  assert.match(result.markdown, /员工请假需提前申请/);
});

test("extractOffice keeps docx headings and tables", async () => {
  const bytes = zipStore([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>请假制度</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>岗位</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>天数</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>员工</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>十五</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
      ),
    },
  ]);
  const result = await extractOffice({
    sourcePath: "documents/handbook/leave.docx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.quality, "accepted");
  assert.match(result.markdown, /source-locator: heading=请假制度/);
  assert.match(result.markdown, /# 请假制度/);
  assert.match(result.markdown, /source-locator: table=1/);
  assert.match(result.markdown, /\| 岗位 \| 天数 \|/);
  assert.match(result.markdown, /\| 员工 \| 十五 \|/);
});

test("extractOffice keeps pptx slide boundaries", async () => {
  const bytes = zipStore([
    {
      name: "ppt/slides/slide2.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:t>第二页</a:t></p:sld>`,
      ),
    },
    {
      name: "ppt/slides/slide1.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:t>封面</a:t></p:sld>`,
      ),
    },
  ]);
  const result = await extractOffice({
    sourcePath: "documents/training/deck.pptx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.extractorName, "office-pptx-v1");
  assert.deepEqual(result.locators, ["slide=1", "slide=2"]);
  assert.match(result.markdown, /封面[\s\S]*第二页/);
});

test("extractOffice OCRs an image-only pptx slide and caches the transcription", async () => {
  const bytes = zipStore([
    {
      name: "ppt/slides/slide1.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:pic/></p:sld>`,
      ),
    },
    {
      name: "ppt/slides/_rels/slide1.xml.rels",
      data: Buffer.from(
        `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`,
      ),
    },
    { name: "ppt/media/image1.png", data: PNG },
  ]);
  assert.equal(officeVisionPages("documents/training/scan.pptx", bytes).pages, 1);
  const declined = await extractOffice({
    sourcePath: "documents/training/scan.pptx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(declined.quality, "vision_declined");

  let calls = 0;
  const cache = new Map();
  const opts = {
    sourcePath: "documents/training/scan.pptx",
    bytes,
    sourceSha256: SHA,
    visionModel: "team-vision",
    promptVersion: "v1",
    cache,
    visionExtract: async ({ mediaType }) => {
      calls += 1;
      assert.equal(mediaType, "image/png");
      return "扫描课件第一页";
    },
  };
  const first = await extractOffice(opts);
  const second = await extractOffice({
    ...opts,
    visionExtract: async () => {
      calls += 1;
      return "should not run";
    },
  });
  assert.equal(first.quality, "accepted");
  assert.equal(first.extractorName, "office-pptx-vision-v1");
  assert.match(first.markdown, /扫描课件第一页/);
  assert.equal(second.markdown, first.markdown);
  assert.equal(calls, 1);
});

test("extractOffice keeps xlsx sheet and row locators", async () => {
  const bytes = zipStore([
    {
      name: "xl/sharedStrings.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>岗位</t></si><si><t>职责</t></si></sst>`,
      ),
    },
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="职责" r:id="rId1"/></sheets></workbook>`,
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row></sheetData></worksheet>`,
      ),
    },
  ]);
  const result = await extractOffice({
    sourcePath: "documents/handbook/roles.xlsx",
    bytes,
    sourceSha256: SHA,
  });
  assert.equal(result.extractorName, "office-xlsx-v1");
  assert.match(result.markdown, /source-locator: sheet=职责&row=1/);
  assert.match(result.markdown, /岗位/);
  assert.match(result.markdown, /职责/);
});
