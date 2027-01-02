/**
 * Team documents — read-only browse for clients with no sync engine.
 *
 * The desktop reads `documents/` and `knowledge/` from the files the amuxd
 * daemon pulled into `~/.amuxd/teams/<id>/shared/team-sync/`. A phone has no
 * daemon and no folder, so it reads the same rows `/sync/manifest` serves and
 * fetches bytes through the same signed URL `/sync/download` hands out.
 *
 * The access rules are the sync path's, not a second copy of them:
 *
 * - The caller must have an actor in the team (caller token, RLS).
 * - `aclViewFor` decides what the caller may see. A denied prefix is filtered
 *   out of the list and a denied path answers 404, never 403: the deny list
 *   exists to keep folder names from the people it excludes, so a refusal that
 *   confirms the path would hand that over (same reasoning as `/sync/download`).
 * - A read on restricted ground is written to `amuxc_access_log`.
 *
 * `amuxc_files` and `amuxc_blobs` carry no member policy, so both reads use the
 * service role once the checks above have run — the shape `/sync/*` has.
 *
 * Content is NOT decoded here. Knowledge has been uploaded as plaintext since
 * ADR-0008, but a blob written before that still carries the AMXC envelope and
 * needs a team key this server does not hold. The client sniffs the bytes it
 * downloads and says so instead of showing ciphertext.
 */

import { createHash } from "node:crypto";
import { ApiError } from "../http-utils.js";
import {
  extractPartnerZipEntry,
  getCachedPartnerZipEntries,
  parsePartnerKnowledgeDocPath,
} from "../partner-knowledge-zip.js";
import {
  aclViewFor as defaultAclViewFor,
  isDenied,
  matchPrefix,
  recordAccess as defaultRecordAccess,
  type AclView,
} from "../sync-acl.js";
import { validateSyncPath } from "../sync-path.js";
import {
  blobStorageFor,
  getTeamBlobStorage,
  SKILLS_BUCKET,
  type BlobStorage,
} from "../team-blob-storage.js";
import { partnerKnowledgeObjectPath } from "../validation/marketplace-paths.js";
import {
  resolveTeamPartnerPacks as defaultResolveTeamPartnerPacks,
  type ProjectedPartnerPack,
} from "./partner-packs.js";

export const TEAM_DOCUMENT_ROOTS = ["documents", "knowledge"] as const;
export type TeamDocumentRoot = (typeof TEAM_DOCUMENT_ROOTS)[number];

/**
 * Most rows one list returns. A phone browses folders; it does not mirror the
 * vault. Past this the response says `truncated` and the client says so,
 * rather than paging a whole knowledge base onto a phone.
 */
export const TEAM_DOCUMENTS_LIST_LIMIT = 5000;

/** Same lifetime `/sync/download` gives its URLs. */
export const TEAM_DOCUMENT_DOWNLOAD_TTL_SEC = 900;

export type TeamDocumentItem = {
  path: string;
  size: number;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
};

interface TeamDocumentsHost {
  /** Service-role client factory; RLS bypassed. `what` is for the error text. */
  serviceRoleClient: (what: string) => Promise<any>;
  /** Resolves the bearer caller's actor in this team, or null. */
  resolveCallerActorForTeam: (teamId: string) => Promise<{ id: string } | null>;
  /** Tests only. Production uses the sync path's own implementations. */
  aclViewFor?: (teamId: string, actorId: string) => Promise<AclView>;
  recordAccess?: typeof defaultRecordAccess;
  storage?: () => BlobStorage;
  /** Tests only. Production resolves partner packs via `resolveTeamPartnerPacks`. */
  resolvePartnerPacks?: (
    admin: any,
    teamId: string,
  ) => Promise<{ packs: ProjectedPartnerPack[] }>;
  /** Tests only. Production uses `blobStorageFor(SKILLS_BUCKET)` for partner zips. */
  skillsStorage?: () => BlobStorage;
}

export function parseDocumentRoot(value: unknown): TeamDocumentRoot {
  const root = String(value ?? "documents").trim() || "documents";
  if (!(TEAM_DOCUMENT_ROOTS as readonly string[]).includes(root)) {
    throw new ApiError(400, "validation_failed", "root must be documents or knowledge");
  }
  return root as TeamDocumentRoot;
}

/** LIKE treats `%` and `_` as wildcards; a prefix carrying one is filtered in process only. */
function likeSafe(prefix: string): boolean {
  return !/[%_\\]/.test(prefix);
}

