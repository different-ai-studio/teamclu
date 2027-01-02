"use strict";

const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { dryRun } = require("./dry-run");
const { extractorCacheKey, rawRelativePath } = require("./extract-text");
const { extractSource, compileExtractorCacheKey } = require("./extract");
const { compile } = require("./agent-runner");
const { validateSourceDiff, rebuildIndex, normalizeWikiLinks, dropDeadWikiLinks, listPageFiles } = require("./validator");
const { normalizeCompiledPage, parseFrontmatter, serializeFrontmatter } = require("./frontmatter");
const {
  GIT_BYTE_ARGS,
  gitShow,
  ensureWikiRepo,
  headCommit,
  changedRelPaths,
  commitAll,
  resetHard,
  ingestMessage,
} = require("./git-store");
const { limitCompileDiff } = require("./repair");
const { planLargeSource } = require("./large-source");
const { isRestrictedPath } = require("./acl-preflight");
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

/** Page texts for the prompt, most important first. A page that cites a source
 * now restricted is left out: its text must not reach the model. */
function currentPages(wikiRoot, rels, restrictedPrefixes = []) {
  const pages = [];
  let total = 0;
  for (const rel of new Set(rels)) {
    if (!rel.startsWith("pages/")) continue;
    const abs = path.join(wikiRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, "utf8");
    if (total + text.length > MAX_PRIOR_PAGE_CHARS) break;
    if (citedPaths(text).some((cited) => isRestrictedPath(cited, restrictedPrefixes))) continue;
    total += text.length;
    pages.push({ rel, text });
  }
  return pages;
}

function citedPaths(text) {
  let parsed;
  try {
    parsed = parseFrontmatter(text);
  } catch {
    return [];
  }
  const sources = Array.isArray(parsed.frontmatter.sources) ? parsed.frontmatter.sources : [];
  return sources.map((source) => source && source.path).filter(Boolean);
}

function nameKey(text) {
  return String(text || "").toLowerCase().replace(/[\s\-_·.,，、（）()《》【】]+/g, "");
}

/** Pages another source wrote that this one is likely to write to as well,
 * because the page is named like the file or one of its headings. */
function relatedPages(wikiRoot, sourcePath, locators) {
  const stem = nameKey(path.posix.basename(sourcePath).replace(/\.[^.]+$/, ""));
  const names = new Set([stem]);
  for (const locator of locators || []) {
    if (locator.startsWith("heading=")) names.add(nameKey(locator.slice("heading=".length)));
  }
  names.delete("");
  const exact = [];
  const similar = [];
  for (const rel of listPageFiles(wikiRoot)) {
    const heading = /^#{1,6}\s+(.+)$/m.exec(readPage(wikiRoot, rel)?.body || "");
    const keys = [nameKey(rel.slice("pages/".length, -3)), nameKey(heading && heading[1])].filter(
      (key) => key.length >= 2,
    );
    if (keys.some((key) => names.has(key))) exact.push(rel);
    else if (stem.length >= 2 && keys.some((key) => stem.includes(key) || key.includes(stem))) {
      similar.push(rel);
    }
  }
  return [...exact, ...similar];
}

