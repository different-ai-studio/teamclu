"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizePreparedRun } = require("./desktop-runner");

test("summarizePreparedRun hides pipeline details behind a publish summary", () => {
  const summary = summarizePreparedRun({
    runId: "run-1",
    plan: {
      add: [{ path: "documents/handbook/a.md" }],
      update: [{ path: "documents/handbook/b.md" }],
      delete: [],
      unchanged: [{ path: "documents/handbook/c.md" }],
    },
    ingest: {
      counts: { imported: 2, rolled_back: 1, retracted: 0, unchanged: 1 },
      failures: [{ path: "documents/handbook/bad.md", error: "quality gate" }],
    },
    lint: { ok: false, errors: ["pages/a.md: dead link"], warnings: [] },
    estimate: {
      visionPages: 3,
      estimatedCost: 0.36,
      currency: "CNY",
    },
    publishPlan: {
      fromCommit: "a".repeat(40),
      toCommit: "b".repeat(40),
      baseTreeHash: "d".repeat(64),
      targetTreeHash: "c".repeat(64),
      create: ["pages/a.md", "index.md"],
      update: ["pages/b.md"],
      delete: [],
    },
  });

  assert.deepEqual(summary, {
    runId: "run-1",
    baseTreeHash: "d".repeat(64),
    targetCommit: "b".repeat(40),
    targetTreeHash: "c".repeat(64),
    sourceCount: 3,
    retractCount: 0,
    restrictedPrefixes: [],
    restrictedFolderCount: 0,
    restrictedRetractCount: 0,
    added: 1,
    updated: 1,
    deleted: 0,
    failed: 1,
    visionPages: 3,
    estimatedCost: 0.36,
    currency: "CNY",
    canPublish: false,
    blockers: [
      "documents/handbook/bad.md: quality gate",
      "pages/a.md: dead link",
    ],
    warnings: [],
  });
});

test("summarizePreparedRun lets passed pages publish while failed sources wait", () => {
  const summary = summarizePreparedRun({
    runId: "run-partial",
    plan: {
      add: [{ path: "documents/features/ok.md" }, { path: "documents/features/bad.md" }],
      update: [],
      delete: [],
      unchanged: [],
    },
    ingest: {
      counts: { imported: 1, rolled_back: 1, retracted: 0, unchanged: 0 },
      failures: [{ path: "documents/features/bad.md", error: "quality gate" }],
    },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["pages/ok.md", "index.md"], update: [], delete: [] },
  });

  assert.equal(summary.failed, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.canPublish, true);
  assert.deepEqual(summary.blockers, ["documents/features/bad.md: quality gate"]);
});

test("summarizePreparedRun counts present sources separately from retracts", () => {
  const summary = summarizePreparedRun({
    runId: "run-retract",
    plan: {
      add: [],
      update: [],
      delete: [
        { path: "documents/handbook/gone-a.md" },
        { path: "documents/handbook/gone-b.md" },
      ],
      unchanged: [{ path: "documents/handbook/kept.md" }],
    },
    ingest: { failures: [], counts: { retracted: 2, unchanged: 1 } },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: [], update: ["pages/kept.md"], delete: ["pages/gone.md"] },
  });

  assert.equal(summary.sourceCount, 1);
  assert.equal(summary.retractCount, 2);
  assert.equal(summary.deleted, 1);
  assert.equal(summary.canPublish, true);
});

test("summarizePreparedRun does not count a failed retract as done or publishable", () => {
  const summary = summarizePreparedRun({
    runId: "run-retract-failed",
    plan: {
      add: [{ path: "documents/features/ok.md" }],
      update: [],
      delete: [{ path: "documents/handbook/gone.md" }],
      unchanged: [],
    },
    ingest: {
      counts: { imported: 1, rolled_back: 1, retracted: 0, unchanged: 0 },
      failures: [
        {
          path: "documents/handbook/gone.md",
          action: "delete",
          error: "delete did not retract pages/gone.md: still cites documents/handbook/gone.md",
        },
      ],
    },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["pages/ok.md"], update: [], delete: [] },
  });

  assert.equal(summary.retractCount, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.canPublish, false);
  assert.equal(
    summary.blockers.includes("No source files were found in the selected folders."),
    false,
  );
  assert.ok(
    summary.blockers.some((blocker) =>
      blocker.includes("A deleted source is still cited. Compile again before publishing."),
    ),
  );
});

