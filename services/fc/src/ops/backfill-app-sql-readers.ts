import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { executeWorkbenchSql } from "../lib/provisioning/app-data-sql.js";
import {
  appSqlWorkbenchConfig, workbenchReaderProvision,
} from "../lib/provisioning/app-sql-reader-config.js";
import { connectForProvisioning, readAppsAdminUrl, withDatabaseName } from "../lib/provisioning/app-postgres.js";
import { provisionWorkbenchReader, type WorkbenchReaderTarget } from "../lib/provisioning/app-sql-reader-provision.js";
import { orgDatabaseName, workbenchReaderRole } from "../lib/provisioning/pg-name.js";

function isTarget(value: unknown): value is WorkbenchReaderTarget {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  return typeof item.orgId === "string" && uuid.test(item.orgId)
    && typeof item.appId === "string" && uuid.test(item.appId)
    && typeof item.slug === "string" && item.slug.length > 0;
}

async function main(args: string[]) {
  const [mode, manifest] = args;
  if (args.length !== 2 || (mode !== "--check" && mode !== "--apply")) {
    throw new Error("usage: backfill-app-sql-readers --check|--apply <profile-app-inventory.json>");
  }
  const config = appSqlWorkbenchConfig(process.env);
  const adminUrl = readAppsAdminUrl();
  if (!config?.readerKey || !adminUrl) throw new Error("SQL workbench automatic provisioning is not configured");
  const targets: unknown = JSON.parse(await readFile(manifest, "utf8"));
  if (!Array.isArray(targets) || !targets.every(isTarget) || new Set(targets.map(t => t.appId)).size !== targets.length) {
    throw new Error("inventory must contain unique Apps with orgId, appId and slug");
  }

  for (const target of targets) {
    const reader = workbenchReaderProvision(config, target);
    if (!reader) {
      console.error(`${target.appId}: invalid SQL workbench reader configuration`);
      process.exitCode = 1;
      continue;
    }
    const sql = connectForProvisioning(withDatabaseName(adminUrl, orgDatabaseName(target.orgId)));
    try {
      if (mode === "--apply") {
        const verify = () => executeWorkbenchSql(adminUrl, target, reader.password, {
          mode: "query", sql: "select 1", operationId: randomUUID(),
        }, new AbortController().signal);
        if (reader.existing) await verify();
        await sql.begin(tx => provisionWorkbenchReader(tx, target, reader));
        await verify();
        console.log(`${target.appId}: reader provisioned and verified`);
      } else {
        const [row] = await sql<{ exists: boolean }[]>`
          select exists(select from pg_roles where rolname = ${workbenchReaderRole(target.appId)})`;
        console.log(`${target.appId}: ${row?.exists ? "reader role exists" : "reader role absent"}`);
      }
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      console.error(`${target.appId}: reader ${mode === "--apply" ? "provisioning or verification" : "check"} failed${typeof code === "string" && /^[A-Z0-9_]+$/i.test(code) ? ` (${code})` : ""}`);
      process.exitCode = 1;
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  // File parsing and driver errors may embed inventory or connection data.
  console.error(error instanceof SyntaxError ? "invalid inventory JSON" : "could not start SQL workbench reader backfill");
  process.exitCode = 1;
});
