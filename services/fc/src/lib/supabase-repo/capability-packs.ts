/**
 * Team capability packs — catalog in Cloud API, install intent per member.
 *
 * The CLI binary itself is not here. A member's daemon installs the locked
 * npm package into its own cache and puts that bin on the agent PATH.
 * Credentials stay in the external CLI's own files.
 */

import { ApiError } from "../http-utils.js";
import {
  deriveLoginMode,
  readCapabilityPackWrite,
  type CapabilityPackConnectorInput,
  type CapabilityPackSkillInput,
} from "../validation/capability-pack.js";
import {
  resolveTeamPartnerPacks,
  type ProjectedPartnerPack,
} from "./partner-packs.js";
import { partnerKnowledgeObjectPath } from "../validation/marketplace-paths.js";
import { partnerKnowledgeMountPath } from "../validation/partner-packs.js";

type Caller = { id: string } | null;

interface Host {
  supabase: {
    from: (table: string) => any;
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: any }>;
  };
  serviceRoleClient?: (what: string) => Promise<any>;
  resolveCallerActorForTeam: (teamId: string) => Promise<Caller>;
}

async function requireMember(host: Host, teamId: string): Promise<string> {
  const actor = await host.resolveCallerActorForTeam(teamId);
  if (!actor?.id) throw new ApiError(403, "forbidden", "not a member of this team");
  return actor.id;
}

async function requireAdmin(host: Host, teamId: string): Promise<string> {
  const actorId = await requireMember(host, teamId);
  const { data, error } = await host.supabase.rpc("current_team_role", {
    target_team_id: teamId,
  });
  if (error) throw error;
  if (data !== "owner" && data !== "admin") {
    throw new ApiError(403, "forbidden", "team owner or admin access required");
  }
  return actorId;
}

function mapConnector(row: any): Record<string, unknown> {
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
    loginMode: row.login_mode ?? deriveLoginMode(row.login_check_args ?? [], row.login_args ?? []),
    source: row.source,
    registryUrl: row.registry_url ?? null,
  };
}