test("summarizePreparedRun keeps a failed retract from looking like an empty selection", () => {
  const summary = summarizePreparedRun({
    runId: "run-retract-only",
    plan: {
      add: [],
      update: [],
      delete: [{ path: "documents/handbook/gone.md" }],
      unchanged: [],
    },
    ingest: {
      counts: { imported: 0, rolled_back: 1, retracted: 0, unchanged: 0 },
      failures: [
        {
          path: "documents/handbook/gone.md",
          action: "delete",
          error: "Compiler model failed: 429 Too Many Requests",
        },
      ],
    },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: [], update: [], delete: [] },
  });

  assert.equal(summary.canPublish, false);
  assert.equal(summary.retractCount, 0);
  assert.equal(
    summary.blockers.includes("No source files were found in the selected folders."),
    false,
  );
  assert.ok(summary.blockers.some((blocker) => blocker.includes("429 Too Many Requests")));
});

test("summarizePreparedRun blocks an empty source selection from publishing", () => {
  const summary = summarizePreparedRun({
    runId: "run-empty",
    plan: { add: [], update: [], delete: [], unchanged: [] },
    ingest: { failures: [] },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["index.md"], update: [], delete: [] },
  });

  assert.equal(summary.canPublish, false);
  assert.deepEqual(summary.blockers, ["No source files were found in the selected folders."]);
});

test("summarizePreparedRun blocks denied and unclassified selected sources", () => {
  const summary = summarizePreparedRun({
    runId: "run-blocked",
    plan: {
      add: [],
      update: [],
      delete: [],
      unchanged: [],
      denied: [{ path: "documents/hr/personnel/a.md", reason: "deny pattern" }],
      blocked: [{ path: "documents/misc/a.bin", reason: "extension bin" }],
    },
    ingest: { failures: [] },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["index.md"], update: [], delete: [] },
  });

  assert.equal(summary.sourceCount, 1);
  assert.equal(summary.canPublish, false);
  assert.deepEqual(summary.blockers, [
    "documents/hr/personnel/a.md: This file is excluded from Wiki. Choose a different folder.",
  ]);
});

test("summarizePreparedRun leaves unsupported formats out of the error list", () => {
  const summary = summarizePreparedRun({
    runId: "run-unsupported",
    plan: {
      add: [{ path: "documents/handbook/a.md" }],
      update: [],
      delete: [],
      unchanged: [],
      blocked: [
        { path: "documents/handbook/old.rtf", reason: "extension rtf" },
        { path: "documents/handbook/book.epub", reason: "extension epub" },
      ],
    },
    ingest: { failures: [] },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["pages/a.md"], update: [], delete: [] },
  });

  assert.equal(summary.sourceCount, 1);
  assert.equal(summary.canPublish, true);
  assert.deepEqual(summary.blockers, []);
});

test("unsupported files alone are not reported as a missing selection", () => {
  const summary = summarizePreparedRun({
    runId: "run-only-unsupported",
    plan: {
      add: [],
      update: [],
      delete: [],
      unchanged: [],
      blocked: [{ path: "documents/handbook/old.rtf", reason: "extension rtf" }],
    },
    ingest: { failures: [] },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: [], update: [], delete: [] },
  });

  assert.equal(summary.canPublish, false);
  assert.deepEqual(summary.blockers, []);
});

test("summarizePreparedRun turns compiler-owned failures into one skip sentence", () => {
  const summary = summarizePreparedRun({
    runId: "run-skip",
    plan: {
      add: [{ path: "documents/handbook/a.md" }],
      update: [],
      delete: [],
      unchanged: [],
    },
    ingest: {
      failures: [
        { path: "documents/handbook/a.md", error: "compiler produced no wiki pages" },
        { path: "documents/handbook/b.md", error: "too_large" },
        { path: "documents/handbook/c.pdf", error: "extraction extraction_failed" },
      ],
    },
    lint: {
      ok: false,
      errors: [
        "pages/a.md: dead wiki link target",
        "pages/b.md: source sha256 mismatch",
      ],
      warnings: [],
    },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: [], update: [], delete: [] },
  });

  assert.deepEqual(summary.blockers, [
    "documents/handbook/a.md: The compiler did not write a Wiki page for this source.",
    "documents/handbook/b.md: This source is too long. Split it into shorter files, then compile again.",
    "documents/handbook/c.pdf: This source could not be read. Replace it with a text file, then try again.",
    "This source was skipped this run and will be compiled again next time.",
  ]);
});

