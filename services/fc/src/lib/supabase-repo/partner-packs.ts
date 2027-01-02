/**
 * Partner Capability Packs repository + team-side projection.
 *
 * Design: docs/specs/2027-01-01-partner-capability-packs-design.md
 *
 * Two surfaces share this module:
 *   1. Partner S2S publish / rollback (service-role client, authorized by
 *      PARTNER_CATALOG_PUBLISH_SECRETS[provider] in hono-adapter.ts).
 *   2. Team-side projection: when a team's org has an active binding in
 *      `amux.sso_org_bindings` for an active `amux.partners` row, all
 *      `auto_enable = true` packs for that partner are projected onto EVERY
 *      team of that org (read-only on the team side).
 */
import { ApiError } from "../http-utils.js";
import { statSkillObject as defaultStatSkillObject } from "../skills-storage.js";
import { deriveLoginMode } from "../validation/capability-pack.js";
import {
  marketplaceObjectPath,
  partnerKnowledgeObjectPath,
} from "../validation/marketplace-paths.js";
import {
  assertPartnerPackSlug,
  assertPartnerProvider,
  MAX_KNOWLEDGE_BLOB_BYTES,
  partnerKnowledgeMountPath,
  readPartnerPackWrite,
  type PartnerInstallPolicy,
  type PartnerKnowledgeMountInput,
  type PartnerKnowledgeSeedInput,
  type PartnerPackConnectorInput,
  type PartnerPackSkillInput,
  type PartnerPackUiTemplateInput,
} from "../validation/partner-packs.js";

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const CATEGORIES = [
  "general",
  "coding",
  "devops",
  "data",
  "research",
  "writing",
  "communication",
  "integration",
] as const;

const iso = (d: any) => (d ? new Date(d).toISOString() : null);

export interface PartnerPacksHost {
  serviceRoleClient: (what: string) => Promise<any>;
  statSkillObject?: typeof defaultStatSkillObject;
}

export interface ProjectedPartnerKnowledgeMount extends PartnerKnowledgeMountInput {
  mountPath: string;
}

