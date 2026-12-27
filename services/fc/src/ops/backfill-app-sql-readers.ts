import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { executeWorkbenchSql } from "../lib/provisioning/app-data-sql.js";
import {
  appSqlWorkbenchConfig, automaticWorkbenchPassword,
} from "../lib/provisioning/app-sql-reader-config.js";
import { connectForProvisioning, readAppsAdminUrl, withDatabaseName } from "../lib/provisioning/app-postgres.js";
import { provisionWorkbenchReader, type WorkbenchReaderTarget } from "../lib/provisioning/app-sql-reader-provision.js";
import { checkPgAdmin, checkedPgNames } from "../lib/provisioning/pg-name.js";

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
    const password = automaticWorkbenchPassword(config, target);
    if (!password) {
      console.log(`${target.appId}: existing manual reader configuration unchanged`);
      continue;
    }
    const { database, reader } = checkedPgNames(target);
    checkPgAdmin(target, adminUrl);
    const sql = connectForProvisioning(withDatabaseName(adminUrl, database));
    try {
      if (mode === "--apply") {
        const verify = () => executeWorkbenchSql(adminUrl, target, password, {
          mode: "query", sql: "select 1", operationId: randomUUID(),
        }, new AbortController().signal);
        await sql.begin(tx => provisionWorkbenchReader(tx, target, password));
        await verify();
        console.log(`${target.appId}: reader provisioned and verified`);
      } else {
        const [row] = await sql<{ exists: boolean }[]>`
          select exists(select from pg_roles where rolname = ${reader})`;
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