test("summarizePreparedRun keeps the compiler model error", () => {
  const summary = summarizePreparedRun({
    runId: "run-model",
    plan: { add: [{ path: "documents/handbook/a.md" }], update: [], delete: [], unchanged: [] },
    ingest: {
      failures: [
        {
          path: "documents/handbook/a.md",
          error: "Compiler model failed: 429 Too Many Requests",
        },
      ],
    },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: [], update: [], delete: [] },
  });
  assert.deepEqual(summary.blockers, [
    "documents/handbook/a.md: Compiler model failed: 429 Too Many Requests",
  ]);
});

test("explainFailure strips local absolute paths from model errors", () => {
  const { explainFailure } = require("./desktop-runner");
  const text = explainFailure(
    'Compiler model failed: workspace identity resolution failed for working directory /Users/lingling/Library/Application Support/teamclu/wiki',
  );
  assert.match(text, /Compiler model failed/);
  assert.equal(text.includes("/Users/"), false);
  assert.match(text, /<local-path>/);
});

test("explainFailure blames the filename, not the folder, for a sensitive name", () => {
  const { explainFailure } = require("./desktop-runner");
  assert.equal(
    explainFailure("sensitive filename"),
    "This filename looks like a personnel or ID record, so it is excluded from Wiki.",
  );
});

test("explainFailure tells an oversized file apart from an over-long extraction", () => {
  const { explainFailure } = require("./desktop-runner");
  assert.equal(
    explainFailure("size 209715200"),
    "This file is larger than 100 MiB, so it is not compiled.",
  );
  assert.equal(
    explainFailure("too_large chars=186000 limit=50000"),
    "This source is too long after extraction (186000 characters, limit 50000). Split it into shorter files, then compile again.",
  );
  assert.equal(
    explainFailure("too_large_unsplittable chars=64000 limit=50000"),
    "This source is too long after extraction (64000 characters, limit 50000) and has no pages, rows, or headings to split at. Split it into shorter files, then compile again.",
  );
  assert.equal(
    explainFailure("too_many_parts parts=31 max=20"),
    "This source would need 31 parts, more than the 20-part limit. Split it into shorter files, then compile again.",
  );
  assert.equal(
    explainFailure("large_skipped"),
    "This source was skipped this run and will be compiled again next time.",
  );
  assert.equal(
    explainFailure("segment 3/12 kept=2: Compiler model failed: 429 Too Many Requests"),
    "Part 3 of 12 failed: Compiler model failed: 429 Too Many Requests The 2 parts before it were kept, and the whole source compiles again next time.",
  );
});

test("explainFailure names each vision outcome separately", () => {
  const { explainFailure } = require("./desktop-runner");
  assert.equal(explainFailure("extraction vision_declined"), "This run did not look at images.");
  assert.equal(
    explainFailure("extraction vision_declined", "documents/handbook/scan.pdf"),
    "This PDF has no selectable text, so it was skipped. It may be a scan, and this run did not read images.",
  );
  assert.equal(
    explainFailure("extraction pdf_encrypted", "documents/handbook/locked.pdf"),
    "This PDF is password-protected, so it was skipped.",
  );
  assert.equal(
    explainFailure("extraction pdf_unreadable"),
    "This PDF is damaged or could not be parsed, so it was skipped.",
  );
  assert.equal(explainFailure("vision_unsupported"), "This model cannot read images.");
  assert.equal(explainFailure("vision_refused"), "The model refused to read this file.");
  assert.equal(explainFailure("extraction vision_empty"), "No text was recognized in this file.");
  assert.equal(explainFailure("extraction vision_unreadable"), "This file could not be opened.");
  assert.equal(
    explainFailure("vision_too_many_pages"),
    "This file has too many visual pages. Split it, then compile again.",
  );
  assert.equal(
    explainFailure("vision transcribed but compiler produced no wiki pages"),
    "The file was read, but the compiler did not write a Wiki page.",
  );
});