export interface ProjectedPartnerPack {
  id: string;
  teamId: string;
  slug: string;
  displayName: string;
  summary: string;
  skills: { slug: string; version: number }[];
  connectors: Record<string, unknown>[];
  installed: boolean;
  managedByPartner: string;
  installPolicy: PartnerInstallPolicy;
  revision: number;
  uiTemplates: PartnerPackUiTemplateInput[];
  knowledgeMounts: ProjectedPartnerKnowledgeMount[];
  knowledgeSeeds: PartnerKnowledgeSeedInput[];
  createdBy: null;
  updatedBy: null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ProjectedPartnerUiTemplate {
  id: string;
  teamId: string;
  slug: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  specTemplate: Record<string, unknown>;
  boundSkillOrApi: string | null;
  version: number;
  visibility: "org";
  managedByPartner: string;
  packSlug: string;
  updatedAt: string;
}

export interface ProjectedPartnerSkill {
  skillRow: any;
  provider: string;
  effectiveVersion: number;
  installPolicy: PartnerInstallPolicy;
  packSlug: string;
}

function mapPartnerConnector(row: any): Record<string, unknown> {
  return {
    id: row.id,
    key: row.connector_key,
    npmPackage: row.npm_package,
    lockedVersion: row.locked_version,
    detectBin: row.detect_bin,
    detectArgs: row.detect_args ?? ["--version"],
    minVersion: row.min_version,
    loginCheckArgs: row.login_check_args ?? [],
    loginArgs: row.login_args ?? [],
    bootstrapLoginArgs: row.bootstrap_login_args ?? [],
    runtimeEnv: row.runtime_env ?? {},
    loginMode:
      row.login_mode ??
      deriveLoginMode(row.login_check_args ?? [], row.login_args ?? []),
    source: row.source ?? "npm",
    registryUrl: row.registry_url ?? null,
  };
}

function mapPartnerPackRecord(
  row: any,
  skills: any[],
  connectors: any[],
  revisions?: any[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    provider: row.provider,
    slug: row.slug,
    displayName: row.display_name,
    summary: row.summary ?? "",
    installPolicy: row.install_policy,
    autoEnable: Boolean(row.auto_enable),
    revision: row.revision,
    skills: skills
      .filter((s) => s.pack_id === row.id)
      .map((s) => ({
        slug: s.skill_slug,
        pinnedVersion: s.pinned_version ?? null,
      }))
      .sort((a, b) => a.slug.localeCompare(b.slug)),
    connectors: connectors
      .filter((c) => c.pack_id === row.id)
      .map(mapPartnerConnector)
      .sort((a, b) => String(a.key).localeCompare(String(b.key))),
    uiTemplates: Array.isArray(row.ui_templates) ? row.ui_templates : [],
    knowledgeMounts: (Array.isArray(row.knowledge_mounts) ? row.knowledge_mounts : []).map(
      (m: any) => ({
        ...m,
        mountPath: partnerKnowledgeMountPath(row.provider, m.mountKey),
      }),
    ),
    knowledgeSeeds: Array.isArray(row.knowledge_seeds) ? row.knowledge_seeds : [],
    publishedAt: iso(row.published_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
  if (revisions) {
    out.revisions = revisions.map((r) => ({
      revision: r.revision,
      changelog: r.changelog ?? "",
      publishedAt: iso(r.published_at),
    }));
  }
  return out;
}

function buildRevisionSnapshot(
  row: {
    slug: string;
    display_name: string;
    summary: string;
    install_policy: PartnerInstallPolicy;
    auto_enable: boolean;
    ui_templates?: unknown[];
    knowledge_mounts: unknown[];
    knowledge_seeds: unknown[];
  },
  skills: PartnerPackSkillInput[],
  connectors: PartnerPackConnectorInput[],
) {
  return {
    slug: row.slug,
    displayName: row.display_name,
    summary: row.summary,
    installPolicy: row.install_policy,
    autoEnable: row.auto_enable,
    uiTemplates: Array.isArray(row.ui_templates) ? row.ui_templates : [],
    knowledgeMounts: row.knowledge_mounts,
    knowledgeSeeds: row.knowledge_seeds,
    skills: skills.map((s) => ({ slug: s.slug, pinnedVersion: s.pinnedVersion })),
    connectors: connectors.map((c) => ({
      key: c.key,
      npmPackage: c.npmPackage,
      lockedVersion: c.lockedVersion,
      minVersion: c.minVersion,
      detectBin: c.detectBin,
      detectArgs: c.detectArgs,
      loginCheckArgs: c.loginCheckArgs,
      loginArgs: c.loginArgs,
      bootstrapLoginArgs: c.bootstrapLoginArgs,
      runtimeEnv: c.runtimeEnv,
      loginMode: c.loginMode,
      source: c.source,
      registryUrl: c.registryUrl,
    })),
  };
}

function connectorDbRow(packId: string, c: PartnerPackConnectorInput) {
  return {
    pack_id: packId,
    connector_key: c.key,
    npm_package: c.npmPackage,
    locked_version: c.lockedVersion,
    min_version: c.minVersion,
    detect_bin: c.detectBin,
    detect_args: c.detectArgs,
    login_check_args: c.loginCheckArgs,
    login_args: c.loginArgs,
    bootstrap_login_args: c.bootstrapLoginArgs,
    runtime_env: c.runtimeEnv,
    login_mode: c.loginMode,
    source: c.source,
    registry_url: c.registryUrl,
  };
}

async function requireActivePartner(admin: any, rawProvider: string) {
  const provider = assertPartnerProvider(rawProvider);
  const { data, error } = await admin
    .from("partners")
    .select("*")
    .eq("provider", provider)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.status !== "active") {
    throw new ApiError(404, "not_found", `active partner not found: ${provider}`);
  }
  return data as {
    provider: string;
    display_name: string;
    status: string;
    allowed_npm_scopes: string[];
  };
}

async function assertPartnerSkillsReady(
  admin: any,
  provider: string,
  skills: PartnerPackSkillInput[],
) {
  if (!skills.length) return;
  const slugs = skills.map((s) => s.slug);
  const { data, error } = await admin
    .from("marketplace_skills")
    .select("id, slug, visibility, partner_provider, status, latest_version")
    .in("slug", slugs);
  if (error) throw error;
  const bySlug = new Map<string, any>((data ?? []).map((r: any) => [r.slug, r]));
  for (const s of skills) {
    const row = bySlug.get(s.slug);
    if (
      !row ||
      row.visibility !== "partner" ||
      row.partner_provider !== provider ||
      row.status !== "published" ||
      !row.latest_version
    ) {
      throw new ApiError(
        400,
        "validation_failed",
        `partner skill is not published under ${provider}: ${s.slug}`,
      );
    }
    if (s.pinnedVersion !== null) {
      const { data: ver, error: vErr } = await admin
        .from("marketplace_skill_versions")
        .select("version, published_at")
        .eq("skill_id", row.id)
        .eq("version", s.pinnedVersion)
        .maybeSingle();
      if (vErr) throw vErr;
      if (!ver?.published_at) {
        throw new ApiError(
          400,
          "validation_failed",
          `partner skill ${s.slug} has no published version ${s.pinnedVersion}`,
        );
      }
    }
  }
}

async function replacePartnerPackChildren(
  admin: any,
  packId: string,
  skills: PartnerPackSkillInput[],
  connectors: PartnerPackConnectorInput[],
) {
  const { error: dsErr } = await admin
    .from("partner_capability_pack_skills")
    .delete()
    .eq("pack_id", packId);
  if (dsErr) throw dsErr;
  const { error: dcErr } = await admin
    .from("partner_capability_pack_connectors")
    .delete()
    .eq("pack_id", packId);
  if (dcErr) throw dcErr;

  if (skills.length) {
    const { error } = await admin.from("partner_capability_pack_skills").insert(
      skills.map((s) => ({
        pack_id: packId,
        skill_slug: s.slug,
        pinned_version: s.pinnedVersion,
      })),
    );
    if (error) throw error;
  }
  if (connectors.length) {
    const { error } = await admin
      .from("partner_capability_pack_connectors")
      .insert(connectors.map((c) => connectorDbRow(packId, c)));
    if (error) throw error;
  }
}

/**
 * Resolve all active partner providers bound to a team's organization.
 * Returns `[]` for non-partner teams.
 */
export async function resolveActivePartnerProvidersForTeam(
  admin: any,
  teamId: string,
): Promise<string[]> {
  const { data: team, error: tErr } = await admin
    .from("teams")
    .select("oid")
    .eq("id", teamId)
    .maybeSingle();
  if (tErr) throw tErr;
  if (!team?.oid) return [];

  const { data: bindings, error: bErr } = await admin
    .from("sso_org_bindings")
    .select("provider")
    .eq("org_id", team.oid);
  if (bErr) throw bErr;
  const boundProviders = [
    ...new Set<string>((bindings ?? []).map((b: any) => String(b.provider))),
  ];
  if (!boundProviders.length) return [];

  const { data: partners, error: pErr } = await admin
    .from("partners")
    .select("provider")
    .in("provider", boundProviders)
    .eq("status", "active");
  if (pErr) throw pErr;
  return (partners ?? []).map((p: any) => String(p.provider)).sort();
}

/**
 * Project all `auto_enable = true` partner capability packs for a team's org.
 * Every team under a bound org receives the partner's packs (§4.3 / §7.3).
 */
export async function resolveTeamPartnerPacks(
  admin: any,
  teamId: string,
): Promise<{
  packs: ProjectedPartnerPack[];
  skillsBySlug: Map<string, ProjectedPartnerSkill>;
  uiTemplatesBySlug: Map<string, ProjectedPartnerUiTemplate>;
}> {
  const providers = await resolveActivePartnerProvidersForTeam(admin, teamId);
  if (!providers.length) {
    return { packs: [], skillsBySlug: new Map(), uiTemplatesBySlug: new Map() };
  }

  const { data: packRows, error: pErr } = await admin
    .from("partner_capability_packs")
    .select("*")
    .in("provider", providers)
    .eq("auto_enable", true)
    .order("slug", { ascending: true });
  if (pErr) throw pErr;
  if (!packRows?.length) {
    return { packs: [], skillsBySlug: new Map(), uiTemplatesBySlug: new Map() };
  }

  const packIds = packRows.map((p: any) => p.id);
  const [skillsRes, connectorsRes] = await Promise.all([
    admin.from("partner_capability_pack_skills").select("*").in("pack_id", packIds),
    admin.from("partner_capability_pack_connectors").select("*").in("pack_id", packIds),
  ]);
  if (skillsRes.error) throw skillsRes.error;
  if (connectorsRes.error) throw connectorsRes.error;

  const packSkillRows: any[] = skillsRes.data ?? [];
  const packConnectorRows: any[] = connectorsRes.data ?? [];

  const skillSlugs = [...new Set<string>(packSkillRows.map((s) => s.skill_slug))];
  const marketBySlug = new Map<string, any>();
  if (skillSlugs.length) {
    const { data: mRows, error: mErr } = await admin
      .from("marketplace_skills")
      .select("*")
      .in("slug", skillSlugs)
      .eq("visibility", "partner")
      .eq("status", "published");
    if (mErr) throw mErr;
    for (const r of mRows ?? []) {
      marketBySlug.set(r.slug, r);
    }
  }

  const skillsBySlug = new Map<string, ProjectedPartnerSkill>();
  const uiTemplatesBySlug = new Map<string, ProjectedPartnerUiTemplate>();
  const packs: ProjectedPartnerPack[] = [];

  for (const row of packRows) {
    const installPolicy = (row.install_policy ?? "org_required") as PartnerInstallPolicy;
    const resolvedSkills: { slug: string; version: number }[] = [];
    for (const s of packSkillRows.filter((x) => x.pack_id === row.id)) {
      const m = marketBySlug.get(s.skill_slug);
      if (!m || m.partner_provider !== row.provider || !m.latest_version) continue;
      const effectiveVersion = s.pinned_version ?? m.latest_version;
      resolvedSkills.push({ slug: s.skill_slug, version: effectiveVersion });
      const prev = skillsBySlug.get(s.skill_slug);
      if (
        !prev ||
        (installPolicy === "org_required" && prev.installPolicy !== "org_required") ||
        effectiveVersion > prev.effectiveVersion
      ) {
        skillsBySlug.set(s.skill_slug, {
          skillRow: m,
          provider: row.provider,
          effectiveVersion,
          installPolicy,
          packSlug: row.slug,
        });
      }
    }
    resolvedSkills.sort((a, b) => a.slug.localeCompare(b.slug));

    const connectors = packConnectorRows
      .filter((c) => c.pack_id === row.id)
      .map(mapPartnerConnector)
      .sort((a, b) => String(a.key).localeCompare(String(b.key)));

    const rawUiTemplates: PartnerPackUiTemplateInput[] = Array.isArray(row.ui_templates)
      ? (row.ui_templates as PartnerPackUiTemplateInput[])
      : [];
    const packUpdatedAt = iso(row.updated_at) ?? iso(row.published_at) ?? new Date().toISOString();
    for (const tpl of rawUiTemplates) {
      if (!tpl?.slug || uiTemplatesBySlug.has(tpl.slug)) continue;
      uiTemplatesBySlug.set(tpl.slug, {
        id: `partner:${row.provider}:${row.id}:${tpl.slug}`,
        teamId,
        slug: tpl.slug,
        name: tpl.name,
        description: tpl.description ?? "",
        inputSchema: tpl.inputSchema ?? {},
        specTemplate: tpl.specTemplate ?? {},
        boundSkillOrApi: tpl.boundSkillOrApi ?? null,
        version: Number(row.revision ?? 1),
        visibility: "org",
        managedByPartner: row.provider,
        packSlug: row.slug,
        updatedAt: packUpdatedAt,
      });
    }

    packs.push({
      id: row.id,
      teamId,
      slug: row.slug,
      displayName: row.display_name,
      summary: row.summary ?? "",
      skills: resolvedSkills,
      connectors,
      installed: installPolicy === "org_required",
      managedByPartner: row.provider,
      installPolicy,
      revision: row.revision,
      uiTemplates: rawUiTemplates,
      knowledgeMounts: (Array.isArray(row.knowledge_mounts) ? row.knowledge_mounts : []).map(
        (m: any) => ({
          ...m,
          mountPath: partnerKnowledgeMountPath(row.provider, m.mountKey),
        }),
      ),
      knowledgeSeeds: Array.isArray(row.knowledge_seeds) ? row.knowledge_seeds : [],
      createdBy: null,
      updatedBy: null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    });
  }

  return { packs, skillsBySlug, uiTemplatesBySlug };
}

/**
 * Format a projected partner skill into the exact response shape returned by
 * `GET /v1/teams/:teamId/skills`.
 */
export function mapProjectedPartnerSkillRow(
  teamId: string,
  proj: ProjectedPartnerSkill,
): Record<string, unknown> {
  const m = proj.skillRow;
  const required = proj.installPolicy === "org_required";
  return {
    id: m.id,
    teamId,
    slug: m.slug,
    displayName: m.display_name,
    ownerActorId: null,
    summary: m.summary ?? "",
    category: m.category,
    whenToUse: m.when_to_use ?? "",
    whenNotToUse: m.when_not_to_use ?? "",
    requires: m.requires ?? null,
    status: "published",
    supersededBy: null,
    latestVersion: proj.effectiveVersion,
    origin: "partner",
    upstreamSlug: m.slug,
    upstreamSubscribed: true,
    upstreamDetachedAt: null,
    managedByPartner: proj.provider,
    installPolicy: proj.installPolicy,
    installed: required,
    installedVersion: required ? proj.effectiveVersion : null,
    installedScope: required ? "global" : null,
    installedWorkspaceId: null,
    hasUpdate: false,
    createdBy: null,
    createdAt: iso(m.created_at),
    updatedAt: iso(m.updated_at),
  };
}

async function assertPartnerKnowledgeBlobsReady(
  statObject: typeof defaultStatSkillObject,
  provider: string,
  mounts: PartnerKnowledgeMountInput[],
  seeds: PartnerKnowledgeSeedInput[],
) {
  const checked = new Map<string, number>();
  for (const m of mounts) checked.set(m.contentHash, m.size);
  for (const s of seeds) checked.set(s.contentHash, s.size);
  for (const [contentHash, size] of checked.entries()) {
    const objectPath = partnerKnowledgeObjectPath(provider, contentHash);
    const stat = await statObject(objectPath);
    if (!stat || stat.size !== size) {
      throw new ApiError(
        422,
        "blob_missing",
        `knowledge bundle blob must be uploaded first: ${contentHash}`,
      );
    }
  }
}

export function makePartnerPacksRepo(host: PartnerPacksHost) {
  const statObject = host.statSkillObject ?? defaultStatSkillObject;

  async function admin() {
    return host.serviceRoleClient("partner catalog");
  }

  return {
    async preparePartnerSkillBlob(provider: string, body: Record<string, unknown> = {}) {
      const a = await admin();
      await requireActivePartner(a, provider);
      const contentHash = String(body.contentHash ?? "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(contentHash)) {
        throw new ApiError(400, "validation_failed", "contentHash must be a sha256 hex digest");
      }
      const size = Number(body.size ?? NaN);
      if (!Number.isFinite(size) || size < 0) {
        throw new ApiError(400, "validation_failed", "size must be a non-negative number");
      }
      const objectPath = marketplaceObjectPath(contentHash);
      const stat = await statObject(objectPath);
      const verified = !!(stat && stat.size === size);
      return { contentHash, size, objectPath, verified, requiresUpload: !verified };
    },

    async preparePartnerKnowledgeBlob(provider: string, body: Record<string, unknown> = {}) {
      const a = await admin();
      const partner = await requireActivePartner(a, provider);
      const contentHash = String(body.contentHash ?? "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(contentHash)) {
        throw new ApiError(400, "validation_failed", "contentHash must be a sha256 hex digest");
      }
      const size = Number(body.size ?? NaN);
      if (!Number.isInteger(size) || size < 1 || size > MAX_KNOWLEDGE_BLOB_BYTES) {
        throw new ApiError(
          400,
          "validation_failed",
          `size must be 1..${MAX_KNOWLEDGE_BLOB_BYTES} bytes`,
        );
      }
      const objectPath = partnerKnowledgeObjectPath(partner.provider, contentHash);
      const stat = await statObject(objectPath);
      const verified = !!(stat && stat.size === size);
      return { contentHash, size, objectPath, verified, requiresUpload: !verified };
    },

    async publishPartnerSkillVersion(
      rawProvider: string,
      rawSlug: string,
      body: Record<string, unknown> = {},
    ) {
      const a = await admin();
      const partner = await requireActivePartner(a, rawProvider);
      const slug = String(rawSlug ?? "").trim();
      if (!SKILL_SLUG_RE.test(slug)) {
        throw new ApiError(400, "validation_failed", "slug must be 2-64 chars of [a-z0-9-]");
      }

      // Enforce all 6 required publish fields (team-skills-registry.md §6).
      const owner = String(body.owner ?? body.publisher ?? "").trim();
      if (!owner) {
        throw new ApiError(400, "validation_failed", "owner (or publisher) is required");
      }
      const summary = String(body.summary ?? "").trim();
      if (!summary || summary.length > 200) {
        throw new ApiError(400, "validation_failed", "summary must be 1-200 characters");
      }
      const category = String(body.category ?? "").trim();
      if (!CATEGORIES.includes(category as (typeof CATEGORIES)[number])) {
        throw new ApiError(
          400,
          "validation_failed",
          `category must be one of: ${CATEGORIES.join(", ")}`,
        );
      }
      const whenToUse = String(body.whenToUse ?? "").trim();
      if (!whenToUse) {
        throw new ApiError(400, "validation_failed", "whenToUse is required");
      }
      const whenNotToUse = String(body.whenNotToUse ?? "").trim();
      if (!whenNotToUse) {
        throw new ApiError(400, "validation_failed", "whenNotToUse is required");
      }
      const changelog = String(body.changelog ?? "").trim();
      if (!changelog) {
        throw new ApiError(400, "validation_failed", "changelog is required");
      }

      const contentHash = String(body.contentHash ?? "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(contentHash)) {
        throw new ApiError(400, "validation_failed", "contentHash must be a sha256 hex digest");
      }
      const size = Number(body.size ?? NaN);
      if (!Number.isFinite(size) || size < 0) {
        throw new ApiError(400, "validation_failed", "size must be a non-negative number");
      }

      const objectPath = marketplaceObjectPath(contentHash);
      const stat = await statObject(objectPath);
      if (!stat || stat.size !== size) {
        throw new ApiError(422, "blob_missing", "package blob must be uploaded first");
      }

      const displayName = String(body.displayName ?? slug).trim() || slug;
      const requires = body.requires !== undefined ? (body.requires ?? null) : null;
      const tags = Array.isArray(body.tags)
        ? body.tags.map((t) => String(t).trim()).filter(Boolean)
        : [];

      const { data: existing, error: eErr } = await a
        .from("marketplace_skills")
        .select("*")
        .eq("slug", slug)
        .maybeSingle();
      if (eErr) throw eErr;

      let skillRow: any;
      if (existing) {
        if (existing.visibility !== "partner" || existing.partner_provider !== partner.provider) {
          throw new ApiError(
            409,
            "conflict",
            `skill slug ${slug} is owned by another namespace`,
          );
        }
        skillRow = existing;
      } else {
        const { data: inserted, error: iErr } = await a
          .from("marketplace_skills")
          .insert({
            slug,
            display_name: displayName,
            publisher: owner,
            summary,
            category,
            when_to_use: whenToUse,
            when_not_to_use: whenNotToUse,
            requires,
            tags,
            status: "published",
            latest_version: 0,
            visibility: "partner",
            partner_provider: partner.provider,
          })
          .select("*")
          .single();
        if (iErr) throw iErr;
        skillRow = inserted;
      }

      const { data: maxRows, error: mErr } = await a
        .from("marketplace_skill_versions")
        .select("version")
        .eq("skill_id", skillRow.id)
        .order("version", { ascending: false })
        .limit(1);
      if (mErr) throw mErr;
      const nextVersion = Math.max(
        (skillRow.latest_version ?? 0) + 1,
        (maxRows?.[0]?.version ?? 0) + 1,
      );
      const now = new Date().toISOString();

      const { data: verRow, error: vErr } = await a
        .from("marketplace_skill_versions")
        .insert({
          skill_id: skillRow.id,
          version: nextVersion,
          content_hash: contentHash,
          size,
          object_path: objectPath,
          changelog,
          summary,
          when_to_use: whenToUse,
          when_not_to_use: whenNotToUse,
          requires,
          published_at: now,
          created_by: `partner:${partner.provider}`,
        })
        .select("*")
        .single();
      if (vErr) throw vErr;

      const { data: updatedSkill, error: uErr } = await a
        .from("marketplace_skills")
        .update({
          display_name: displayName,
          publisher: owner,
          summary,
          category,
          when_to_use: whenToUse,
          when_not_to_use: whenNotToUse,
          requires,
          tags: body.tags !== undefined ? tags : skillRow.tags,
          status: "published",
          latest_version: nextVersion,
          updated_at: now,
        })
        .eq("id", skillRow.id)
        .select("*")
        .single();
      if (uErr) throw uErr;

      return {
        skill: {
          id: updatedSkill.id,
          slug: updatedSkill.slug,
          displayName: updatedSkill.display_name,
          publisher: updatedSkill.publisher,
          summary: updatedSkill.summary,
          category: updatedSkill.category,
          whenToUse: updatedSkill.when_to_use ?? "",
          whenNotToUse: updatedSkill.when_not_to_use ?? "",
          requires: updatedSkill.requires ?? null,
          tags: updatedSkill.tags ?? [],
          status: updatedSkill.status,
          visibility: updatedSkill.visibility,
          partnerProvider: updatedSkill.partner_provider,
          latestVersion: updatedSkill.latest_version,
          createdAt: iso(updatedSkill.created_at),
          updatedAt: iso(updatedSkill.updated_at),
        },
        version: {
          version: verRow.version,
          contentHash: verRow.content_hash,
          size: verRow.size ?? 0,
          objectPath: verRow.object_path,
          changelog: verRow.changelog,
          summary: verRow.summary,
          whenToUse: verRow.when_to_use ?? "",
          whenNotToUse: verRow.when_not_to_use ?? "",
          requires: verRow.requires ?? null,
          publishedAt: iso(verRow.published_at),
          createdBy: verRow.created_by ?? null,
          createdAt: iso(verRow.created_at),
        },
      };
    },

    async getPartnerPack(rawProvider: string, rawSlug: string) {
      const a = await admin();
      const partner = await requireActivePartner(a, rawProvider);
      const slug = assertPartnerPackSlug(rawSlug);
      const { data: pack, error } = await a
        .from("partner_capability_packs")
        .select("*")
        .eq("provider", partner.provider)
        .eq("slug", slug)
        .maybeSingle();
      if (error) throw error;
      if (!pack) {
        throw new ApiError(404, "not_found", `partner pack not found: ${partner.provider}/${slug}`);
      }
      const [skillsRes, connectorsRes, revsRes] = await Promise.all([
        a.from("partner_capability_pack_skills").select("*").eq("pack_id", pack.id),
        a.from("partner_capability_pack_connectors").select("*").eq("pack_id", pack.id),
        a
          .from("partner_capability_pack_revisions")
          .select("revision, changelog, published_at")
          .eq("pack_id", pack.id)
          .order("revision", { ascending: false }),
      ]);
      if (skillsRes.error) throw skillsRes.error;
      if (connectorsRes.error) throw connectorsRes.error;
      if (revsRes.error) throw revsRes.error;
      return mapPartnerPackRecord(
        pack,
        skillsRes.data ?? [],
        connectorsRes.data ?? [],
        revsRes.data ?? [],
      );
    },

    async upsertPartnerPack(
      rawProvider: string,
      rawSlug: string,
      body: Record<string, unknown> = {},
    ) {
      const a = await admin();
      const partner = await requireActivePartner(a, rawProvider);
      const slug = assertPartnerPackSlug(rawSlug);
      const fields = readPartnerPackWrite(body, {
        allowedNpmScopes: partner.allowed_npm_scopes ?? [],
        provider: partner.provider,
      });
      await assertPartnerSkillsReady(a, partner.provider, fields.skills);
      await assertPartnerKnowledgeBlobsReady(
        statObject,
        partner.provider,
        fields.knowledgeMounts,
        fields.knowledgeSeeds,
      );

      const { data: existing, error: eErr } = await a
        .from("partner_capability_packs")
        .select("*")
        .eq("provider", partner.provider)
        .eq("slug", slug)
        .maybeSingle();
      if (eErr) throw eErr;

      const now = new Date().toISOString();
      const nextRevision = existing ? (existing.revision ?? 0) + 1 : 1;
      let packRow: any;
      if (existing) {
        const { data, error } = await a
          .from("partner_capability_packs")
          .update({
            display_name: fields.displayName,
            summary: fields.summary,
            install_policy: fields.installPolicy,
            auto_enable: fields.autoEnable,
            revision: nextRevision,
            ui_templates: fields.uiTemplates,
            knowledge_mounts: fields.knowledgeMounts,
            knowledge_seeds: fields.knowledgeSeeds,
            published_at: now,
            updated_at: now,
          })
          .eq("id", existing.id)
          .select("*")
          .single();
        if (error) throw error;
        packRow = data;
      } else {
        const { data, error } = await a
          .from("partner_capability_packs")
          .insert({
            provider: partner.provider,
            slug,
            display_name: fields.displayName,
            summary: fields.summary,
            install_policy: fields.installPolicy,
            auto_enable: fields.autoEnable,
            revision: 1,
            ui_templates: fields.uiTemplates,
            knowledge_mounts: fields.knowledgeMounts,
            knowledge_seeds: fields.knowledgeSeeds,
            published_at: now,
          })
          .select("*")
          .single();
        if (error) throw error;
        packRow = data;
      }

      await replacePartnerPackChildren(a, packRow.id, fields.skills, fields.connectors);

      const snapshot = buildRevisionSnapshot(packRow, fields.skills, fields.connectors);
      const { error: rErr } = await a.from("partner_capability_pack_revisions").insert({
        pack_id: packRow.id,
        revision: nextRevision,
        snapshot,
        changelog: fields.changelog,
        published_at: now,
      });
      if (rErr) throw rErr;

      return this.getPartnerPack(partner.provider, slug);
    },

    async rollbackPartnerPack(
      rawProvider: string,
      rawSlug: string,
      body: { revision: number; changelog?: string },
    ) {
      const a = await admin();
      const partner = await requireActivePartner(a, rawProvider);
      const slug = assertPartnerPackSlug(rawSlug);
      const targetRev = Number(body.revision);
      if (!Number.isInteger(targetRev) || targetRev < 1) {
        throw new ApiError(400, "validation_failed", "revision must be a positive integer");
      }

      const { data: pack, error: pErr } = await a
        .from("partner_capability_packs")
        .select("*")
        .eq("provider", partner.provider)
        .eq("slug", slug)
        .maybeSingle();
      if (pErr) throw pErr;
      if (!pack) {
        throw new ApiError(404, "not_found", `partner pack not found: ${partner.provider}/${slug}`);
      }

      const { data: revRow, error: rErr } = await a
        .from("partner_capability_pack_revisions")
        .select("*")
        .eq("pack_id", pack.id)
        .eq("revision", targetRev)
        .maybeSingle();
      if (rErr) throw rErr;
      if (!revRow?.snapshot) {
        throw new ApiError(404, "not_found", `revision ${targetRev} not found for ${slug}`);
      }

      // Re-validate the snapshot against current partner allowlists before restoring.
      const restored = readPartnerPackWrite(
        {
          ...revRow.snapshot,
          changelog: body.changelog?.trim() || `rollback to revision ${targetRev}`,
        },
        { allowedNpmScopes: partner.allowed_npm_scopes ?? [], provider: partner.provider },
      );
      await assertPartnerSkillsReady(a, partner.provider, restored.skills);
      await assertPartnerKnowledgeBlobsReady(
        statObject,
        partner.provider,
        restored.knowledgeMounts,
        restored.knowledgeSeeds,
      );

      const now = new Date().toISOString();
      const nextRevision = (pack.revision ?? 0) + 1;
      const { data: updated, error: uErr } = await a
        .from("partner_capability_packs")
        .update({
          display_name: restored.displayName,
          summary: restored.summary,
          install_policy: restored.installPolicy,
          auto_enable: restored.autoEnable,
          revision: nextRevision,
          ui_templates: restored.uiTemplates,
          knowledge_mounts: restored.knowledgeMounts,
          knowledge_seeds: restored.knowledgeSeeds,
          published_at: now,
          updated_at: now,
        })
        .eq("id", pack.id)
        .select("*")
        .single();
      if (uErr) throw uErr;

      await replacePartnerPackChildren(a, pack.id, restored.skills, restored.connectors);

      const snapshot = buildRevisionSnapshot(updated, restored.skills, restored.connectors);
      const { error: iErr } = await a.from("partner_capability_pack_revisions").insert({
        pack_id: pack.id,
        revision: nextRevision,
        snapshot,
        changelog: restored.changelog,
        published_at: now,
      });
      if (iErr) throw iErr;

      return this.getPartnerPack(partner.provider, slug);
    },
  };
}
