/**
 * 资料库 recycle bin.
 *
 * Deleting a documents/ file still tombstones it for sync. The tombstone now
 * also writes `amuxc_document_trash`, which keeps the last live hash so the
 * file can come back. knowledge/ is unchanged.
 *
 * ACL is the sync path's: a denied original path is absent from the list and
 * answers 404 on restore or purge. Restore and purge also require write.
 */

import { ApiError } from "../http-utils.js";
import {
  aclViewFor as defaultAclViewFor,
  isDenied,
  isWriteDenied,
  type AclView,
} from "../sync-acl.js";
import { validateSyncPath } from "../sync-path.js";
import { chunkedIn } from "./shared.js";
import {
  groupTrashItems,
  isDocumentsFolderPrefix,
  isDocumentsPath,
  restoreDestination,
  type TrashFileRow,
} from "../document-trash.js";
import { pushDeps } from "../push-deps.js";
import { syncTopic } from "../mqtt-topics.js";

const LIST_LIMIT = 5000;

interface DocumentTrashHost {
  serviceRoleClient: (what: string) => Promise<any>;
  resolveCallerActorForTeam: (teamId: string) => Promise<{ id: string } | null>;
  aclViewFor?: (teamId: string, actorId: string) => Promise<AclView>;
  now?: () => Date;
}

function asTrashRow(row: any): TrashFileRow {
  return {
    id: String(row.id),
    originalPath: String(row.original_path),
    size: Number(row.size ?? 0),
    deletedAt: String(row.deleted_at),
    deletedBy: row.deleted_by ?? null,
    expiresAt: String(row.expires_at),
  };
}

async function publishHint(teamId: string, changeSeq: number): Promise<void> {
  if (!Number.isFinite(changeSeq) || changeSeq <= 0) return;
  try {
    const mqtt = pushDeps().mqtt;
    if (!mqtt) return;
    await mqtt.publish(
      syncTopic(teamId, "knowledge"),
      JSON.stringify({ v: 1, changeSeq, originNodeId: null, at: new Date().toISOString() }),
      { qos: 1, retain: false },
    );
  } catch {
    // Hints are best-effort; the daemon's timer still pulls.
  }
}