test("prepare asks before compiling when a PDF needs visual recognition", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { buildSimplePdf } = require("./extract-pdf");
  const { prepare } = require("./desktop-runner");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-vision-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(
    path.join(documentsRoot, "handbook", "scan.pdf"),
    buildSimplePdf([{ text: "", imageOnly: true }]),
  );
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      sources: [
        {
          prefix: "documents/handbook/",
          class: "policy",
          priority: 1,
          allowExtensions: ["pdf"],
        },
      ],
      deny: { pathPatterns: [] },
      models: { visionPagePrice: 0.12, currency: "CNY" },
    }),
  );
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );
  const events = [];
  const summary = await prepare(
    {
      runId: "run-vision",
      expectedGeneration: 1,
      configVersion: 1,
      configPath: path.join(root, "config.json"),
      statePath: path.join(workRoot, "state", "state.json"),
      documentsRoot,
      knowledgeRoot,
      workRoot,
      nodeId: "node-a",
      known: [],
      aclPrefixes: [],
      runner: "fake",
    },
    { onProgress: (event) => events.push(event.stage) },
  );
  assert.equal(summary.needsVisionAcceptance, true);
  assert.equal(summary.visionPages, 1);
  assert.equal(summary.estimatedCost, 0.12);
  assert.equal(summary.canPublish, false);
  assert.deepEqual(events, ["plan", "estimate", "done"]);
});

test("prepare seeds the default _schema.md for a team that has none", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { prepare } = require("./desktop-runner");
  const { TEMPLATE_PATH } = require("./schema-seed");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-seed-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      sources: [
        { prefix: "documents/handbook/", class: "policy", priority: 1, allowExtensions: ["md"] },
      ],
      deny: { pathPatterns: [] },
    }),
  );
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );
  await prepare({
    runId: "run-seed",
    expectedGeneration: 1,
    configVersion: 1,
    configPath: path.join(root, "config.json"),
    statePath: path.join(workRoot, "state", "state.json"),
    documentsRoot,
    knowledgeRoot,
    workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes: [],
    runner: "fake",
  });
  assert.equal(
    fs.readFileSync(path.join(knowledgeRoot, "_schema.md"), "utf8"),
    fs.readFileSync(TEMPLATE_PATH, "utf8"),
  );
});

test("prepare decline skips images without calling vision", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { prepare } = require("./desktop-runner");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-vision-decline-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(path.join(documentsRoot, "handbook", "leave.md"), "# 请假\n\n提前申请。\n");
  fs.writeFileSync(
    path.join(documentsRoot, "handbook", "notice.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  );
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      sources: [
        {
          prefix: "documents/handbook/",
          class: "policy",
          priority: 1,
          allowExtensions: ["md", "png"],
        },
      ],
      deny: { pathPatterns: [] },
      models: { visionPagePrice: 0.12, currency: "CNY" },
    }),
  );
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );
  let visionCalls = 0;
  const summary = await prepare({
    runId: "run-decline",
    expectedGeneration: 1,
    configVersion: 1,
    configPath: path.join(root, "config.json"),
    statePath: path.join(workRoot, "state", "state.json"),
    documentsRoot,
    knowledgeRoot,
    workRoot,
    nodeId: "node-a",
    compilerModel: "team/glm-4.6",
    known: [],
    aclPrefixes: [],
    runner: "fake",
    visionChoice: "decline",
    visionExtract: async () => {
      visionCalls += 1;
      return "不应该被调用";
    },
  });
  assert.equal(visionCalls, 0);
  assert.equal(summary.added, 1);
  assert.ok(
    summary.blockers.some((line) => line.includes("This run did not look at images.")),
    JSON.stringify(summary.blockers),
  );
  assert.equal(summary.canPublish, true);
});

test("prepare accept sends an image to the current model and publishes the page", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { prepare } = require("./desktop-runner");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-vision-accept-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(
    path.join(documentsRoot, "handbook", "notice.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
  );
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      sources: [
        {
          prefix: "documents/handbook/",
          class: "policy",
          priority: 1,
          allowExtensions: ["png"],
        },
      ],
      deny: { pathPatterns: [] },
      models: { compiler: "", vision: "", visionPagePrice: 0.12, currency: "CNY" },
    }),
  );
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );
  let seenModel = "";
  const summary = await prepare({
    runId: "run-accept",
    expectedGeneration: 1,
    configVersion: 1,
    configPath: path.join(root, "config.json"),
    statePath: path.join(workRoot, "state", "state.json"),
    documentsRoot,
    knowledgeRoot,
    workRoot,
    nodeId: "node-a",
    compilerModel: "team/glm-4.6",
    known: [],
    aclPrefixes: [],
    runner: "fake",
    visionChoice: "accept",
    visionExtract: async (payload) => {
      seenModel = payload.visionModel;
      return "# 放假通知\n\n明天放假。";
    },
  });
  assert.equal(seenModel, "team/glm-4.6");
  assert.equal(summary.added, 1);
  assert.equal(summary.canPublish, true);
  assert.deepEqual(summary.blockers, []);
});

