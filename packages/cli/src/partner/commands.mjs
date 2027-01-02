/**
 * Partner Catalog CLI operations:
 *   - `teamclu partner skill publish <dir> --provider <p> [--slug <s>] --changelog <text>`
 *   - `teamclu partner pack publish <pack.yaml> --provider <p> [--changelog <text>] [--skip-npm-check]`
 *   - `teamclu partner pack status --provider <p> --pack <slug>`
 *   - `teamclu partner pack rollback --provider <p> --pack <slug> --to-revision <N> [--changelog <text>]`
 *
 * Uses `TEAMCLU_PARTNER_PUBLISH_SECRET` exclusively (NEVER falls back to
 * `MARKETPLACE_ADMIN_SECRET` or `TEAMCLU_ADMIN_SECRET`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { partnerFetch } from "../_shared/api.mjs";
import { resolveApiEnv } from "../_shared/env.mjs";
import { loadYamlish, zipDir, zipKnowledgeDir } from "../_shared/fs-pack.mjs";
import { loadPackManifestFile, verifyNpmPackageVersion } from "./pack-manifest.mjs";

const CATEGORIES = new Set([
  "general",
  "coding",
  "devops",
  "data",
  "research",
  "writing",
  "communication",
  "integration",
]);

export function resolvePartnerEnv(env = process.env) {
  const prev = process.env;
  // Use resolveApiEnv with explicit partner-only keys; never inherit MARKETPLACE_ADMIN_SECRET.
  const base = (
    env.TEAMCLU_PARTNER_API_BASE?.trim() ||
    env.TEAMCLU_API_BASE?.trim() ||
    resolveApiEnv({ apiBase: ["TEAMCLU_PARTNER_API_BASE", "TEAMCLU_API_BASE"], secret: [] }).base
  ).replace(/\/$/, "");
  const secret = env.TEAMCLU_PARTNER_PUBLISH_SECRET?.trim() || "";
  void prev;
  return { base, secret };
}

function parseSkillFrontmatter(skillMdPath) {
  const text = readFileSync(skillMdPath, "utf8");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[kv[1]] = val;
  }
  return out;
}

export async function publishPartnerSkill({
  dir,
  provider,
  slug,
  changelog,
  base,
  secret,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!secret) throw new Error("TEAMCLU_PARTNER_PUBLISH_SECRET is required");
  if (!provider) throw new Error("--provider is required");
  if (!changelog || !String(changelog).trim()) throw new Error("--changelog is required");

  const absDir = resolve(dir);
  const skillMd = join(absDir, "SKILL.md");
  if (!existsSync(skillMd)) {
    throw new Error(`SKILL.md not found in ${absDir}`);
  }

  const frontmatter = parseSkillFrontmatter(skillMd);
  const catalog = loadYamlish(join(absDir, "catalog.yaml"));

  const finalSlug = (slug || catalog.slug || frontmatter.name || basename(absDir)).trim();
  const displayName = (catalog.displayName || frontmatter.name || finalSlug).trim();
  const owner = String(catalog.owner || catalog.publisher || frontmatter.owner || "").trim();
  const summary = String(catalog.summary || frontmatter.description || "").trim();
  const category = String(catalog.category || frontmatter.category || "").trim();
  const whenToUse = String(
    catalog.whenToUse || catalog.when_to_use || frontmatter.when_to_use || "",
  ).trim();
  const whenNotToUse = String(
    catalog.whenNotToUse || catalog.when_not_to_use || frontmatter.when_not_to_use || "",
  ).trim();
  const requires = catalog.requires ?? null;
  const tags = Array.isArray(catalog.tags) ? catalog.tags : [];

  // Enforce all 6 required publish fields locally before uploading any blob.
  const missing = [];
  if (!owner) missing.push("owner/publisher");
  if (!summary || summary.length > 200) missing.push("summary (1-200 chars)");
  if (!CATEGORIES.has(category)) missing.push(`category (${[...CATEGORIES].join("|")})`);
  if (!whenToUse) missing.push("whenToUse");
  if (!whenNotToUse) missing.push("whenNotToUse");
  if (missing.length > 0) {
    throw new Error(`Skill ${finalSlug} is missing required publish fields: ${missing.join(", ")}`);
  }

  // Exclude hidden files (.DS_Store, .git, .env, etc.).
  const zip = zipDir(absDir, { excludeHidden: true });
  const contentHash = createHash("sha256").update(zip).digest("hex");
  const size = zip.length;
  log(`Packaged ${absDir} → ${size} bytes, sha256=${contentHash.slice(0, 12)}…`);

  const encProvider = encodeURIComponent(provider);
  const encSlug = encodeURIComponent(finalSlug);

  const prepared = await partnerFetch(
    base,
    secret,
    "POST",
    `/v1/partners/${encProvider}/skill-blobs/prepare`,
    { contentHash, size },
    fetchImpl,
  );
  if (prepared.requiresUpload && prepared.presignedPut) {
    const put = await fetchImpl(prepared.presignedPut, {
      method: "PUT",
      headers: { "content-type": "application/zip" },
      body: zip,
    });
    if (!put.ok) throw new Error(`PUT blob failed: ${put.status}`);
    log("Uploaded package blob");
  } else {
    log("Blob already present — skipped upload");
  }

  const published = await partnerFetch(
    base,
    secret,
    "PUT",
    `/v1/partners/${encProvider}/skills/${encSlug}/versions`,
    {
      displayName,
      owner,
      summary,
      category,
      whenToUse,
      whenNotToUse,
      requires,
      tags,
      contentHash,
      size,
      changelog: String(changelog).trim(),
    },
    fetchImpl,
  );
  log(
    `Published partner skill ${provider}/${finalSlug} v${published?.version?.version ?? "?"}`,
  );
  return published;
}

export async function publishPartnerPack({
  manifestPath,
  provider,
  changelog,
  skipNpmCheck = false,
  base,
  secret,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!secret) throw new Error("TEAMCLU_PARTNER_PUBLISH_SECRET is required");
  if (!provider) throw new Error("--provider is required");

  const manifest = loadPackManifestFile(resolve(manifestPath), { provider });

  if (!skipNpmCheck) {
    for (const c of manifest.connectors) {
      await verifyNpmPackageVersion(c.npmPackage, c.lockedVersion, c.registryUrl, fetchImpl);
      log(`Verified npm package ${c.npmPackage}@${c.lockedVersion}`);
    }
  }

  const encProvider = encodeURIComponent(provider);
  const encSlug = encodeURIComponent(manifest.slug);

  async function uploadKnowledgeBundle(label, sourceDir) {
    const packed = zipKnowledgeDir(sourceDir);
    log(
      `Packaged ${label} (${packed.fileCount} files, ${packed.size} bytes, sha256=${packed.contentHash.slice(0, 12)}…)`,
    );
    const prepared = await partnerFetch(
      base,
      secret,
      "POST",
      `/v1/partners/${encProvider}/knowledge-blobs/prepare`,
      { contentHash: packed.contentHash, size: packed.size },
      fetchImpl,
    );
    if (prepared.requiresUpload && prepared.presignedPut) {
      const put = await fetchImpl(prepared.presignedPut, {
        method: "PUT",
        headers: { "content-type": "application/zip" },
        body: packed.zip,
      });
      if (!put.ok) throw new Error(`PUT knowledge blob failed: ${put.status}`);
      log(`Uploaded ${label} blob`);
    } else {
      log(`${label} blob already present — skipped upload`);
    }
    return packed;
  }

  const resolvedMounts = [];
  for (const m of manifest.knowledgeMounts) {
    if (m.sourceDir) {
      const packed = await uploadKnowledgeBundle(`knowledgeMount:${m.mountKey}`, m.sourceDir);
      resolvedMounts.push({
        mountKey: m.mountKey,
        title: m.title,
        contentHash: packed.contentHash,
        size: packed.size,
        fileCount: packed.fileCount,
      });
    } else {
      resolvedMounts.push({
        mountKey: m.mountKey,
        title: m.title,
        contentHash: m.contentHash,
        size: m.size,
        fileCount: m.fileCount,
      });
    }
  }

  const resolvedSeeds = [];
  for (const s of manifest.knowledgeSeeds) {
    if (s.sourceDir) {
      const packed = await uploadKnowledgeBundle(`knowledgeSeed:${s.seedKey}`, s.sourceDir);
      resolvedSeeds.push({
        seedKey: s.seedKey,
        title: s.title,
        targetPrefix: s.targetPrefix,
        contentHash: packed.contentHash,
        size: packed.size,
      });
    } else {
      resolvedSeeds.push({
        seedKey: s.seedKey,
        title: s.title,
        targetPrefix: s.targetPrefix,
        contentHash: s.contentHash,
        size: s.size,
      });
    }
  }

  const published = await partnerFetch(
    base,
    secret,
    "PUT",
    `/v1/partners/${encProvider}/packs/${encSlug}`,
    {
      displayName: manifest.displayName,
      summary: manifest.summary,
      installPolicy: manifest.installPolicy,
      autoEnable: manifest.autoEnable,
      changelog: changelog ? String(changelog).trim() : "",
      skills: manifest.skills,
      connectors: manifest.connectors,
      uiTemplates: manifest.uiTemplates,
      knowledgeMounts: resolvedMounts,
      knowledgeSeeds: resolvedSeeds,
    },
    fetchImpl,
  );
  log(
    `Published partner pack ${provider}/${manifest.slug} revision ${published?.revision ?? "?"}`,
  );
  return published;
}

export async function getPartnerPackStatus({
  provider,
  pack,
  base,
  secret,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!secret) throw new Error("TEAMCLU_PARTNER_PUBLISH_SECRET is required");
  if (!provider) throw new Error("--provider is required");
  if (!pack) throw new Error("--pack is required");

  const data = await partnerFetch(
    base,
    secret,
    "GET",
    `/v1/partners/${encodeURIComponent(provider)}/packs/${encodeURIComponent(pack)}`,
    undefined,
    fetchImpl,
  );
  const uiCount = Array.isArray(data.uiTemplates) ? data.uiTemplates.length : 0;
  log(
    `${data.provider}/${data.slug} (${data.displayName}) — revision ${data.revision}, installPolicy=${data.installPolicy}, autoEnable=${data.autoEnable}, uiTemplates=${uiCount}`,
  );
  for (const rev of data.revisions ?? []) {
    log(`  rev ${rev.revision}  ${rev.publishedAt ?? ""}  ${rev.changelog ?? ""}`);
  }
  return data;
}

export async function rollbackPartnerPack({
  provider,
  pack,
  toRevision,
  changelog,
  base,
  secret,
  fetchImpl = fetch,
  log = console.log,
}) {
  if (!secret) throw new Error("TEAMCLU_PARTNER_PUBLISH_SECRET is required");
  if (!provider) throw new Error("--provider is required");
  if (!pack) throw new Error("--pack is required");
  const revision = Number(toRevision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error("--to-revision must be a positive integer");
  }

  const data = await partnerFetch(
    base,
    secret,
    "POST",
    `/v1/partners/${encodeURIComponent(provider)}/packs/${encodeURIComponent(pack)}/rollback`,
    {
      revision,
      ...(changelog ? { changelog: String(changelog).trim() } : {}),
    },
    fetchImpl,
  );
  log(
    `Rolled back ${provider}/${pack} to snapshot rev ${revision} → new revision ${data?.revision ?? "?"}`,
  );
  return data;
}