export function makeDocumentTrashRepo(host: DocumentTrashHost) {
  const aclViewFor = host.aclViewFor ?? ((teamId: string, actorId: string) => defaultAclViewFor(teamId, actorId));
  const now = host.now ?? (() => new Date());

  async function requireActor(teamId: string): Promise<string> {
    const actor = await host.resolveCallerActorForTeam(teamId);
    if (!actor?.id) throw new ApiError(403, "forbidden", "not a member of this team");
    return actor.id;
  }

  async function purgeExpired(admin: any, teamId: string): Promise<void> {
    await admin.schema("amux").rpc("amuxc_purge_expired_document_trash", { p_team_id: teamId });
  }

  async function loadActiveTrash(admin: any, teamId: string): Promise<any[]> {
    const { data, error } = await admin
      .from("amuxc_document_trash")
      .select("id, original_path, size, deleted_at, deleted_by, expires_at, content_hash")
      .eq("team_id", teamId)
      .is("restored_at", null)
      .is("purged_at", null)
      .gt("expires_at", now().toISOString())
      .order("deleted_at", { ascending: false })
      .limit(LIST_LIMIT);
    if (error) throw error;
    return data ?? [];
  }

  async function loadLiveDocumentPaths(admin: any, teamId: string): Promise<string[]> {
    const { data, error } = await admin
      .from("amuxc_files")
      .select("path")
      .eq("team_id", teamId)
      .eq("deleted", false)
      .like("path", "documents/%")
      .limit(LIST_LIMIT);
    if (error) throw error;
    return (data ?? []).map((row: any) => String(row.path));
  }

  function visibleTrash(rows: any[], view: AclView): any[] {
    return rows.filter((row) => !isDenied(String(row.original_path), view));
  }

  async function resolveTrashFiles(
    admin: any,
    teamId: string,
    view: AclView,
    input: { ids?: unknown; paths?: unknown },
  ): Promise<any[]> {
    const rows = visibleTrash(await loadActiveTrash(admin, teamId), view);
    const ids = Array.isArray(input.ids) ? input.ids.map(String) : [];
    const paths = Array.isArray(input.paths) ? input.paths.map(String) : [];
    if (ids.length === 0 && paths.length === 0) {
      throw new ApiError(400, "validation_failed", "ids or paths is required");
    }

    const selected = new Map<string, any>();
    for (const id of ids) {
      if (id.startsWith("folder:")) {
        const prefix = id.slice("folder:".length);
        for (const row of rows) {
          if (String(row.original_path).startsWith(prefix)) selected.set(String(row.id), row);
        }
        continue;
      }
      const row = rows.find((item) => String(item.id) === id);
      if (!row) throw new ApiError(404, "not_found", "trash item not found");
      selected.set(String(row.id), row);
    }
    for (const path of paths) {
      if (isDocumentsFolderPrefix(path) || path.endsWith("/")) {
        const prefix = path.endsWith("/") ? path : `${path}/`;
        let matched = false;
        for (const row of rows) {
          if (String(row.original_path).startsWith(prefix)) {
            selected.set(String(row.id), row);
            matched = true;
          }
        }
        if (!matched) throw new ApiError(404, "not_found", "trash item not found");
        continue;
      }
      const row = rows.find((item) => String(item.original_path) === path);
      if (!row) throw new ApiError(404, "not_found", "trash item not found");
      selected.set(String(row.id), row);
    }
    return [...selected.values()];
  }

  function assertWritable(path: string, view: AclView): void {
    if (isDenied(path, view) || isWriteDenied(path, view)) {
      throw new ApiError(404, "not_found", "trash item not found");
    }
  }

  return {
    async listTeamDocumentTrash(teamId: string) {
      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const admin = await host.serviceRoleClient("list document trash");
      await purgeExpired(admin, teamId);
      const rows = visibleTrash(await loadActiveTrash(admin, teamId), view);
      const live = await loadLiveDocumentPaths(admin, teamId);
      return {
        items: groupTrashItems(rows.map(asTrashRow), live),
        retentionDays: 30,
      };
    },

    async trashTeamDocuments(teamId: string, body: { paths?: unknown }) {
      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const paths = Array.isArray(body?.paths) ? body.paths.map(String) : [];
      if (paths.length === 0) throw new ApiError(400, "validation_failed", "paths is required");

      const admin = await host.serviceRoleClient("trash team documents");
      const results: Array<{ path: string; ok: boolean; error?: string }> = [];
      let lastSeq = 0;

      for (const path of paths) {
        const valid = validateSyncPath(path);
        if (!valid.ok || !isDocumentsPath(path)) {
          results.push({ path, ok: false, error: "invalid_path" });
          continue;
        }
        if (isDenied(path, view) || isWriteDenied(path, view)) {
          results.push({ path, ok: false, error: "not_found" });
          continue;
        }
        const { data: file, error } = await admin
          .from("amuxc_files")
          .select("current_version, deleted")
          .eq("team_id", teamId)
          .eq("path", path)
          .maybeSingle();
        if (error) throw error;
        if (!file || file.deleted) {
          results.push({ path, ok: true });
          continue;
        }
        const { data: rpcResult, error: rpcErr } = await admin.schema("amux").rpc("amuxc_complete_delete", {
          p_team_id: teamId,
          p_path: path,
          p_parent_version: file.current_version,
          p_actor_id: actorId,
          p_node_id: null,
        });
        if (rpcErr) {
          results.push({ path, ok: false, error: rpcErr.message ?? "delete_failed" });
          continue;
        }
        const seq = Number((rpcResult as any[])?.[0]?.change_seq ?? 0);
        if (seq > lastSeq) lastSeq = seq;
        results.push({ path, ok: true });
      }

      if (lastSeq > 0) await publishHint(teamId, lastSeq);
      return { results };
    },

    async restoreTeamDocumentTrash(teamId: string, body: { ids?: unknown; paths?: unknown }) {
      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const admin = await host.serviceRoleClient("restore document trash");
      await purgeExpired(admin, teamId);
      const files = await resolveTrashFiles(admin, teamId, view, body);
      const live = new Set(await loadLiveDocumentPaths(admin, teamId));
      const restored: Array<{ id: string; originalPath: string; path: string; renamed: boolean }> = [];
      let lastSeq = 0;

      for (const file of files) {
        const originalPath = String(file.original_path);
        assertWritable(originalPath, view);
        const dest = restoreDestination(originalPath, live);
        assertWritable(dest.path, view);

        const { data: rpcResult, error: rpcErr } = await admin.schema("amux").rpc("amuxc_restore_document_trash", {
          p_team_id: teamId,
          p_trash_id: file.id,
          p_actor_id: actorId,
          p_dest_path: dest.path,
        });
        if (rpcErr) {
          if (rpcErr.code === "P0409" || String(rpcErr.message ?? "").includes("occupied")) {
            live.add(dest.path);
            const retry = restoreDestination(originalPath, live);
            const second = await admin.schema("amux").rpc("amuxc_restore_document_trash", {
              p_team_id: teamId,
              p_trash_id: file.id,
              p_actor_id: actorId,
              p_dest_path: retry.path,
            });
            if (second.error) throw new ApiError(409, "conflict", "could not restore without a path conflict");
            const seq = Number((second.data as any[])?.[0]?.change_seq ?? 0);
            if (seq > lastSeq) lastSeq = seq;
            live.add(retry.path);
            restored.push({
              id: String(file.id),
              originalPath,
              path: retry.path,
              renamed: retry.path !== originalPath,
            });
            continue;
          }
          if (rpcErr.code === "P0404") throw new ApiError(404, "not_found", "trash item not found");
          if (rpcErr.code === "P0410") throw new ApiError(410, "gone", "trash item is no longer recoverable");
          throw rpcErr;
        }
        const seq = Number((rpcResult as any[])?.[0]?.change_seq ?? 0);
        if (seq > lastSeq) lastSeq = seq;
        live.add(dest.path);
        restored.push({
          id: String(file.id),
          originalPath,
          path: dest.path,
          renamed: dest.renamed,
        });
      }

      if (lastSeq > 0) await publishHint(teamId, lastSeq);
      return { restored };
    },

    async purgeTeamDocumentTrash(teamId: string, body: { ids?: unknown; paths?: unknown; empty?: unknown }) {
      const actorId = await requireActor(teamId);
      const view = await aclViewFor(teamId, actorId);
      const admin = await host.serviceRoleClient("purge document trash");
      await purgeExpired(admin, teamId);

      let files: any[];
      if (body?.empty === true) {
        files = visibleTrash(await loadActiveTrash(admin, teamId), view).filter(
          (row) => !isWriteDenied(String(row.original_path), view),
        );
      } else {
        files = await resolveTrashFiles(admin, teamId, view, body);
        for (const file of files) assertWritable(String(file.original_path), view);
      }

      const ids = files.map((file) => String(file.id));
      if (ids.length === 0) return { purged: 0 };
      const purgedAt = now().toISOString();
      await chunkedIn(ids, async (chunk) => {
        const { error } = await admin
          .from("amuxc_document_trash")
          .update({ purged_at: purgedAt })
          .eq("team_id", teamId)
          .in("id", chunk)
          .is("restored_at", null)
          .is("purged_at", null);
        if (error) throw error;
        return [];
      });
      return { purged: ids.length };
    },
  };
}