test("prepare emits plan → estimate → preflight → ingest → lint → done progress", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { prepare } = require("./desktop-runner");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-progress-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(path.join(documentsRoot, "handbook", "leave.md"), "# 请假\n\n提前申请。\n");
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      maintainerNodeId: "node-a",
      sources: [
        {
          prefix: "documents/handbook/",
          class: "policy",
          priority: 1,
          allowExtensions: ["md"],
        },
      ],
      deny: { pathPatterns: [] },
    }),
  );
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );

  const events = [];
  const checkpoints = [];
  const summary = await prepare(
    {
      runId: "run-progress",
      expectedGeneration: 7,
      configVersion: 3,
      configPath: path.join(root, "config.json"),
      statePath: path.join(workRoot, "state", "state.json"),
      documentsRoot,
      knowledgeRoot,
      workRoot,
      nodeId: "node-a",
      known: [],
      aclPrefixes: [],
      compilerModel: "default",
      runner: "fake",
    },
    {
      onProgress: (event) => events.push(event),
      onCheckpoint: async (checkpoint) => checkpoints.push(checkpoint),
    },
  );

  assert.deepEqual(
    events.map((event) => event.stage),
    ["plan", "estimate", "preflight", "ingest", "lint", "done"],
  );
  assert.equal(events[3].current, 1);
  assert.equal(events[3].total, 1);
  assert.equal(events[3].path, "documents/handbook/leave.md");
  assert.equal(events[3].action, "add");
  assert.deepEqual(
    checkpoints.map((checkpoint) => ({
      generation: checkpoint.manifest.generation,
      readyToPublish: checkpoint.manifest.readyToPublish,
    })),
    [
      { generation: 8, readyToPublish: false },
      { generation: 9, readyToPublish: true },
    ],
  );
  assert.equal(checkpoints[1].preparedRun.runId, summary.runId);
});

test("summarizePreparedRun blocks a failed restricted retract without naming the source", () => {
  const summary = summarizePreparedRun({
    runId: "run-restrict-failed",
    plan: {
      restrict: [{ path: "documents/finance/pay.md" }],
      add: [{ path: "documents/handbook/ok.md" }],
      update: [],
      delete: [],
      unchanged: [],
    },
    ingest: {
      counts: { imported: 1, rolled_back: 1, retracted: 0, restricted_retracted: 0, unchanged: 0 },
      failures: [
        {
          path: "documents/finance/pay.md",
          action: "restrict",
          error: "delete did not retract pages/pay.md: still cites documents/finance/pay.md",
        },
      ],
    },
    lint: { ok: true, errors: [], warnings: [] },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["pages/ok.md"], update: [], delete: [] },
    restrictedPrefixes: ["documents/finance/"],
    sourcePrefixes: ["documents/handbook/", "documents/finance/"],
  });

  assert.equal(summary.canPublish, false);
  assert.equal(summary.failed, 1);
  assert.equal(summary.restrictedFolderCount, 1);
  assert.deepEqual(summary.restrictedPrefixes, ["documents/finance/"]);
  assert.deepEqual(summary.blockers, [
    "Restricted content is still in the Wiki. Compile again before publishing.",
  ]);
  assert.equal(JSON.stringify(summary.blockers).includes("pay.md"), false);
});

