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

import { ApiError } from "../http-utils.js";
import {
  aclViewFor as defaultAclViewFor,
  isDenied,
  matchPrefix,
  recordAccess as defaultRecordAccess,
  type AclView,
} from "../sync-acl.js";
import { validateSyncPath } from "../sync-path.js";
import { getTeamBlobStorage, type BlobStorage } from "../team-blob-storage.js";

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

  async function requireActor(teamId: string): Promise<string> {
    const actor = await host.resolveCallerActorForTeam(teamId);
    if (!actor?.id) throw new ApiError(403, "forbidden", "not a member of this team");
    return actor.id;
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
      const truncated = rows.length > TEAM_DOCUMENTS_LIST_LIMIT;
      const items: TeamDocumentItem[] = rows.slice(0, TEAM_DOCUMENTS_LIST_LIMIT).map((row: any) => ({
        path: String(row.path),
        size: Number(row.size ?? 0),
        version: Number(row.current_version ?? 0),
        updatedAt: row.updated_at ?? null,
        updatedBy: row.updated_by ?? null,
      }));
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