export function makeTeamDocumentsRepo(host: TeamDocumentsHost) {
  const aclViewFor = host.aclViewFor ?? ((teamId: string, actorId: string) => defaultAclViewFor(teamId, actorId));
  const recordAccess = host.recordAccess ?? defaultRecordAccess;
  const storage = host.storage ?? getTeamBlobStorage;
  const resolvePartnerPacks = host.resolvePartnerPacks ?? defaultResolveTeamPartnerPacks;
  const skillsStorage = host.skillsStorage ?? (() => blobStorageFor(SKILLS_BUCKET));

  async function requireActor(teamId: string): Promise<string> {
    const actor = await host.resolveCallerActorForTeam(teamId);
    if (!actor?.id) throw new ApiError(403, "forbidden", "not a member of this team");
    return actor.id;
  }

  async function projectPartnerKnowledgeItems(
    admin: any,
    teamId: string,
    view: AclView,
  ): Promise<TeamDocumentItem[]> {
    let packs: ProjectedPartnerPack[] = [];
    try {
      const resolved = await resolvePartnerPacks(admin, teamId);
      packs = resolved.packs ?? [];
    } catch {
      return [];
    }
    if (!packs.length) return [];

    const skills = skillsStorage();
    const out: TeamDocumentItem[] = [];
    const seenMountIds = new Set<string>();

    for (const pack of packs) {
      const provider = pack.managedByPartner?.trim();
      if (!provider) continue;
      for (const mount of pack.knowledgeMounts ?? []) {
        const mountKey = mount.mountKey?.trim();
        const contentHash = mount.contentHash?.trim().toLowerCase();
        if (!mountKey || !contentHash) continue;
        const objectPath = partnerKnowledgeObjectPath(provider, contentHash);

        const mountId = `${provider}/${mountKey}`;
        if (seenMountIds.has(mountId)) continue;
        seenMountIds.add(mountId);

        let entries: { relPath: string; size: number }[] = [];
        try {
          entries = await getCachedPartnerZipEntries(
            `${objectPath}:${contentHash}`,
            () => skills.readBytes(objectPath),
          );
        } catch {
          continue;
        }
        for (const entry of entries) {
          const docPath = `knowledge/_partner/${provider}/${mountKey}/${entry.relPath}`;
          if (isDenied(docPath, view)) continue;
          out.push({
            path: docPath,
            size: entry.size,
            version: Number(pack.revision ?? 1),
            updatedAt: pack.updatedAt ?? null,
            updatedBy: null,
          });
        }
      }
    }
    return out;
  }

  async function downloadPartnerKnowledgeDoc(
    admin: any,
    teamId: string,
    path: string,
    target: { provider: string; mountKey: string; relPath: string },
  ) {
    const { packs } = await resolvePartnerPacks(admin, teamId);
    let matchedPack: ProjectedPartnerPack | null = null;
    let matchedMount: ProjectedPartnerPack["knowledgeMounts"][number] | null = null;
    for (const pack of packs ?? []) {
      if (pack.managedByPartner?.trim() !== target.provider) continue;
      const mount = (pack.knowledgeMounts ?? []).find(
        (m) => m.mountKey?.trim() === target.mountKey,
      );
      if (mount) {
        matchedPack = pack;
        matchedMount = mount;
        break;
      }
    }
    if (!matchedPack || !matchedMount?.contentHash) {
      throw new ApiError(404, "not_found", "document not found");
    }

    const skills = skillsStorage();
    const contentHash = matchedMount.contentHash.trim().toLowerCase();
    const objectPath = partnerKnowledgeObjectPath(target.provider, contentHash);
    const entryHash = createHash("sha256").update(target.relPath).digest("hex");
    const cacheKey = `partner-knowledge-files/${target.provider}/${contentHash}/${entryHash}`;

    let size: number;
    const cached = await skills.stat(cacheKey);
    if (cached) {
      size = cached.size;
    } else {
      const zipBytes = await skills.readBytes(objectPath);
      if (!zipBytes) {
        throw new ApiError(404, "not_found", "document content is not available yet");
      }
      const fileBytes = await extractPartnerZipEntry(zipBytes, target.relPath);
      if (!fileBytes) {
        throw new ApiError(404, "not_found", "document not found");
      }
      if (!skills.writeBytes) {
        throw new ApiError(500, "storage_unavailable", "blob storage does not support writeBytes");
      }
      await skills.writeBytes(cacheKey, fileBytes);
      size = fileBytes.length;
    }

    const downloadUrl = await skills.createDownloadUrl(cacheKey, TEAM_DOCUMENT_DOWNLOAD_TTL_SEC);
    return {
      path,
      size,
      version: Number(matchedPack.revision ?? 1),
      updatedAt: matchedPack.updatedAt ?? null,
      downloadUrl,
      ttlSec: TEAM_DOCUMENT_DOWNLOAD_TTL_SEC,
    };
  }

  return {
    async listTeamDocuments(teamId: string, rootParam: unknown) {
      const root = parseDocumentRoot(rootParam);
      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const admin = await host.serviceRoleClient("list team documents");

      let query = admin
        .from("amuxc_files")
        .select("path, current_version, size, updated_at, updated_by")
        .eq("team_id", teamId)
        .eq("deleted", false)
        .like("path", `${root}/%`);
      // The SQL filter keeps a restricted folder's rows off the wire; the
      // in-process `isDenied` below is the authority either way.
      for (const prefix of view.denied) {
        if (likeSafe(prefix)) query = query.not("path", "like", `${prefix}%`);
      }
      const { data, error } = await query
        .order("path", { ascending: true })
        .limit(TEAM_DOCUMENTS_LIST_LIMIT + 1);
      if (error) throw error;

      const rows = (data ?? []).filter((row: any) => !isDenied(String(row.path), view));
      const baseItems: TeamDocumentItem[] = rows.map((row: any) => ({
        path: String(row.path),
        size: Number(row.size ?? 0),
        version: Number(row.current_version ?? 0),
        updatedAt: row.updated_at ?? null,
        updatedBy: row.updated_by ?? null,
      }));

      let merged = baseItems;
      if (root === "knowledge") {
        const partnerItems = await projectPartnerKnowledgeItems(admin, teamId, view);
        if (partnerItems.length > 0) {
          const seenPaths = new Set(baseItems.map((i) => i.path));
          const combined = [...baseItems];
          for (const item of partnerItems) {
            if (!seenPaths.has(item.path)) {
              seenPaths.add(item.path);
              combined.push(item);
            }
          }
          combined.sort((a, b) => a.path.localeCompare(b.path));
          merged = combined;
        }
      }

      const truncated = merged.length > TEAM_DOCUMENTS_LIST_LIMIT;
      const items = merged.slice(0, TEAM_DOCUMENTS_LIST_LIMIT);
      return { root, items, truncated };
    },

    async getTeamDocumentDownload(teamId: string, pathParam: unknown) {
      const path = String(pathParam ?? "");
      const valid = validateSyncPath(path);
      if (!valid.ok) throw new ApiError(400, "validation_failed", valid.message);

      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const restrictedPrefix = matchPrefix(path, view.allPrefixes);
      const denied = isDenied(path, view);
      if (restrictedPrefix) {
        await recordAccess({
          teamId,
          actorId,
          pathPrefix: restrictedPrefix,
          path,
          action: "download",
          allowed: !denied,
        });
      }
      if (denied) throw new ApiError(404, "not_found", "document not found");

      const admin = await host.serviceRoleClient("read a team document");
      const partnerTarget = parsePartnerKnowledgeDocPath(path);
      if (partnerTarget) {
        return downloadPartnerKnowledgeDoc(admin, teamId, path, partnerTarget);
      }
      const { data: file, error: fileErr } = await admin
        .from("amuxc_files")
        .select("content_hash, size, current_version, updated_at")
        .eq("team_id", teamId)
        .eq("path", path)
        .eq("deleted", false)
        .maybeSingle();
      if (fileErr) throw fileErr;
      if (!file?.content_hash) throw new ApiError(404, "not_found", "document not found");

      const { data: blob, error: blobErr } = await admin
        .from("amuxc_blobs")
        .select("oss_key, size, verified")
        .eq("team_id", teamId)
        .eq("content_hash", file.content_hash)
        .maybeSingle();
      if (blobErr) throw blobErr;
      if (!blob?.oss_key || !blob.verified) {
        throw new ApiError(404, "not_found", "document content is not available yet");
      }

      const downloadUrl = await storage().createDownloadUrl(blob.oss_key, TEAM_DOCUMENT_DOWNLOAD_TTL_SEC);
      return {
        path,
        size: Number(blob.size ?? file.size ?? 0),
        version: Number(file.current_version ?? 0),
        updatedAt: file.updated_at ?? null,
        downloadUrl,
        ttlSec: TEAM_DOCUMENT_DOWNLOAD_TTL_SEC,
      };
    },
  };
}
