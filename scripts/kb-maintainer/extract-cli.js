#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { extractDocument } = require("./extract-document");
const { createDaemonSession } = require("./daemon-session");
const { createVisionExtract, findPdftoppm, transcribeWithSession } = require("./vision");
const { execFileSync } = require("node:child_process");
const os = require("node:os");

function renderPdfPage(bytes, pageNumber) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-pdf-page-"));
  try {
    const pdfPath = path.join(dir, "page.pdf");
    const prefix = path.join(dir, "out");
    fs.writeFileSync(pdfPath, bytes);
    execFileSync(
      findPdftoppm(),
      ["-f", String(pageNumber), "-l", String(pageNumber), "-png", "-singlefile", pdfPath, prefix],
      { stdio: "pipe" },
    );
    const pngPath = `${prefix}.png`;
    if (!fs.existsSync(pngPath)) throw new Error("vision_unreadable");
    return { bytes: fs.readFileSync(pngPath), mediaType: "image/png" };
  } catch (error) {
    if (error && error.message === "vision_unreadable") throw error;
    throw new Error("vision_unreadable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function progress(payload) {
  process.stderr.write(`EXTRACT_PROGRESS ${JSON.stringify(payload)}\n`);
}

async function main() {
  const inputPath = process.argv[2];
  if (!inputPath) {
    throw new Error("usage: node extract-cli.js <input.json>");
  }
  const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const bytes = fs.readFileSync(input.filePath);
  const ocr = Boolean(input.ocr);
  let visionExtract;
  if (ocr) {
    visionExtract = createVisionExtract({
      renderPdfPage,
      transcribe: async (payload) => {
        const session = await createDaemonSession({
          workRoot: input.workRoot,
          compilerModel: input.compilerModel,
        });
        try {
          return await transcribeWithSession(session, payload);
        } finally {
          if (session && typeof session.dispose === "function") await session.dispose();
        }
      },
    });
  }
  const result = await extractDocument({
    sourcePath: input.sourcePath,
    bytes,
    ocr,
    visionExtract,
    visionModel: input.compilerModel || "",
    promptVersion: input.promptVersion || "v1",
    maxVisionPages: input.maxVisionPages,
    cacheDir: input.cacheDir,
    onProgress: progress,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
