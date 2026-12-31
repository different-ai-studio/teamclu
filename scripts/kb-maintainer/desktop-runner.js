#!/usr/bin/env node
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { dryRun } = require("./dry-run");
const { estimateVision } = require("./estimate");
const { ingestBatch, loadState, markForRecompile, saveState } = require("./ingest");
const { restrictedSourceFolders } = require("./acl-preflight");
const { lintBatch } = require("./lint");
const { loadConfig } = require("./config");
const { buildPublishPlan, publishWiki } = require("./publish");
const { commitAll, ensureWikiRepo, headCommit } = require("./git-store");
const { gcOrphanPages } = require("./orphan-gc");
const { repairWiki } = require("./repair");
const { createCheckpoint, restoreCheckpoint } = require("./checkpoint");
const { createDaemonSession } = require("./daemon-session");
const { createVisionExtract, findPdftoppm, transcribeWithSession } = require("./vision");
const { seedSchema } = require("./schema-seed");
const { preflightLargeSources } = require("./large-source");
const { plainPathForNode } = require("./win-path");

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

function desktopVisionExtract(input) {
  if (typeof input.visionExtract === "function") return input.visionExtract;
  return createVisionExtract({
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

const SKIPPED =
  "This source was skipped this run and will be compiled again next time.";
const NO_PAGES = "The compiler did not write a Wiki page for this source.";

function redactLocalPaths(text) {
  return String(text)
    .replace(/\/Users\/\S+/g, "<local-path>")
    .replace(/\/home\/\S+/g, "<local-path>")
    .replace(/[A-Za-z]:\\Users\\\S+/g, "<local-path>");
}

function explainFailure(error, sourcePath = "") {
  const text = String(error || "");
  const part = /^segment (\d+)\/(\d+) kept=(\d+): ([\s\S]*)$/.exec(text);
  if (part) {
    return `Part ${part[1]} of ${part[2]} failed: ${explainFailure(part[4], sourcePath)} The ${part[3]} parts before it were kept, and the whole source compiles again next time.`;
  }
  if (text === "large_skipped") return SKIPPED;
  const tooLong = /^too_large chars=(\d+) limit=(\d+)$/.exec(text);
  if (tooLong) {
    return `This source is too long after extraction (${tooLong[1]} characters, limit ${tooLong[2]}). Split it into shorter files, then compile again.`;
  }
  const unsplittable = /^too_large_unsplittable chars=(\d+) limit=(\d+)$/.exec(text);
  if (unsplittable) {
    return `This source is too long after extraction (${unsplittable[1]} characters, limit ${unsplittable[2]}) and has no pages, rows, or headings to split at. Split it into shorter files, then compile again.`;
  }
  const tooManyParts = /^too_many_parts parts=(\d+) max=(\d+)$/.exec(text);
  if (tooManyParts) {
    return `This source would need ${tooManyParts[1]} parts, more than the ${tooManyParts[2]}-part limit. Split it into shorter files, then compile again.`;
  }
  if (/^size \d+/.test(text)) {
    return "This file is larger than 100 MiB, so it is not compiled.";
  }
  const modelFailed = /Compiler model failed:\s*([\s\S]*)/.exec(text);
  if (modelFailed) {
    return redactLocalPaths(`Compiler model failed: ${modelFailed[1].trim()}`);
  }
  if (/vision transcribed but compiler produced no wiki pages/.test(text)) {
    return "The file was read, but the compiler did not write a Wiki page.";
  }
  if (/compiler produced no wiki pages/.test(text)) {
    return NO_PAGES;
  }
  if (text === "too_large" || /\btoo_large\b/.test(text)) {
    return "This source is too long. Split it into shorter files, then compile again.";
  }
  if (/pdf_encrypted/.test(text)) {
    return "This PDF is password-protected, so it was skipped.";
  }
  if (/pdf_unreadable/.test(text)) {
    return "This PDF is damaged or could not be parsed, so it was skipped.";
  }
  if (/doc_encrypted/.test(text)) {
    return "This Word document is password-protected, so it was skipped.";
  }
  if (/doc_unreadable/.test(text)) {
    return "This Word document is damaged or could not be parsed, so it was skipped.";
  }
  if (/doc_legacy/.test(text)) {
    return "This Word document is older than Word 97, so it was skipped.";
  }
  if (/vision_declined/.test(text)) {
    if (String(sourcePath).toLowerCase().endsWith(".pdf")) {
      return "This PDF has no selectable text, so it was skipped. It may be a scan, and this run did not read images.";
    }
    return "This run did not look at images.";
  }
  if (/vision_unsupported/.test(text)) return "This model cannot read images.";
  if (/vision_refused/.test(text)) return "The model refused to read this file.";
  if (/vision_empty/.test(text)) return "No text was recognized in this file.";
  if (/vision_unreadable/.test(text)) return "This file could not be opened.";
  if (/vision_too_many_pages/.test(text)) {
    return "This file has too many visual pages. Split it, then compile again.";
  }
  if (
    /^extension /.test(text) ||
    /^extraction /.test(text) ||
    /unsupported source extension/.test(text) ||
    /unsupported text extension/.test(text) ||
    /unsupported office/.test(text)
  ) {
    return "This source could not be read. Replace it with a text file, then try again.";
  }
  if (text === "sensitive filename") {
    return "This filename looks like a personnel or ID record, so it is excluded from Wiki.";
  }
  if (/^deny pattern\b/.test(text)) {
    return "This file is excluded from Wiki. Choose a different folder.";
  }
  if (/^unknown class /.test(text)) {
    return "This folder is not set up for Wiki compile. Choose another folder.";
  }
  if (
    /dead wiki link|did not retract|dropped another source|PII|internal leak|copy ratio|illegal type|unreadable frontmatter|managed_by|schema_version|sha256 mismatch|locator not in raw|exceeds \d+ chars|source-summary too large|index summary mismatch|index missing|index repeats|index points|changed \d+ pages|diff escapes|link not allowed|missing frontmatter|unterminated frontmatter|sources required|quality check failed|source not in current set|wiki\/index\.md is missing|path escapes|raw cache missing/.test(
      text,
    )
  ) {
    return SKIPPED;
  }
  return text;
}

function pageChanges(items) {
  return (items || []).filter((item) => String(item).startsWith("pages/")).length;
}

function isUnsupportedExtension(reason) {
  return /^extension(?:\s|$)/.test(String(reason || ""));
}

/** Denied and other real blocks. An unsupported extension is told up front and is not an error. */
function reportableBlocks(plan) {
  return [
    ...(plan.denied || []),
    ...(plan.blocked || []).filter((item) => !isUnsupportedExtension(item.reason)),
  ];
}

/** Lint warnings do not stop a publish; the maintainer still gets to read them. */
function qualityWarnings(warnings) {
  return (warnings || []).map((warning) => {
    const text = String(warning);
    const stale = /^pages\/(.+)\.md: stale page$/.exec(text);
    if (stale) return { kind: "stale", detail: stale[1] };
    if (text === "index exceeds maxIndexChars") return { kind: "index_too_large", detail: "" };
    const repeated = /^(duplicate summary|shared heading) "([\s\S]*)": ([\s\S]*)$/.exec(text);
    if (repeated) {
      const kind = repeated[1] === "shared heading" ? "shared_heading" : "duplicate_summary";
      const pages = repeated[3].replace(/pages\/([^,]+)\.md/g, "$1");
      return { kind, detail: `${repeated[2]} — ${pages}` };
    }
    return { kind: "other", detail: text };
  });
}

/** Failures that lie in the file or in the maintainer's choice: compiling it again changes nothing. */
const SETTLED_FAILURE =
  /^(?:large_skipped$|too_large|too_many_parts|size \d|extension |extraction |sensitive filename$|deny pattern\b|unknown class |unsupported )|pdf_encrypted|pdf_unreadable|doc_encrypted|doc_unreadable|doc_legacy|vision_/;

/**
 * Every source this run dealt with, with the hash it had. The app compares the
 * library against it to say what changed since. Refused sources are in it too:
 * the run already reported them, so they are not news. A source the compiler
 * failed on is not, because the next run tries it again.
 *
 * `imported` is `state.sources`: a source compiled before and no longer on this
 * machine is known by the hash it was compiled with.
 */
function reviewedSources({ plan, failures, imported }) {
  const sources = {};
  for (const queue of [plan.add, plan.update, plan.unchanged, plan.denied, plan.blocked]) {
    for (const item of queue || []) sources[item.path] = item.sourceSha256 || null;
  }
  for (const item of plan.would_fetch || []) {
    const prior = imported?.[item.path];
    if (prior) sources[item.path] = prior.sourceSha256 || null;
  }
  const updates = new Map((plan.update || []).map((item) => [item.path, item]));
  for (const failure of failures || []) {
    if (failure.action !== "add" && failure.action !== "update") continue;
    if (SETTLED_FAILURE.test(String(failure.error || ""))) continue;
    const item = updates.get(failure.path);
    if (item?.previousSha256 && item.previousSha256 !== item.sourceSha256) {
      sources[failure.path] = item.previousSha256;
    } else {
      delete sources[failure.path];
    }
  }
  return sources;
}

function reviewedPaths(workRoot) {
  const directory = path.join(workRoot, "state");
  return {
    current: path.join(directory, "reviewed-sources.json"),
    pending: path.join(directory, "reviewed-sources.pending.json"),
  };
}

/** The record counts once the Wiki it describes is published. With no page to publish that is now. */
function saveReviewedSources(workRoot, sources, summary) {
  const { current, pending } = reviewedPaths(workRoot);
  const toPublish = summary.added + summary.updated + summary.deleted > 0;
  const record = toPublish
    ? { schemaVersion: 1, targetCommit: summary.targetCommit, sources }
    : { schemaVersion: 1, sources };
  fs.writeFileSync(toPublish ? pending : current, `${JSON.stringify(record, null, 2)}\n`);
  if (!toPublish) fs.rmSync(pending, { force: true });
}

function settleReviewedSources(workRoot, publishedCommit) {
  const { current, pending } = reviewedPaths(workRoot);
  if (!fs.existsSync(pending)) return;
  const { targetCommit, sources } = JSON.parse(fs.readFileSync(pending, "utf8"));
  // Left by another run, when this publish recovers one from a checkpoint.
  if (publishedCommit && targetCommit !== publishedCommit) return;
  fs.writeFileSync(current, `${JSON.stringify({ schemaVersion: 1, sources }, null, 2)}\n`);
  fs.rmSync(pending, { force: true });
}

function summarizePreparedRun({
  runId,
  plan,
  ingest,
  lint,
  estimate,
  publishPlan,
  restrictedPrefixes = [],
  sourcePrefixes = [],
}) {
  // A restricted source is never named: the person running the maintainer may
  // not be allowed to see that folder.
  const failedRestricts = (ingest.failures || []).filter((failure) => failure.action === "restrict");
  const sourceFailures = (ingest.failures || []).filter((failure) => failure.action !== "restrict");
  const failures = sourceFailures.map(
    (failure) => `${failure.path}: ${explainFailure(failure.error, failure.path)}`,
  );
  const chosenSkips = sourceFailures.filter((failure) => failure.error === "large_skipped").length;
  const lintBlockers = [];
  let skippedLint = false;
  for (const error of lint.errors || []) {
    const explained = explainFailure(error);
    if (explained === SKIPPED) {
      skippedLint = true;
      continue;
    }
    lintBlockers.push(explained);
  }
  if (skippedLint) lintBlockers.unshift(SKIPPED);
  const policyBlocks = reportableBlocks(plan).map(
    (item) => `${item.path}: ${explainFailure(item.reason)}`,
  );
  const hasUnsupported = (plan.blocked || []).some((item) => isUnsupportedExtension(item.reason));
  // Present sources only — deleted-from-disk retracts are counted separately so
  // the UI does not look like "3 files" when the vault only has 1 left.
  const sourceCount =
    plan.add.length + plan.update.length + plan.unchanged.length + policyBlocks.length;
  const retractCount = Number(ingest.counts?.retracted) || 0;
  const restrictedRetractCount = Number(ingest.counts?.restricted_retracted) || 0;
  const failedRetracts = (ingest.failures || []).filter((failure) => failure.action === "delete");
  const added = pageChanges(publishPlan.create);
  const updated = pageChanges(publishPlan.update);
  const deleted = pageChanges(publishPlan.delete);
  const emptySelection =
    sourceCount === 0 &&
    plan.delete.length === 0 &&
    (plan.restrict || []).length === 0 &&
    !hasUnsupported;
  const lintErrors = lint.errors || [];
  // A failed add or update rolls back on its own, and the pages that passed can
  // still be published. A failed retract leaves the old page in place, so the
  // run cannot be published until that retract succeeds.
  const blockers = [
    ...(emptySelection ? ["No source files were found in the selected folders."] : []),
    ...(failedRetracts.length > 0
      ? ["A deleted source is still cited. Compile again before publishing."]
      : []),
    ...(failedRestricts.length > 0
      ? ["Restricted content is still in the Wiki. Compile again before publishing."]
      : []),
    ...policyBlocks,
    ...failures,
    ...lintBlockers,
  ];
  return {
    runId,
    baseTreeHash: publishPlan.baseTreeHash ?? null,
    targetCommit: publishPlan.toCommit,
    targetTreeHash: publishPlan.targetTreeHash,
    sourceCount,
    retractCount,
    restrictedPrefixes,
    restrictedFolderCount: restrictedSourceFolders(sourcePrefixes, restrictedPrefixes).length,
    restrictedRetractCount,
    added,
    updated,
    deleted,
    failed: failures.length - chosenSkips + failedRestricts.length,
    visionPages: estimate.visionPages,
    estimatedCost: estimate.estimatedCost,
    currency: estimate.currency,
    canPublish:
      !emptySelection &&
      lintErrors.length === 0 &&
      failedRetracts.length === 0 &&
      failedRestricts.length === 0 &&
      added + updated + deleted > 0,
    blockers,
    warnings: qualityWarnings(lint.warnings),
  };
}

async function prepare(input, hooks = {}) {
  const onProgress =
    typeof hooks.onProgress === "function" ? hooks.onProgress : () => {};
  const onCheckpoint =
    typeof hooks.onCheckpoint === "function" ? hooks.onCheckpoint : null;
  let generation = Number.isSafeInteger(input.expectedGeneration)
    ? input.expectedGeneration
    : 0;
  const configVersion = Number.isSafeInteger(input.configVersion)
    ? input.configVersion
    : 1;
  const checkpoint = async (preparedRun, readyToPublish) => {
    if (!onCheckpoint) return;
    fs.writeFileSync(
      path.join(input.workRoot, "state", "prepared-run.json"),
      `${JSON.stringify(preparedRun, null, 2)}\n`,
    );
    const expectedGeneration = generation;
    generation += 1;
    const out = createCheckpoint({
      workRoot: input.workRoot,
      configPath: input.configPath,
      teamId: loadConfig(input.configPath).teamId,
      generation,
      parentGeneration: expectedGeneration,
      configVersion,
      nodeId: input.nodeId,
      compilerModel: input.compilerModel || "default",
      preparedRun,
      readyToPublish,
    });
    const directory = path.join(input.workRoot, "state", "checkpoints");
    fs.mkdirSync(directory, { recursive: true });
    const checkpointPath = path.join(directory, `${generation}-${out.sha256}.zip`);
    if (!fs.existsSync(checkpointPath)) fs.writeFileSync(checkpointPath, out.bytes);
    await onCheckpoint({
      expectedGeneration,
      configVersion,
      checkpointPath,
      sha256: out.sha256,
      size: out.size,
      manifest: out.manifest,
      preparedRun,
    });
  };
  const common = {
    configPath: input.configPath,
    statePath: input.statePath,
    documentsRoot: input.documentsRoot,
    knowledgeRoot: input.knowledgeRoot,
    workRoot: input.workRoot,
    nodeId: input.nodeId,
    known: input.known || [],
    aclPrefixes: input.aclPrefixes,
    runner: input.runner || "pi",
    compilerModel: input.compilerModel || "default",
    cancelPath: path.join(input.workRoot, "state", "cancel-requested"),
    acceptVisionEstimate: input.visionChoice === "accept",
    visionModel: input.visionChoice === "accept" ? input.compilerModel || "" : "",
    visionExtract: input.visionChoice === "accept" ? desktopVisionExtract(input) : undefined,
    createSession: input.createSession,
    onProgress,
    onCheckpoint: async (source) =>
      checkpoint(
        {
          runId: input.runId,
          status: "compiling",
          lastSource: source,
        },
        false,
      ),
  };
  onProgress({ stage: "plan" });
  seedSchema(input.knowledgeRoot);
  const dry = dryRun(common);
  const sourcePrefixes = loadConfig(input.configPath).sources.map((source) => source.prefix);
  onProgress({ stage: "estimate" });
  const estimate = await estimateVision(common);
  const visionChoice = input.visionChoice || "ask";
  const awaitingDecision = (fields) => {
    onProgress({ stage: "done" });
    return {
      runId: input.runId,
      nodeId: input.nodeId,
      baseTreeHash: null,
      targetCommit: "",
      targetTreeHash: "",
      sourceCount:
        dry.plan.add.length +
        dry.plan.update.length +
        dry.plan.unchanged.length +
        reportableBlocks(dry.plan).length,
      retractCount: dry.plan.delete.length,
      restrictedPrefixes: dry.restrictedPrefixes,
      restrictedFolderCount: restrictedSourceFolders(sourcePrefixes, dry.restrictedPrefixes).length,
      restrictedRetractCount: 0,
      added: 0,
      updated: 0,
      deleted: 0,
      failed: 0,
      visionPages: estimate.visionPages,
      estimatedCost: estimate.estimatedCost,
      currency: estimate.currency,
      canPublish: false,
      blockers: [],
      ...fields,
    };
  };
  if (
    estimate.requiresAccept &&
    visionChoice !== "accept" &&
    visionChoice !== "decline"
  ) {
    return awaitingDecision({
      blockers: [
        ...(estimate.unreadable || []).map(
          (item) => `${item.path}: ${explainFailure("vision_unreadable")}`,
        ),
        ...(estimate.overLimit || []).map(
          (item) => `${item.path}: ${explainFailure("vision_too_many_pages")}`,
        ),
      ],
      needsVisionAcceptance: true,
    });
  }
  onProgress({ stage: "preflight" });
  const largeSources = await preflightLargeSources({
    documentsRoot: input.documentsRoot,
    plan: dry.plan,
    limit: loadConfig(input.configPath).limits.maxExtractedChars,
  });
  const choices =
    input.largeSourceChoices && typeof input.largeSourceChoices === "object"
      ? input.largeSourceChoices
      : {};
  if (largeSources.some((source) => !source.options.includes(choices[source.path]))) {
    return awaitingDecision({ largeSources, needsLargeSourceDecision: true });
  }
  common.largeSourceChoices = Object.fromEntries(
    largeSources.map((source) => [source.path, choices[source.path]]),
  );
  const ingest = await ingestBatch(common);
  onProgress({ stage: "lint" });
  const config = loadConfig(input.configPath);
  const wikiRoot = path.join(input.workRoot, "wiki");
  const state = loadState(input.statePath);
  // Previous failed retracts can leave wiki pages that still cite deleted
  // sources while state no longer tracks them. Drop those orphans before lint.
  const orphans = gcOrphanPages({ wikiRoot, state, restrictedPrefixes: dry.restrictedPrefixes });
  if (orphans.recompile.length > 0) {
    markForRecompile(state, orphans.recompile);
    saveState(input.statePath, state);
  }
  const repaired = repairWiki(wikiRoot, {
    state,
    maxBytes: config.limits?.maxIndexChars || 8000,
  });
  if (
    orphans.removed.length > 0 ||
    orphans.rewritten.length > 0 ||
    repaired.changed
  ) {
    commitAll(wikiRoot, "wiki: repair compiled pages");
  }
  const lint = lintBatch({ wikiRoot, state, config });
  const toCommit = headCommit(wikiRoot);
  const publishPlan = buildPublishPlan({
    wikiRoot,
    fromCommit: state.publishedCommit || null,
    toCommit,
  });
  const summary = summarizePreparedRun({
    runId: input.runId,
    plan: dry.plan,
    ingest,
    lint,
    estimate,
    publishPlan,
    restrictedPrefixes: dry.restrictedPrefixes,
    sourcePrefixes,
  });
  summary.nodeId = input.nodeId;
  saveReviewedSources(
    input.workRoot,
    reviewedSources({ plan: dry.plan, failures: ingest.failures, imported: state.sources }),
    summary,
  );
  await checkpoint(summary, summary.canPublish);
  onProgress({ stage: "done" });
  return summary;
}

async function publish(input) {
  const config = loadConfig(input.configPath);
  const wikiRoot = path.join(input.workRoot, "wiki");
  ensureWikiRepo(wikiRoot);
  const state = loadState(input.statePath);
  const repaired = repairWiki(wikiRoot, {
    state,
    maxBytes: config.limits?.maxIndexChars || 8000,
  });
  if (repaired.changed) {
    commitAll(wikiRoot, "wiki: repair compiled pages");
  }
  const lint = lintBatch({ wikiRoot, state, config });
  if (!lint.ok) {
    throw new Error(`quality check failed: ${lint.errors.join("; ")}`);
  }
  const published = await publishWiki({
    wikiRoot,
    knowledgeRoot: input.knowledgeRoot,
    documentsRoot: input.documentsRoot,
    known: input.known || [],
    statePath: input.statePath,
    workRoot: input.workRoot,
    forceReplay: input.cloudPublishingRecovery === true,
    expectedTargetCommit: input.expectedTargetCommit,
    expectedTargetTreeHash: input.expectedTargetTreeHash,
    expectedBaseTreeHash: input.expectedBaseTreeHash,
  });
  settleReviewedSources(input.workRoot, input.expectedTargetCommit);
  return published;
}

const { writeProgress } = require("./progress");
const { adoptExistingWiki, inspectExistingWiki } = require("./adopt");

function writeCheckpointPackage(input, out) {
  const directory = path.join(input.workRoot, "state", "checkpoints");
  fs.mkdirSync(directory, { recursive: true });
  const checkpointPath = path.join(
    directory,
    `${out.manifest.generation}-${out.sha256}.zip`,
  );
  fs.writeFileSync(checkpointPath, out.bytes);
  fs.writeFileSync(
    path.join(input.workRoot, "state", "checkpoint-manifest.json"),
    `${JSON.stringify(out.manifest, null, 2)}\n`,
  );
  return {
    expectedGeneration: out.manifest.parentGeneration,
    configVersion: out.manifest.configVersion,
    checkpointPath,
    sha256: out.sha256,
    size: out.size,
    manifest: out.manifest,
  };
}

function createBaseline(input) {
  const generation = input.expectedGeneration + 1;
  return writeCheckpointPackage(
    input,
    createCheckpoint({
      workRoot: input.workRoot,
      configPath: input.configPath,
      teamId: loadConfig(input.configPath).teamId,
      generation,
      parentGeneration: input.expectedGeneration,
      configVersion: input.configVersion,
      nodeId: input.nodeId,
      compilerModel: input.compilerModel || "default",
      preparedRun: { status: "published" },
      readyToPublish: false,
      baseline: true,
    }),
  );
}

function checkpointAckPath(input, generation) {
  return path.join(input.workRoot, "state", `checkpoint-ack-${generation}.json`);
}

async function publishCheckpointAndWait(input, checkpoint) {
  const ackPath = checkpointAckPath(input, checkpoint.manifest.generation);
  if (fs.existsSync(ackPath)) fs.rmSync(ackPath);
  writeProgress({ stage: "checkpoint", ...checkpoint });
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    if (fs.existsSync(ackPath)) {
      const ack = JSON.parse(fs.readFileSync(ackPath, "utf8"));
      fs.rmSync(ackPath, { force: true });
      if (ack.accepted === true) return;
      throw new Error("checkpoint generation conflict");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("checkpoint upload acknowledgement timed out");
}

function restore(input) {
  const bytes = fs.readFileSync(input.checkpointPath);
  const manifest = restoreCheckpoint({
    workRoot: input.workRoot,
    bytes,
    expectedTeamId: input.teamId,
    publishedCommit: input.publishedCommit,
  });
  fs.writeFileSync(
    path.join(input.workRoot, "state", "checkpoint-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

function normalizeRuntimePaths(input) {
  if (!input || typeof input !== "object") return input;
  for (const key of [
    "documentsRoot",
    "knowledgeRoot",
    "workRoot",
    "configPath",
    "statePath",
    "checkpointPath",
  ]) {
    if (typeof input[key] === "string") input[key] = plainPathForNode(input[key]);
  }
  return input;
}

async function main() {
  const command = process.argv[2];
  const inputPath = process.argv[3];
  if (!command || !inputPath) {
    throw new Error(
      "usage: desktop-runner.js <prepare|publish|restore|baseline|adopt|inspect-vault> <input.json>",
    );
  }
  const input = normalizeRuntimePaths(JSON.parse(fs.readFileSync(inputPath, "utf8")));
  const result =
    command === "prepare"
      ? await prepare(input, {
          onProgress: writeProgress,
          onCheckpoint: (checkpoint) => publishCheckpointAndWait(input, checkpoint),
        })
      : command === "publish"
        ? await publish(input)
        : command === "restore"
          ? restore(input)
          : command === "baseline"
            ? createBaseline(input)
            : command === "adopt"
              ? adoptExistingWiki(input)
              : command === "inspect-vault"
                ? inspectExistingWiki(input.knowledgeRoot)
        : (() => {
            throw new Error(`unknown command: ${command}`);
          })();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  prepare,
  publish,
  restore,
  publishCheckpointAndWait,
  summarizePreparedRun,
  explainFailure,
  reviewedSources,
};
