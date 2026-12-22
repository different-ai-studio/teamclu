"use strict";

const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { dryRun } = require("./dry-run");
const { extractorCacheKey, rawRelativePath } = require("./extract-text");
const { extractSource } = require("./extract");
const { compile } = require("./agent-runner");
const { validateSourceDiff, rebuildIndex, normalizeWikiLinks, dropDeadWikiLinks, listPageFiles } = require("./validator");
const { normalizeCompiledPage, parseFrontmatter, serializeFrontmatter } = require("./frontmatter");
const {
  ensureWikiRepo,
  headCommit,
  changedRelPaths,
  commitAll,
  resetHard,
  ingestMessage,
} = require("./git-store");
const { limitCompileDiff } = require("./repair");
const { planLargeSource } = require("./large-source");
const { documentsFilePath } = require("./win-path");

function loadState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) {
    return { schemaVersion: 1, sources: {} };
  }
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, statePath);
}

function sourceAbs(documentsRoot, documentsPath) {
  return documentsFilePath(documentsRoot, documentsPath);
}

function readOptional(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function sha256String(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

const MAX_PRIOR_PAGE_CHARS = 60000;

function currentPages(wikiRoot, rels) {
  const pages = [];
  let total = 0;
  for (const rel of [...rels].filter((item) => item.startsWith("pages/")).sort()) {
    const abs = path.join(wikiRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");
    if (total + text.length > MAX_PRIOR_PAGE_CHARS) break;
    total += text.length;
    pages.push({ rel, text });
  }
  return pages;
}

async function compileUnit({ action, item, opts, config, wikiRoot, rawRoot, rawRel, rawMarkdown, unit, priorPages, touched }) {
  const beforeCommit = headCommit(wikiRoot);
  const pageType = item.class === "training" ? "training" : item.class;
  const compiled = await compile({
    runner: opts.runner || "fake",
    workRoot: opts.workRoot,
    rawRoot,
    action,
    sourcePath: item.path,
    sourceSha256: item.sourceSha256,
    rawMarkdown: unit.rawMarkdown,
    locators: unit.locators,
    pageType,
    affectedPages: priorPages,
    part: unit.part,
    parts: unit.parts,
    priorPageContents: unit.part > 1 ? currentPages(wikiRoot, touched) : undefined,
    schemaMarkdown: readOptional(path.join(opts.knowledgeRoot, "_schema.md")),
    indexMarkdown: readOptional(path.join(wikiRoot, "index.md")),
    compilerModel: opts.compilerModel,
    createSession: opts.createSession,
  });
  normalizeCompiledPages(wikiRoot, beforeCommit, {
    pageType,
    sourcePath: item.path,
    sourceSha256: item.sourceSha256,
    locators: unit.locators,
    rawMarkdown,
    maxBytes: config.limits?.maxIndexChars || 8000,
    maxSourceSummaryChars: config.limits?.maxSourceSummaryChars || 4000,
  });
  const cap = config.limits?.maxPagesChangedPerSource ?? 15;
  // Parts share the per-source page cap: a later part may revise pages an
  // earlier part wrote, but only add new ones while the source is under it.
  const revisits = changedRelPaths(wikiRoot, beforeCommit).filter(
    (rel) => rel.startsWith("pages/") && touched.has(rel),
  ).length;
  limitCompileDiff(wikiRoot, beforeCommit, item.path, revisits + Math.max(0, cap - touched.size));
  rebuildIndex(wikiRoot);
  normalizeWikiLinks(wikiRoot);
  dropDeadWikiLinks(wikiRoot);
  rebuildIndex(wikiRoot);
  const pageHits = (compiled.affectedPages || []).filter((rel) => rel.startsWith("pages/"));
  if (pageHits.length === 0) {
    throw new Error(
      String(unit.extractorName || "").includes("vision")
        ? "vision transcribed but compiler produced no wiki pages"
        : "compiler produced no wiki pages",
    );
  }
  const changed = changedRelPaths(wikiRoot, beforeCommit);
  const verdict = validateSourceDiff({
    workRoot: opts.workRoot,
    wikiRoot,
    rawRoot,
    changedRelPaths: changed,
    currentSource: {
      path: item.path,
      sourceSha256: item.sourceSha256,
      rawRelPath: rawRel,
    },
    config,
  });
  if (!verdict.ok) {
    throw new Error(verdict.errors.join("; "));
  }
  const suffix = unit.parts ? ` (part ${unit.part}/${unit.parts})` : "";
  const commit = commitAll(wikiRoot, `${ingestMessage(action, item.path, item.sourceSha256)}${suffix}`);
  for (const rel of compiled.affectedPages || []) touched.add(rel);
  return commit;
}

async function ingestOne({ action, item, opts, config, state, wikiRoot, rawRoot, progress = {} }) {
  const abs = sourceAbs(opts.documentsRoot, item.path);
  const bytes = fs.readFileSync(abs);
  const extracted = await extractSource({
    sourcePath: item.path,
    bytes,
    sourceSha256: item.sourceSha256,
    visionExtract: opts.visionExtract,
    visionModel: opts.visionModel || config.models?.vision,
    promptVersion: config.models?.visionPromptVersion || "v1",
    maxVisionPages: config.limits?.maxVisionPages,
    cache: opts.extractCache,
    cacheDir: path.join(opts.workRoot, "state", "extract-cache"),
  });
  if (extracted.quality !== "accepted") {
    throw new Error(`extraction ${extracted.quality}`);
  }
  const large = planLargeSource({
    sourcePath: item.path,
    bytes,
    extracted,
    choice: opts.largeSourceChoices ? opts.largeSourceChoices[item.path] : undefined,
    limit: config.limits.maxExtractedChars,
  });
  const rawMarkdown = large ? large.rawMarkdown : extracted.markdown;
  const units = large
    ? large.units
    : [{ rawMarkdown: extracted.markdown, locators: extracted.locators }];

  const rawRel = rawRelativePath(item.path);
  const rawAbs = path.join(rawRoot, rawRel);
  fs.mkdirSync(path.dirname(rawAbs), { recursive: true });
  fs.writeFileSync(rawAbs, rawMarkdown);

  const beforeCommit = headCommit(wikiRoot);
  const previous = state.sources[item.path] ? { ...state.sources[item.path] } : null;
  state.sources[item.path] = {
    ...(previous || {}),
    pending: { action, sourceSha256: item.sourceSha256, beforeCommit },
  };
  saveState(opts.statePath, state);

  const importedEntry = (commit, touched, sourceSha256) => ({
    sourceSha256,
    extractorCacheKey: extractorCacheKey({
      sourceSha256: item.sourceSha256,
      extractorName: extracted.extractorName,
      extractorVersion: extracted.extractorVersion,
    }),
    rawMarkdownSha256: sha256String(rawMarkdown),
    affectedPages: [...touched],
    status: "imported",
    lastImportedCommit: commit,
    ...(large ? { largeSourceMode: large.mode, parts: units.length } : {}),
  });

  const touched = new Set();
  let commit = beforeCommit;
  let keptParts = 0;
  try {
    // Parts of a re-split source do not line up with the old parts, so pages
    // only this source wrote are rebuilt from the new parts.
    if (large?.mode === "segment" && previous) dropPagesOnlyCiting(wikiRoot, item.path);
    for (const unit of units) {
      if (unit.parts && typeof opts.onProgress === "function") {
        opts.onProgress({ stage: "ingest", action, path: item.path, ...progress, part: unit.part, parts: unit.parts });
      }
      const unitBefore = headCommit(wikiRoot);
      try {
        if (unit.part > 1) assertMaintenanceNotCancelled(opts.cancelPath);
        commit = await compileUnit({
          action,
          item,
          opts,
          config,
          wikiRoot,
          rawRoot,
          rawRel,
          rawMarkdown,
          unit: { ...unit, extractorName: extracted.extractorName },
          priorPages: touched.size > 0 ? [...touched] : previous?.affectedPages,
          touched,
        });
        keptParts += 1;
      } catch (error) {
        if (keptParts === 0) throw error;
        resetHard(wikiRoot, unitBefore);
        // The earlier parts stay publishable. A null sha sends the whole source
        // back through compile next run, the same way markForRecompile does.
        state.sources[item.path] = importedEntry(commit, touched, null);
        saveState(opts.statePath, state);
        if (error.message === "maintenance cancelled") throw error;
        throw new Error(`segment ${unit.part}/${unit.parts} kept=${keptParts}: ${error.message}`);
      }
    }
    state.sources[item.path] = importedEntry(commit, touched, item.sourceSha256);
    saveState(opts.statePath, state);
  } catch (error) {
    if (keptParts > 0) throw error;
    resetHard(wikiRoot, beforeCommit);
    const priorPages = (previous?.affectedPages || []).filter((rel) =>
      rel.startsWith("pages/"),
    );
    if (previous && previous.status === "imported" && priorPages.length > 0) {
      state.sources[item.path] = previous;
    } else {
      delete state.sources[item.path];
    }
    saveState(opts.statePath, state);
    throw error;
  }
}

function normalizeCompiledPages(wikiRoot, beforeCommit, defaults) {
  for (const rel of changedRelPaths(wikiRoot, beforeCommit)) {
    if (!rel.startsWith("pages/") || !rel.endsWith(".md")) continue;
    const abs = path.join(wikiRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const before = fs.readFileSync(abs, "utf8");
    const after = normalizeCompiledPage(before, defaults);
    if (after !== before) fs.writeFileSync(abs, after);
  }
}

function readPage(wikiRoot, rel) {
  const abs = path.join(wikiRoot, rel);
  if (!fs.existsSync(abs)) return null;
  try {
    return parseFrontmatter(fs.readFileSync(abs, "utf8"));
  } catch {
    return null;
  }
}

function dropPagesOnlyCiting(wikiRoot, sourcePath) {
  for (const rel of listPageFiles(wikiRoot)) {
    const parsed = readPage(wikiRoot, rel);
    if (!parsed) continue;
    const cited = Array.isArray(parsed.frontmatter.sources) ? parsed.frontmatter.sources : [];
    if (!cited.some((source) => source && source.path === sourcePath)) continue;
    const others = cited.filter((source) => source && source.path && source.path !== sourcePath);
    if (others.length > 0) continue;
    fs.rmSync(path.join(wikiRoot, rel));
  }
}

function snapshotPages(wikiRoot, rels) {
  const snap = new Map();
  for (const rel of rels) {
    const abs = path.join(wikiRoot, rel);
    snap.set(rel, fs.existsSync(abs) ? fs.readFileSync(abs) : null);
  }
  return snap;
}

function restorePages(wikiRoot, snap) {
  for (const [rel, bytes] of snap) {
    const abs = path.join(wikiRoot, rel);
    if (bytes == null) {
      if (fs.existsSync(abs)) fs.rmSync(abs);
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
}

function fileExistedAt(wikiRoot, commit, rel) {
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}:${rel}`], {
      cwd: wikiRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function discardModelOnlyFiles(wikiRoot, beforeCommit, keep) {
  for (const rel of changedRelPaths(wikiRoot, beforeCommit)) {
    if (keep.has(rel)) continue;
    const abs = path.join(wikiRoot, rel);
    if (!fs.existsSync(abs) || fileExistedAt(wikiRoot, beforeCommit, rel)) continue;
    fs.rmSync(abs, { force: true });
  }
}

function detachDeletedSource(wikiRoot, sourcePath) {
  for (const rel of listPageFiles(wikiRoot)) {
    const parsed = readPage(wikiRoot, rel);
    if (!parsed) continue;
    const cited = Array.isArray(parsed.frontmatter.sources) ? parsed.frontmatter.sources : [];
    if (!cited.some((source) => source && source.path === sourcePath)) continue;
    const kept = cited.filter((source) => source && source.path && source.path !== sourcePath);
    const abs = path.join(wikiRoot, rel);
    if (kept.length === 0) {
      fs.rmSync(abs);
      continue;
    }
    fs.writeFileSync(
      abs,
      serializeFrontmatter({ ...parsed.frontmatter, sources: kept }, parsed.body || ""),
    );
  }
}

// A restricted source cannot be detached: the page body may still carry its
// facts. Drop every page that cites it and hand back the other sources those
// pages cited, so they can be compiled again from their own text.
function dropPagesCiting(wikiRoot, sourcePath) {
  const coSources = new Set();
  for (const rel of listPageFiles(wikiRoot)) {
    const parsed = readPage(wikiRoot, rel);
    if (!parsed) continue;
    const cited = Array.isArray(parsed.frontmatter.sources) ? parsed.frontmatter.sources : [];
    if (!cited.some((source) => source && source.path === sourcePath)) continue;
    for (const source of cited) {
      if (source && source.path && source.path !== sourcePath) coSources.add(source.path);
    }
    fs.rmSync(path.join(wikiRoot, rel));
  }
  return [...coSources].sort();
}

function markForRecompile(state, sourcePaths) {
  for (const sourcePath of sourcePaths) {
    const entry = state.sources[sourcePath];
    if (entry) state.sources[sourcePath] = { ...entry, sourceSha256: null };
  }
}

function pagesStillCiting(wikiRoot, sourcePath) {
  const citing = [];
  for (const rel of listPageFiles(wikiRoot)) {
    const abs = path.join(wikiRoot, rel);
    let parsed;
    try {
      parsed = parseFrontmatter(fs.readFileSync(abs, "utf8"));
    } catch {
      continue;
    }
    const sources = parsed.frontmatter?.sources || [];
    if (sources.some((source) => source.path === sourcePath)) {
      citing.push(rel);
    }
  }
  return citing;
}

async function retractOne({ item, opts, config, state, wikiRoot, rawRoot, restricted = false }) {
  const previous = state.sources[item.path];
  if (!previous) return [];
  let coSources = [];
  const beforeCommit = headCommit(wikiRoot);
  state.sources[item.path] = {
    ...previous,
    pending: { action: "delete", sourceSha256: previous.sourceSha256, beforeCommit },
  };
  saveState(opts.statePath, state);
  try {
    dropPagesOnlyCiting(wikiRoot, item.path);
    const citingBeforeModel = pagesStillCiting(wikiRoot, item.path);
    if (citingBeforeModel.length > 0) {
      rebuildIndex(wikiRoot);
      const snap = snapshotPages(wikiRoot, [...citingBeforeModel, "index.md"]);
      let modelRejected = false;
      try {
        const rawAbs = path.join(rawRoot, rawRelativePath(item.path));
        await compile({
          runner: opts.runner || "fake",
          workRoot: opts.workRoot,
          rawRoot,
          action: "delete",
          sourcePath: item.path,
          sourceSha256: previous.sourceSha256,
          rawMarkdown: !restricted && fs.existsSync(rawAbs) ? fs.readFileSync(rawAbs, "utf8") : "",
          affectedPages: previous.affectedPages,
          schemaMarkdown: readOptional(path.join(opts.knowledgeRoot, "_schema.md")),
          indexMarkdown: readOptional(path.join(wikiRoot, "index.md")),
          compilerModel: opts.compilerModel,
          createSession: opts.createSession,
        });
      } catch {
        modelRejected = true;
        restorePages(wikiRoot, snap);
      }
      const citingAfter = pagesStillCiting(wikiRoot, item.path);
      const damaged = citingBeforeModel.filter((rel) => !readPage(wikiRoot, rel));
      // A blank page or a page that still lists the deleted source is not a
      // retract. Put the previous page back and drop only that source line, so
      // the rest of this run can still be published.
      if (modelRejected || citingAfter.length > 0 || damaged.length > 0) {
        discardModelOnlyFiles(wikiRoot, beforeCommit, snap);
        restorePages(wikiRoot, snap);
        if (restricted) {
          coSources = dropPagesCiting(wikiRoot, item.path);
        } else {
          detachDeletedSource(wikiRoot, item.path);
        }
      }
    }
    rebuildIndex(wikiRoot);
    normalizeWikiLinks(wikiRoot);
    dropDeadWikiLinks(wikiRoot);
    rebuildIndex(wikiRoot);
    limitCompileDiff(wikiRoot, beforeCommit, item.path, Number.POSITIVE_INFINITY);
    const stillCiting = pagesStillCiting(wikiRoot, item.path);
    if (stillCiting.length > 0) {
      throw new Error(
        `delete did not retract ${stillCiting.join(", ")}: still cites ${item.path}`,
      );
    }
    const changed = changedRelPaths(wikiRoot, beforeCommit);
    const verdict = validateSourceDiff({
      workRoot: opts.workRoot,
      wikiRoot,
      rawRoot,
      changedRelPaths: changed,
      currentSource: {
        path: item.path,
        sourceSha256: previous.sourceSha256,
        rawRelPath: rawRelativePath(item.path),
      },
      config,
    });
    if (!verdict.ok) {
      throw new Error(verdict.errors.join("; "));
    }
    commitAll(wikiRoot, ingestMessage("delete", item.path, previous.sourceSha256));
    delete state.sources[item.path];
    markForRecompile(state, coSources);
    const rawAbs = path.join(rawRoot, rawRelativePath(item.path));
    if (fs.existsSync(rawAbs)) fs.rmSync(rawAbs);
    saveState(opts.statePath, state);
    return coSources;
  } catch (error) {
    resetHard(wikiRoot, beforeCommit);
    state.sources[item.path] = previous;
    saveState(opts.statePath, state);
    throw error;
  }
}

function assertMaintenanceNotCancelled(cancelPath) {
  if (cancelPath && fs.existsSync(cancelPath)) {
    throw new Error("maintenance cancelled");
  }
}

async function ingestBatch(opts) {
  const planResult = dryRun(opts);
  const config = require("./config").loadConfig(opts.configPath);
  const wikiRoot = path.join(opts.workRoot, "wiki");
  const rawRoot = path.join(opts.workRoot, "raw");
  fs.mkdirSync(rawRoot, { recursive: true });
  ensureWikiRepo(wikiRoot);
  const state = loadState(opts.statePath);
  if (!state.sources) state.sources = {};
  const ingestOpts = {
    ...opts,
    visionExtract: opts.acceptVisionEstimate ? opts.visionExtract : undefined,
  };

  const failures = [];
  let imported = 0;
  let rolledBack = 0;
  let retracted = 0;
  let restrictedRetracted = 0;
  const onProgress =
    typeof opts.onProgress === "function" ? opts.onProgress : () => {};
  const onCheckpoint =
    typeof opts.onCheckpoint === "function" ? opts.onCheckpoint : async () => {};
  const restrictQueue = (planResult.plan.restrict || []).map((item) => ({ action: "restrict", item }));
  const updates = [...planResult.plan.update];
  const queue = [
    ...restrictQueue,
    ...planResult.plan.add.map((item) => ({ action: "add", item })),
    ...updates.map((item) => ({ action: "update", item })),
    ...planResult.plan.delete.map((item) => ({ action: "delete", item })),
  ];
  const queued = new Set(queue.map((entry) => entry.item.path));
  const requeue = (sourcePaths) => {
    const insertAt = queue.findIndex((entry) => entry.action === "delete");
    for (const sourcePath of sourcePaths) {
      if (queued.has(sourcePath)) continue;
      const unchanged = planResult.plan.unchanged.find((item) => item.path === sourcePath);
      if (!unchanged) continue;
      queued.add(sourcePath);
      const entry = { action: "update", item: { ...unchanged, previousSha256: null } };
      if (insertAt === -1) queue.push(entry);
      else queue.splice(insertAt, 0, entry);
    }
  };
  let current = 0;

  for (let index = 0; index < queue.length; index += 1) {
    const { action, item } = queue[index];
    assertMaintenanceNotCancelled(opts.cancelPath);
    current += 1;
    let succeeded = false;
    onProgress({
      stage: "ingest",
      action,
      path: action === "restrict" ? null : item.path,
      current,
      total: queue.length,
    });
    try {
      if (action === "restrict") {
        const coSources = await retractOne({
          item,
          opts: ingestOpts,
          config,
          state,
          wikiRoot,
          rawRoot,
          restricted: true,
        });
        restrictedRetracted += 1;
        requeue(coSources);
      } else if (action === "delete") {
        await retractOne({ item, opts: ingestOpts, config, state, wikiRoot, rawRoot });
        retracted += 1;
      } else {
        await ingestOne({
          action,
          item,
          opts: ingestOpts,
          config,
          state,
          wikiRoot,
          rawRoot,
          progress: { current, total: queue.length },
        });
        imported += 1;
      }
      succeeded = true;
    } catch (error) {
      rolledBack += 1;
      failures.push({ path: item.path, action, error: error.message });
    }
    if (succeeded) {
      // Deliberately outside the compiler-error catch: a cloud checkpoint CAS
      // conflict must stop the run before another source reaches the model.
      await onCheckpoint({
        action,
        path: action === "restrict" ? null : item.path,
        current,
        total: queue.length,
      });
    }
  }

  return {
    ok: failures.length === 0,
    counts: {
      imported,
      rolled_back: rolledBack,
      retracted,
      restricted_retracted: restrictedRetracted,
      unchanged: planResult.plan.unchanged.length,
    },
    failures,
    plan: planResult.plan,
  };
}

module.exports = {
  ingestBatch,
  loadState,
  saveState,
  assertMaintenanceNotCancelled,
  dropPagesCiting,
  markForRecompile,
};