function normalizeSnippet(text) {
  return String(text || "")
    .replace(/<!-- source-locator: .*? -->/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pageBodyOf(text) {
  try {
    return parseFrontmatter(text).body || "";
  } catch {
    return String(text || "");
  }
}

function rawBodyOfSource(rawRoot, sourcePath) {
  if (!rawRoot || !sourcePath) return "";
  const abs = path.join(rawRoot, rawRelativePath(sourcePath));
  if (!fs.existsSync(abs)) return "";
  return pageBodyOf(fs.readFileSync(abs, "utf8"));
}

function bodyParagraphs(text) {
  return String(text || "")
    .split(/\n+/)
    .map((line) => line.replace(/^#{1,6}\s+/, "").replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 8);
}

/** Other live sources whose citation stayed, but whose earlier body text left. */
function lostOtherSourceBody(prevText, nextText, sourcePath, liveCited, rawRoot) {
  const nextBody = normalizeSnippet(pageBodyOf(nextText));
  const currentRaw = normalizeSnippet(rawBodyOfSource(rawRoot, sourcePath));
  for (const para of bodyParagraphs(pageBodyOf(prevText))) {
    if (currentRaw.includes(para)) continue;
    if (!nextBody.includes(para)) return liveCited;
  }
  return [];
}

/** Pages that stopped citing another source which is still in the Wiki, or
 * kept that citation after deleting the source's body. The model replaces
 * whole files, so either change drops the other source's facts. */
function droppedCitations(wikiRoot, beforeCommit, sourcePath, isLive, rawRoot) {
  const dropped = new Map();
  for (const rel of changedRelPaths(wikiRoot, beforeCommit)) {
    if (!rel.startsWith("pages/") || !fileExistedAt(wikiRoot, beforeCommit, rel)) continue;
    const abs = path.join(wikiRoot, rel);
    const prevText = gitShow(wikiRoot, beforeCommit, rel).toString("utf8");
    const nextText = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    const now = new Set(nextText ? citedPaths(nextText) : []);
    const lost = citedPaths(prevText).filter(
      (cited) => cited !== sourcePath && isLive(cited) && !now.has(cited),
    );
    if (lost.length > 0) {
      dropped.set(rel, lost);
      continue;
    }
    const kept = citedPaths(prevText).filter(
      (cited) => cited !== sourcePath && isLive(cited) && now.has(cited),
    );
    const lostBody = lostOtherSourceBody(prevText, nextText, sourcePath, kept, rawRoot);
    if (lostBody.length > 0) dropped.set(rel, lostBody);
  }
  return dropped;
}

function liveSourceCheck(state, opts) {
  const leaving = opts.leavingPaths || new Set();
  return (sourcePath) =>
    state.sources[sourcePath]?.status === "imported" && !leaving.has(sourcePath);
}

async function compileUnit({ action, item, opts, config, wikiRoot, rawRoot, rawRel, rawMarkdown, unit, priorPages, touched, isLive, resetUnit }) {
  const beforeCommit = headCommit(wikiRoot);
  const pageType = item.class === "training" ? "training" : item.class;
  const cap = config.limits?.maxPagesChangedPerSource ?? 15;
  const ownPages = [...touched, ...(priorPages || []), ...pagesStillCiting(wikiRoot, item.path)];
  const related = relatedPages(wikiRoot, item.path, unit.locators);
  const attempt = async (dropped) => {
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
      priorPageContents: currentPages(
        wikiRoot,
        [...dropped.keys(), ...ownPages, ...related, ...listPageFiles(wikiRoot)],
        opts.restrictedPrefixes,
      ),
      droppedCitations: [...dropped],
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
    return compiled;
  };
  let compiled = await attempt(new Map());
  let dropped = droppedCitations(wikiRoot, beforeCommit, item.path, isLive, rawRoot);
  if (dropped.size > 0) {
    // The model overwrote a page it had not read, or cut another source out of
    // it. Show it that page and ask once more before giving up on this source.
    resetUnit(beforeCommit);
    compiled = await attempt(dropped);
    dropped = droppedCitations(wikiRoot, beforeCommit, item.path, isLive, rawRoot);
  }
  if (dropped.size > 0) {
    throw new Error(`compile dropped another source from ${[...dropped.keys()].join(", ")}`);
  }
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
    extractorCacheKey:
      compileExtractorCacheKey({
        sourcePath: item.path,
        sourceSha256: item.sourceSha256,
      }) ||
      extractorCacheKey({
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
  // Parts of a re-split source do not line up with the old parts, so pages
  // only this source wrote are rebuilt from the new parts.
  const dropOldParts = () => {
    if (large?.mode === "segment" && previous) dropPagesOnlyCiting(wikiRoot, item.path);
  };
  const resetUnit = (unitCommit) => {
    resetHard(wikiRoot, unitCommit);
    if (keptParts === 0) dropOldParts();
  };
  try {
    dropOldParts();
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
          isLive: liveSourceCheck(state, opts),
          resetUnit,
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
    let after;
    try {
      after = normalizeCompiledPage(before, defaults);
    } catch (error) {
      throw new Error(`${rel}: ${error.message}`);
    }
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
    execFileSync("git", [...GIT_BYTE_ARGS, "cat-file", "-e", `${commit}:${rel}`], {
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
      let dropped = new Map();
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
          // A restricted source's facts are still in these pages.
          priorPageContents: restricted
            ? []
            : currentPages(wikiRoot, citingBeforeModel, opts.restrictedPrefixes),
          schemaMarkdown: readOptional(path.join(opts.knowledgeRoot, "_schema.md")),
          indexMarkdown: readOptional(path.join(wikiRoot, "index.md")),
          compilerModel: opts.compilerModel,
          createSession: opts.createSession,
        });
        dropped = droppedCitations(wikiRoot, beforeCommit, item.path, liveSourceCheck(state, opts), rawRoot);
      } catch {
        modelRejected = true;
        restorePages(wikiRoot, snap);
      }
      const citingAfter = pagesStillCiting(wikiRoot, item.path);
      const damaged = citingBeforeModel.filter((rel) => !readPage(wikiRoot, rel));
      // A blank page, a page that still lists the deleted source, or one that
      // also lost a source still in the Wiki is not a retract. Put the previous
      // page back and drop only that source line, so the rest of this run can
      // still be published.
      if (modelRejected || citingAfter.length > 0 || damaged.length > 0 || dropped.size > 0) {
        discardModelOnlyFiles(wikiRoot, beforeCommit, snap);
        for (const rel of dropped.keys()) {
          if (!snap.has(rel)) snap.set(rel, gitShow(wikiRoot, beforeCommit, rel));
        }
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
  // A run that was killed mid-source leaves half-written pages, and the next
  // source would commit them as its own. Finished sources and finished parts
  // are commits already, so only the unfinished one is dropped; its state entry
  // still has no matching hash and the plan above compiles it again.
  resetHard(wikiRoot, headCommit(wikiRoot));
  const state = loadState(opts.statePath);
  if (!state.sources) state.sources = {};
  const ingestOpts = {
    ...opts,
    restrictedPrefixes: planResult.restrictedPrefixes,
    leavingPaths: new Set(
      [...(planResult.plan.restrict || []), ...planResult.plan.delete].map((item) => item.path),
    ),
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