function mapPack(
  row: any,
  skills: any[],
  connectors: any[],
  installed: boolean,
): Record<string, unknown> {
  return {
    id: row.id,
    teamId: row.team_id,
    slug: row.slug,
    displayName: row.display_name,
    summary: row.summary ?? "",
    skills: skills
      .filter((s) => s.pack_id === row.id)
      .map((s) => ({ slug: s.skill_slug, version: s.skill_version }))
      .sort((a, b) => a.slug.localeCompare(b.slug)),
    connectors: connectors
      .filter((c) => c.pack_id === row.id)
      .map(mapConnector)
      .sort((a, b) => String(a.key).localeCompare(String(b.key))),
    installed,
    managedByPartner: null,
    installPolicy: "opt_in",
    revision: null,
    createdBy: row.created_by ?? null,
    updatedBy: row.updated_by ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

async function loadProjectedPartnerPacks(
  host: Host,
  teamId: string,
): Promise<ProjectedPartnerPack[]> {
  if (!host.serviceRoleClient) return [];
  const admin = await host.serviceRoleClient("project partner capability packs");
  const { packs } = await resolveTeamPartnerPacks(admin, teamId);
  return packs;
}

async function loadChildren(supabase: Host["supabase"], packIds: string[]) {
  if (!packIds.length) return { skills: [], connectors: [] };
  const [skills, connectors] = await Promise.all([
    supabase.from("team_capability_pack_skills").select("*").in("pack_id", packIds),
    supabase.from("team_capability_pack_connectors").select("*").in("pack_id", packIds),
  ]);
  if (skills.error) throw skills.error;
  if (connectors.error) throw connectors.error;
  return { skills: skills.data ?? [], connectors: connectors.data ?? [] };
}

async function assertSkillsExist(
  supabase: Host["supabase"],
  teamId: string,
  skills: CapabilityPackSkillInput[],
) {
  for (const skill of skills) {
    const { data, error } = await supabase
      .from("team_skills")
      .select("id")
      .eq("team_id", teamId)
      .eq("slug", skill.slug)
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      throw new ApiError(400, "validation_failed", `skill is not in the team registry: ${skill.slug}`);
    }
    const version = await supabase
      .from("team_skill_versions")
      .select("version")
      .eq("skill_id", data.id)
      .eq("version", skill.version)
      .maybeSingle();
    if (version.error) throw version.error;
    if (!version.data) {
      throw new ApiError(
        400,
        "validation_failed",
        `skill ${skill.slug} has no version ${skill.version}`,
      );
    }
  }
}

function skillRow(skill: CapabilityPackSkillInput) {
  return { skill_slug: skill.slug, skill_version: skill.version };
}

function connectorRow(connector: CapabilityPackConnectorInput) {
  return {
    connector_key: connector.key,
    npm_package: connector.npmPackage,
    locked_version: connector.lockedVersion,
    detect_bin: connector.detectBin,
    detect_args: connector.detectArgs,
    min_version: connector.minVersion,
    login_check_args: connector.loginCheckArgs,
    login_args: connector.loginArgs,
    login_mode: connector.loginMode,
    source: connector.source,
    registry_url: connector.registryUrl,
  };
}

/** Children of a pack that was just created. An edit goes through the RPC. */
async function insertChildren(
  supabase: Host["supabase"],
  packId: string,
  skills: CapabilityPackSkillInput[],
  connectors: CapabilityPackConnectorInput[],
) {
  if (skills.length) {
    const inserted = await supabase
      .from("team_capability_pack_skills")
      .insert(skills.map((skill) => ({ pack_id: packId, ...skillRow(skill) })));
    if (inserted.error) throw inserted.error;
  }
  if (connectors.length) {
    const inserted = await supabase
      .from("team_capability_pack_connectors")
      .insert(connectors.map((connector) => ({ pack_id: packId, ...connectorRow(connector) })));
    if (inserted.error) throw inserted.error;
  }
}

async function loadOne(host: Host, teamId: string, slug: string, callerId: string | null) {
  const { data, error } = await host.supabase
    .from("team_capability_packs")
    .select("*")
    .eq("team_id", teamId)
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ApiError(404, "not_found", `capability pack not found: ${slug}`);
  const children = await loadChildren(host.supabase, [data.id]);
  let installed = false;
  if (callerId) {
    const row = await host.supabase
      .from("team_capability_pack_installs")
      .select("id")
      .eq("actor_id", callerId)
      .eq("pack_id", data.id)
      .maybeSingle();
    if (row.error) throw row.error;
    installed = Boolean(row.data);
  }
  return mapPack(data, children.skills, children.connectors, installed);
}

export function makeCapabilityPacksRepo(host: Host) {
  return {
    async listTeamCapabilityPacks(teamId: string) {
      const callerId = (await host.resolveCallerActorForTeam(teamId))?.id ?? null;
      const { data, error } = await host.supabase
        .from("team_capability_packs")
        .select("*")
        .eq("team_id", teamId)
        .order("slug", { ascending: true });
      if (error) throw error;
      const rows = data ?? [];
      const children = await loadChildren(
        host.supabase,
        rows.map((row: any) => row.id),
      );
      let installed = new Set<string>();
      if (callerId && rows.length) {
        const installs = await host.supabase
          .from("team_capability_pack_installs")
          .select("pack_id")
          .eq("actor_id", callerId);
        if (installs.error) throw installs.error;
        installed = new Set((installs.data ?? []).map((row: any) => row.pack_id));
      }
      const teamPacks = rows.map((row: any) =>
        mapPack(row, children.skills, children.connectors, installed.has(row.id)),
      );
      const partnerPacks = callerId ? await loadProjectedPartnerPacks(host, teamId) : [];
      if (!partnerPacks.length) return teamPacks;
      const partnerSlugs = new Set(partnerPacks.map((p) => p.slug));
      const merged = [
        ...teamPacks.filter((p) => !partnerSlugs.has(String(p.slug))),
        ...partnerPacks,
      ];
      return merged.sort((a, b) => String(a.slug).localeCompare(String(b.slug)));
    },

    async getTeamCapabilityPack(teamId: string, slug: string) {
      const callerId = (await host.resolveCallerActorForTeam(teamId))?.id ?? null;
      if (callerId) {
        const partnerPacks = await loadProjectedPartnerPacks(host, teamId);
        const match = partnerPacks.find((p) => p.slug === slug);
        if (match) return match;
      }
      return loadOne(host, teamId, slug, callerId);
    },

    async createTeamCapabilityPack(teamId: string, body: Record<string, unknown> = {}) {
      const actorId = await requireAdmin(host, teamId);
      const fields = readCapabilityPackWrite(body, { partial: false });
      const partnerPacks = await loadProjectedPartnerPacks(host, teamId);
      if (partnerPacks.some((p) => p.slug === fields.slug)) {
        throw new ApiError(
          409,
          "conflict",
          `capability pack ${fields.slug} is managed by a partner`,
        );
      }
      await assertSkillsExist(host.supabase, teamId, fields.skills ?? []);
      const { data, error } = await host.supabase
        .from("team_capability_packs")
        .insert({
          team_id: teamId,
          slug: fields.slug,
          display_name: fields.displayName,
          summary: fields.summary ?? "",
          created_by: actorId,
          updated_by: actorId,
        })
        .select()
        .single();
      if (error) {
        if (error.code === "23505") {
          throw new ApiError(409, "conflict", `a capability pack named ${fields.slug} already exists`);
        }
        throw error;
      }
      try {
        await insertChildren(host.supabase, data.id, fields.skills ?? [], fields.connectors ?? []);
      } catch (err) {
        await host.supabase.from("team_capability_packs").delete().eq("id", data.id);
        throw err;
      }
      return loadOne(host, teamId, data.slug, actorId);
    },

    async updateTeamCapabilityPack(teamId: string, slug: string, patch: Record<string, unknown> = {}) {
      const actorId = await requireAdmin(host, teamId);
      const partnerPacks = await loadProjectedPartnerPacks(host, teamId);
      if (partnerPacks.some((p) => p.slug === slug)) {
        throw new ApiError(
          403,
          "forbidden",
          `capability pack ${slug} is managed by a partner and cannot be modified`,
        );
      }
      const existing = await host.supabase
        .from("team_capability_packs")
        .select("*")
        .eq("team_id", teamId)
        .eq("slug", slug)
        .maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) throw new ApiError(404, "not_found", `capability pack not found: ${slug}`);
      const fields = readCapabilityPackWrite(patch, { partial: true });
      if (fields.skills) await assertSkillsExist(host.supabase, teamId, fields.skills);
      // One transaction in the database: replacing the children as separate
      // requests lost them whenever the insert after the delete failed.
      const { data, error } = await host.supabase.rpc("update_team_capability_pack", {
        p_pack_id: existing.data.id,
        p_updated_by: actorId,
        p_display_name: fields.displayName ?? null,
        p_summary: fields.summary ?? null,
        p_skills: fields.skills ? fields.skills.map(skillRow) : null,
        p_connectors: fields.connectors ? fields.connectors.map(connectorRow) : null,
      });
      if (error) throw error;
      if (data !== true) throw new ApiError(403, "forbidden", "team owner or admin access required");
      return loadOne(host, teamId, existing.data.slug, actorId);
    },

    async deleteTeamCapabilityPack(teamId: string, slug: string) {
      await requireAdmin(host, teamId);
      const partnerPacks = await loadProjectedPartnerPacks(host, teamId);
      if (partnerPacks.some((p) => p.slug === slug)) {
        throw new ApiError(
          403,
          "forbidden",
          `capability pack ${slug} is managed by a partner and cannot be deleted`,
        );
      }
      const existing = await host.supabase
        .from("team_capability_packs")
        .select("id")
        .eq("team_id", teamId)
        .eq("slug", slug)
        .maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) throw new ApiError(404, "not_found", `capability pack not found: ${slug}`);
      const { data, error } = await host.supabase
        .from("team_capability_packs")
        .delete()
        .eq("id", existing.data.id)
        .select("id");
      if (error) throw error;
      if (!data?.length) throw new ApiError(403, "forbidden", "team owner or admin access required");
    },

    async installTeamCapabilityPack(teamId: string, slug: string) {
      const actorId = await requireMember(host, teamId);
      const existing = await host.supabase
        .from("team_capability_packs")
        .select("id, slug")
        .eq("team_id", teamId)
        .eq("slug", slug)
        .maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) throw new ApiError(404, "not_found", `capability pack not found: ${slug}`);
      const { data, error } = await host.supabase
        .from("team_capability_pack_installs")
        .upsert(
          { team_id: teamId, actor_id: actorId, pack_id: existing.data.id },
          { onConflict: "actor_id,pack_id" },
        )
        .select()
        .single();
      if (error) throw error;
      return {
        id: data.id,
        teamId: data.team_id,
        actorId: data.actor_id,
        packId: data.pack_id,
        slug: existing.data.slug,
        installedAt: data.installed_at ?? null,
      };
    },

    async uninstallTeamCapabilityPack(teamId: string, slug: string) {
      const actorId = await requireMember(host, teamId);
      const existing = await host.supabase
        .from("team_capability_packs")
        .select("id")
        .eq("team_id", teamId)
        .eq("slug", slug)
        .maybeSingle();
      if (existing.error) throw existing.error;
      if (!existing.data) throw new ApiError(404, "not_found", `capability pack not found: ${slug}`);
      const { error } = await host.supabase
        .from("team_capability_pack_installs")
        .delete()
        .eq("actor_id", actorId)
        .eq("pack_id", existing.data.id);
      if (error) throw error;
    },

    async getPartnerKnowledgeMountDownload(
      teamId: string,
      packSlug: string,
      mountKey: string,
    ) {
      await requireMember(host, teamId);
      const packs = await loadProjectedPartnerPacks(host, teamId);
      const pack = packs.find((p) => p.slug === packSlug);
      if (!pack) {
        throw new ApiError(404, "not_found", `partner capability pack not found: ${packSlug}`);
      }
      const mount = (pack.knowledgeMounts as any[]).find((m) => m?.mountKey === mountKey);
      if (!mount) {
        throw new ApiError(
          404,
          "not_found",
          `knowledge mount not found: ${packSlug}/${mountKey}`,
        );
      }
      return {
        provider: pack.managedByPartner,
        packSlug: pack.slug,
        mountKey: String(mount.mountKey),
        mountPath:
          typeof mount.mountPath === "string"
            ? mount.mountPath
            : partnerKnowledgeMountPath(pack.managedByPartner, String(mount.mountKey)),
        contentHash: String(mount.contentHash),
        size: Number(mount.size ?? 0),
        objectPath: partnerKnowledgeObjectPath(pack.managedByPartner, String(mount.contentHash)),
      };
    },

    async getPartnerKnowledgeSeedDownload(
      teamId: string,
      packSlug: string,
      seedKey: string,
    ) {
      await requireMember(host, teamId);
      const packs = await loadProjectedPartnerPacks(host, teamId);
      const pack = packs.find((p) => p.slug === packSlug);
      if (!pack) {
        throw new ApiError(404, "not_found", `partner capability pack not found: ${packSlug}`);
      }
      const seed = (pack.knowledgeSeeds as any[]).find((s) => s?.seedKey === seedKey);
      if (!seed) {
        throw new ApiError(
          404,
          "not_found",
          `knowledge seed not found: ${packSlug}/${seedKey}`,
        );
      }
      return {
        provider: pack.managedByPartner,
        packSlug: pack.slug,
        seedKey: String(seed.seedKey),
        targetPrefix: String(seed.targetPrefix),
        contentHash: String(seed.contentHash),
        size: Number(seed.size ?? 0),
        objectPath: partnerKnowledgeObjectPath(pack.managedByPartner, String(seed.contentHash)),
      };
    },

    async listAppliedKnowledgeSeeds(teamId: string) {
      await requireMember(host, teamId);
      const { data, error } = await host.supabase
        .from("team_applied_knowledge_seeds")
        .select("*")
        .eq("team_id", teamId)
        .order("applied_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map((r: any) => ({
        teamId: r.team_id,
        provider: r.provider,
        packSlug: r.pack_slug,
        seedKey: r.seed_key,
        contentHash: r.content_hash,
        appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
      }));
    },

    async ackAppliedKnowledgeSeed(
      teamId: string,
      packSlug: string,
      seedKey: string,
      body: Record<string, unknown> = {},
    ) {
      await requireMember(host, teamId);
      const packs = await loadProjectedPartnerPacks(host, teamId);
      const pack = packs.find((p) => p.slug === packSlug);
      if (!pack) {
        throw new ApiError(404, "not_found", `partner capability pack not found: ${packSlug}`);
      }
      const seed = (pack.knowledgeSeeds as any[]).find((s) => s?.seedKey === seedKey);
      if (!seed) {
        throw new ApiError(
          404,
          "not_found",
          `knowledge seed not found: ${packSlug}/${seedKey}`,
        );
      }
      const contentHash =
        typeof body.contentHash === "string" && /^[a-f0-9]{64}$/i.test(body.contentHash.trim())
          ? body.contentHash.trim().toLowerCase()
          : String(seed.contentHash);

      const { data: existing, error: eErr } = await host.supabase
        .from("team_applied_knowledge_seeds")
        .select("*")
        .eq("team_id", teamId)
        .eq("provider", pack.managedByPartner)
        .eq("seed_key", seedKey)
        .maybeSingle();
      if (eErr) throw eErr;
      if (existing) {
        return {
          teamId: existing.team_id,
          provider: existing.provider,
          packSlug: existing.pack_slug,
          seedKey: existing.seed_key,
          contentHash: existing.content_hash,
          appliedAt: existing.applied_at ? new Date(existing.applied_at).toISOString() : null,
        };
      }

      const now = new Date().toISOString();
      const { data, error } = await host.supabase
        .from("team_applied_knowledge_seeds")
        .insert({
          team_id: teamId,
          provider: pack.managedByPartner,
          pack_slug: pack.slug,
          seed_key: seedKey,
          content_hash: contentHash,
          applied_at: now,
        })
        .select("*")
        .single();
      if (error) throw error;
      return {
        teamId: data.team_id,
        provider: data.provider,
        packSlug: data.pack_slug,
        seedKey: data.seed_key,
        contentHash: data.content_hash,
        appliedAt: data.applied_at ? new Date(data.applied_at).toISOString() : now,
      };
    },
  };
}