test("a source the compiler failed on stays news, a refused one does not", () => {
  const { reviewedSources } = require("./desktop-runner");
  const item = (path, sourceSha256, previousSha256) => ({ path, sourceSha256, previousSha256 });
  const sources = reviewedSources({
    plan: {
      add: [item("ok.md", "1"), item("model-down.md", "1"), item("locked.pdf", "1")],
      update: [item("changed.md", "2", "1"), item("retry.md", "3", "3")],
      unchanged: [item("same.md", "1")],
      blocked: [item("refused.exe", null)],
      would_fetch: [{ path: "released.pdf" }, { path: "never-seen.pdf" }],
    },
    failures: [
      { path: "model-down.md", action: "add", error: "Compiler model failed: 503" },
      { path: "locked.pdf", action: "add", error: "pdf_encrypted" },
      { path: "changed.md", action: "update", error: "segment 2/3 kept=1: Compiler model failed: 503" },
      { path: "retry.md", action: "update", error: "compiler produced no wiki pages" },
      { path: "gone.md", action: "delete", error: "x" },
    ],
    imported: { "released.pdf": { sourceSha256: "9" } },
  });
  assert.deepEqual(sources, {
    "ok.md": "1",
    "locked.pdf": "1",
    "changed.md": "1",
    "same.md": "1",
    "refused.exe": null,
    "released.pdf": "9",
  });
});

test("prepare retracts a restricted source and reports only counts", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { prepare, publish } = require("./desktop-runner");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-restricted-"));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "handbook", "secret"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(path.join(documentsRoot, "handbook", "leave.md"), "# 请假\n\n提前申请。\n");
  fs.writeFileSync(
    path.join(documentsRoot, "handbook", "secret", "pay.md"),
    "# 请假\n\n请假期间工资按八折发放。\n",
  );
  fs.writeFileSync(
    path.join(root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      maintainerNodeId: "node-a",
      sources: [
        { prefix: "documents/handbook/", class: "policy", priority: 1, allowExtensions: ["md"] },
      ],
      deny: { pathPatterns: [] },
    }),
  );
  const statePath = path.join(workRoot, "state", "state.json");
  fs.writeFileSync(statePath, JSON.stringify({ schemaVersion: 1, sources: {} }));
  const input = (runId, aclPrefixes) => ({
    runId,
    configPath: path.join(root, "config.json"),
    statePath,
    documentsRoot,
    knowledgeRoot,
    workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes,
    compilerModel: "default",
    runner: "fake",
  });

  const first = await prepare(input("run-open", []));
  assert.equal(first.canPublish, true, JSON.stringify(first.blockers));
  assert.equal(first.restrictedFolderCount, 0);

  const second = await prepare(input("run-restricted", ["documents/handbook/secret/"]));
  assert.equal(second.restrictedRetractCount, 1);
  assert.equal(second.restrictedFolderCount, 1);
  assert.deepEqual(second.restrictedPrefixes, ["documents/handbook/secret/"]);
  assert.equal(second.sourceCount, 1);
  assert.deepEqual(second.blockers, []);
  assert.equal(JSON.stringify(second).includes("pay.md"), false);
  const page = fs.readFileSync(path.join(workRoot, "wiki", "pages", "请假.md"), "utf8");
  assert.equal(page.includes("工资按八折"), false);
  // What the app compares the library against: this run's sources, and never
  // the name of a restricted one.
  const reviewedPath = path.join(workRoot, "state", "reviewed-sources.json");
  assert.equal(fs.existsSync(reviewedPath), false, "nothing is settled before the publish");
  await publish({
    ...input("run-restricted", ["documents/handbook/secret/"]),
    expectedTargetCommit: second.targetCommit,
    expectedTargetTreeHash: second.targetTreeHash,
    expectedBaseTreeHash: second.baseTreeHash,
  });
  const reviewed = JSON.parse(fs.readFileSync(reviewedPath, "utf8"));
  assert.deepEqual(Object.keys(reviewed.sources), ["documents/handbook/leave.md"]);
  assert.match(reviewed.sources["documents/handbook/leave.md"], /^[0-9a-f]{64}$/);
});

function pdfFolder(rootName) {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), rootName));
  const documentsRoot = path.join(root, "documents");
  const knowledgeRoot = path.join(root, "knowledge");
  const workRoot = path.join(root, "work");
  fs.mkdirSync(path.join(documentsRoot, "手册"), { recursive: true });
  fs.mkdirSync(knowledgeRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, "state"), { recursive: true });
  fs.writeFileSync(path.join(knowledgeRoot, "_schema.md"), "# rules\n");
  fs.writeFileSync(
    path.join(workRoot, "state", "state.json"),
    JSON.stringify({ schemaVersion: 1, sources: {} }),
  );
  return { fs, path, root, documentsRoot, knowledgeRoot, workRoot };
}

