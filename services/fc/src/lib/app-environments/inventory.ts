import type { Snapshot } from "./classify.js";

import type { Audit } from "./audit.js";
export type InventorySnapshot = Snapshot & {
  teamId?: string;
  audit?: Audit;
  native?: { initialId: string; code: string };
};
export type Cursor = { teamId: string; appId: string };
export type Orphan = {
  account: string;
  region: string;
  bucket: string;
  prefix: string;
  versions: number;
  deletes: number;
};
export type OrphanProof = {
  prefixes: number; versions: number; deletes: number; latest: number; active: number; detailDigest: string;
};
export interface EvidenceReader {
  orphanProof?: OrphanProof;
  read(appId: string): Promise<InventorySnapshot>;
  count?(): Promise<number>;
  page?(after: Cursor | null): Promise<Cursor[]>;
  orphans?(known: ReadonlySet<string>): Promise<Orphan[]>;
}
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function collect(reader: EvidenceReader, appId: string): Promise<InventorySnapshot> {
  if (!uuid.test(appId) || !reader?.read) throw Error("inventory_reader_required");
  try {
    const s = await reader.read(appId);
    if (s.appId === appId && uuid.test(s.orgId) && s.sourceRevision) return s;
  } catch {
    /* do not relay provider or connection errors */
  }
  throw Error("inventory_source_unavailable");
}

async function enumerate(reader: EvidenceReader) {
  const rows: Cursor[] = [];
  const ids = new Set<string>();
  for (;;) {
    const page = await reader.page(rows.at(-1) ?? null);
    if (!page.length) {
      if (reader.count && (await reader.count()) !== rows.length)
        throw Error("inventory_link_count_mismatch");
      return rows;
    }
    for (const { appId, teamId } of page) {
      const previous = rows.at(-1);
      if (
        !uuid.test(teamId) ||
        !uuid.test(appId) ||
        ids.has(appId) ||
        (previous && previous.teamId + previous.appId >= teamId + appId)
      )
        throw Error("inventory_page_invalid");
      rows.push({ teamId, appId });
      ids.add(appId);
    }
  }
}

export function namespace(account: string, region: string, id: string, prefix: string) {
  return JSON.stringify([account, region, id, prefix]);
}

/** A complete census is required before deciding whether a namespace has one owner. */
export async function collectAll(reader: EvidenceReader): Promise<{ snapshots: InventorySnapshot[]; orphans: Orphan[]; orphanProof?: OrphanProof }> {
  if (!reader?.page || !reader.orphans) throw Error("inventory_reader_required");
  const rows = await enumerate(reader);
  const owners = new Map<string, Snapshot>();
  const snapshots: InventorySnapshot[] = [];
  const block = (s: Snapshot) => {
    if (!s.conflicts.includes("ownership")) s.conflicts = [...s.conflicts, "ownership"];
  };
  for (const row of rows) {
    const s = await collect(reader, row.appId);
    if ("teamId" in s && s.teamId !== row.teamId) throw Error("inventory_source_changed");
    snapshots.push(s);
    for (const r of s.resources) {
      if (r.kind === "image") continue; // immutable content may be shared
      const globalHost = r.kind === "endpoint" || r.kind === "domain";
      const pool = r.kind === "storage" || r.kind === "artifact";
      const key = globalHost
        ? namespace("dns", "", r.id, "")
        : namespace(r.account, r.region, pool ? r.id : r.kind + ":" + r.id, r.prefix ?? "");
      const other = owners.get(key);
      if (other && other !== s) {
        block(s);
        block(other);
      }
      owners.set(key, s);
    }
  }
  // A failed cloud read does not prove that the app's objects are orphaned.
  // Reserve its full UUID until the deployment can be inventoried again.
  const unresolved = new Set(snapshots.filter((s) => s.conflicts.length).map((s) => s.appId));
  const orphans = (await reader.orphans(new Set(owners.keys()))).filter(
    (row) => !unresolved.has(row.prefix.split("/")[1]),
  );
  if (JSON.stringify(rows) !== JSON.stringify(await enumerate(reader)))
    throw Error("inventory_source_changed");
  if (reader.orphanProof && orphans.length !== reader.orphanProof.prefixes) throw Error("inventory_orphan_drift");
  return { snapshots, orphans, ...(reader.orphanProof && { orphanProof: reader.orphanProof }) };
}