function writePdfConfig(fx, limits) {
  fx.fs.writeFileSync(
    fx.path.join(fx.root, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      teamId: "11111111-1111-4111-8111-111111111111",
      sources: [
        {
          prefix: "documents/手册/",
          class: "policy",
          priority: 1,
          allowExtensions: ["md", "pdf"],
        },
      ],
      deny: { pathPatterns: [] },
      limits: limits || {},
      models: { visionPagePrice: 0.12, currency: "CNY" },
    }),
  );
}

test("prepare ingests a text PDF in a mixed folder and skips scans and locked PDFs", async () => {
  const { buildSimplePdf, buildUnicodePdf, buildEncryptedPdf } = require("./extract-pdf");
  const { prepare } = require("./desktop-runner");
  const fx = pdfFolder("kb-pdf-folder-");
  writePdfConfig(fx);
  const text = "员工手册：年假十五天。病假需要主管审批。";
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "请假.md"),
    "# 请假\n\n请假需提前申请。\n",
  );
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "员工手册.PDF"),
    buildUnicodePdf([{ text }]),
  );
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "扫描件.pdf"),
    buildSimplePdf([{ text: "", imageOnly: true }]),
  );
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "加密.pdf"),
    buildEncryptedPdf(),
  );
  const input = {
    runId: "run-pdf-folder",
    expectedGeneration: 0,
    configVersion: 1,
    configPath: fx.path.join(fx.root, "config.json"),
    statePath: fx.path.join(fx.workRoot, "state", "state.json"),
    documentsRoot: fx.documentsRoot,
    knowledgeRoot: fx.knowledgeRoot,
    workRoot: fx.workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes: [],
    runner: "fake",
    visionChoice: "decline",
  };
  const summary = await prepare(input);
  assert.equal(summary.needsVisionAcceptance, undefined);
  assert.equal(summary.canPublish, true, JSON.stringify(summary.blockers));
  const joined = fx.fs.readdirSync(fx.path.join(fx.workRoot, "wiki", "pages")).map((name) =>
    fx.fs.readFileSync(fx.path.join(fx.workRoot, "wiki", "pages", name), "utf8"),
  ).join("\n");
  assert.match(joined, /年假十五天/);
  assert.match(joined, /请假需提前申请/);
  assert.ok(
    summary.blockers.some((line) => line.includes("documents/手册/扫描件.pdf") && line.includes("no selectable text")),
    JSON.stringify(summary.blockers),
  );
  assert.ok(
    summary.blockers.some((line) => line.includes("documents/手册/加密.pdf") && line.includes("password-protected")),
    JSON.stringify(summary.blockers),
  );
});

test("prepare does not stop a Chinese text PDF on the vision prompt", async () => {
  const { buildUnicodePdf } = require("./extract-pdf");
  const { prepare } = require("./desktop-runner");
  const fx = pdfFolder("kb-pdf-text-");
  writePdfConfig(fx);
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "员工手册.PDF"),
    buildUnicodePdf([{ text: "员工手册：年假十五天。病假需要主管审批。" }]),
  );
  const summary = await prepare({
    runId: "run-pdf-text",
    expectedGeneration: 0,
    configVersion: 1,
    configPath: fx.path.join(fx.root, "config.json"),
    statePath: fx.path.join(fx.workRoot, "state", "state.json"),
    documentsRoot: fx.documentsRoot,
    knowledgeRoot: fx.knowledgeRoot,
    workRoot: fx.workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes: [],
    runner: "fake",
  });
  assert.notEqual(summary.needsVisionAcceptance, true);
  assert.equal(summary.canPublish, true, JSON.stringify(summary.blockers));
  assert.equal(summary.visionPages, 0);
});

test("prepare compiles an indirect-length PDF and a contents page, and skips control-character mojibake", async () => {
  const { buildSimplePdf, buildUnicodePdf } = require("./extract-pdf");
  const { prepare } = require("./desktop-runner");
  const fx = pdfFolder("kb-pdf-libreoffice-");
  writePdfConfig(fx);
  const text = "员工手册：年假十五天。病假需要主管审批。";
  const toc = `${"一、课程性质 "}${"…".repeat(24)} 1\n`.repeat(4);
  const controls = Array.from({ length: 40 }, (_, i) => String.fromCharCode(1 + (i % 8))).join("");
  const garbage = `${controls}${"\n".repeat(40)}${"NOT_READABLE_MARKER".repeat(8)}`;
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "合同.pdf"),
    buildUnicodePdf([{ text }], { indirectLength: true, indirectFont: true }),
  );
  fx.fs.writeFileSync(fx.path.join(fx.documentsRoot, "手册", "目录.pdf"), buildSimplePdf([{ text: toc }]));
  fx.fs.writeFileSync(fx.path.join(fx.documentsRoot, "手册", "乱码.pdf"), buildSimplePdf([{ text: garbage }]));
  const summary = await prepare({
    runId: "run-pdf-libreoffice",
    expectedGeneration: 0,
    configVersion: 1,
    configPath: fx.path.join(fx.root, "config.json"),
    statePath: fx.path.join(fx.workRoot, "state", "state.json"),
    documentsRoot: fx.documentsRoot,
    knowledgeRoot: fx.knowledgeRoot,
    workRoot: fx.workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes: [],
    runner: "fake",
    visionChoice: "decline",
  });
  assert.equal(summary.canPublish, true, JSON.stringify(summary.blockers));
  const joined = fx.fs.readdirSync(fx.path.join(fx.workRoot, "wiki", "pages")).map((name) =>
    fx.fs.readFileSync(fx.path.join(fx.workRoot, "wiki", "pages", name), "utf8"),
  ).join("\n");
  assert.match(joined, /年假十五天/);
  assert.match(joined, /课程性质/);
  assert.equal(joined.includes("NOT_READABLE_MARKER"), false);
  assert.ok(
    summary.blockers.some((line) => line.includes("documents/手册/乱码.pdf") && line.includes("no selectable text")),
    JSON.stringify(summary.blockers),
  );
});

test("prepare asks to split an over-long PDF instead of failing the folder", async () => {
  const { buildUnicodePdf } = require("./extract-pdf");
  const { prepare } = require("./desktop-runner");
  const fx = pdfFolder("kb-pdf-long-");
  writePdfConfig(fx, { maxExtractedChars: 400 });
  const source = "documents/手册/长文.pdf";
  fx.fs.writeFileSync(
    fx.path.join(fx.documentsRoot, "手册", "长文.pdf"),
    buildUnicodePdf([{ text: "年假需要主管审批。".repeat(80) }]),
  );
  const baseInput = {
    expectedGeneration: 0,
    configVersion: 1,
    configPath: fx.path.join(fx.root, "config.json"),
    statePath: fx.path.join(fx.workRoot, "state", "state.json"),
    documentsRoot: fx.documentsRoot,
    knowledgeRoot: fx.knowledgeRoot,
    workRoot: fx.workRoot,
    nodeId: "node-a",
    known: [],
    aclPrefixes: [],
    runner: "fake",
  };
  const asked = await prepare({ ...baseInput, runId: "run-pdf-long" });
  assert.equal(asked.needsLargeSourceDecision, true);
  assert.equal(asked.canPublish, false);
  assert.equal(asked.largeSources[0].path, source);
  assert.ok(asked.largeSources[0].options.includes("segment"));
  const compiled = await prepare({
    ...baseInput,
    runId: "run-pdf-long-2",
    largeSourceChoices: { [source]: "segment" },
  });
  assert.equal(compiled.needsLargeSourceDecision, undefined);
  assert.equal(compiled.canPublish, true, JSON.stringify(compiled.blockers));
});

test("summarizePreparedRun passes lint warnings on without blocking", () => {
  const summary = summarizePreparedRun({
    runId: "r",
    plan: { add: [{ path: "documents/a.md" }], update: [], delete: [], unchanged: [] },
    ingest: { failures: [] },
    lint: {
      ok: true,
      errors: [],
      warnings: [
        "pages/请假.md: stale page",
        "index exceeds maxIndexChars",
        'duplicate summary "同一句": pages/a.md, pages/b.md',
        'shared heading "范围": pages/a.md, pages/b.md',
      ],
    },
    estimate: { visionPages: 0, estimatedCost: 0, currency: "CNY" },
    publishPlan: { create: ["pages/a.md"], update: [], delete: [] },
  });
  assert.equal(summary.canPublish, true);
  assert.deepEqual(summary.warnings, [
    { kind: "stale", detail: "请假" },
    { kind: "index_too_large", detail: "" },
    { kind: "duplicate_summary", detail: "同一句 — a, b" },
    { kind: "shared_heading", detail: "范围 — a, b" },
  ]);
});
