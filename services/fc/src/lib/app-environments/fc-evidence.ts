import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FcVersions } from "../app-platform/aliyun/versions.js";
import { constantTimeEquals, APP_ACTION_TOKEN_KIND, APP_STORAGE_TOKEN_KIND } from "../provisioning/app-secrets.js";
import { readEvidenceCredential } from "../provisioning/environment-secrets.js";
import { captureMigrationLedger, type LedgerEvidence } from "../provisioning/app-migrations.js";
import { appConnectionString, withDatabaseName, resolveAppConnectionString,
  readAppsAdminUrl, readAppsAppUrl } from "../provisioning/app-postgres.js";
import { pgEndpoints, type PgReservation } from "../provisioning/pg-name.js";
import { APP_CRON_SIGNING_KEY_KIND } from "../app-cron-signing.js";
import type { FcTarget, VersionRef } from "./fc-state.js";

type Variables = Record<string, string>;
type SecretRef = Awaited<ReturnType<typeof readEvidenceCredential>>["ref"];
type Database = Pick<PgReservation, "instance" | "database" | "schema" | "role">;
export type FcEvidence = LedgerEvidence & VersionRef & {
  attemptId: string;
  database: Database | null;
  artifactDigest: string;
  configRef: string | null;
  runtimeConfigMac: string;
  desiredConfigMac: string;
  keyVersion: string;
  secretRefs: SecretRef[];
};
export type EvidenceAttempt = VersionRef & {
  attemptId: string;
  artifactDigest: string;
  checksum: string;
  configRef: string | null;
  /** Fresh effectiveRuntimeEnv, including all pending operator edits. */
  desired: Variables;
  /** Resolved environment reservation, null only for Static. */
  database: PgReservation | null;
};
type Sources = {
  admin: Parameters<typeof readEvidenceCredential>[0];
  env: NodeJS.ProcessEnv;
  readLedger?: typeof captureMigrationLedger;
  readAttempt(target: FcTarget, attemptId: string): Promise<EvidenceAttempt>;
  readVersion: FcVersions["readVersion"];
};

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("fc_evidence_unavailable");
}

const nonempty = (s: unknown): s is string => typeof s === "string" && !!s.trim();
const numeric = (s: unknown) => nonempty(s) && /^[1-9][0-9]*$/.test(s);
const digest = (s: unknown) => nonempty(s) && /^sha256:[a-f0-9]{64}$/.test(s);
const version = (s: unknown) => nonempty(s) && /^[a-zA-Z0-9_.-]{1,64}$/.test(s);
const scope = (t: FcTarget) => [t.accountId, t.region, t.appId, t.environmentId, t.functionName, t.functionId];

function configMac(t: FcTarget, keyVersion: string, key: Buffer, vars: Variables) {
  check(vars?.TEAMCLU_APP_ID === t.appId && vars.TEAMCLU_APP_ENVIRONMENT_ID === t.environmentId);
  const entries = Object.keys(vars).sort().filter(name => name !== "TEAMCLU_DEPLOY_MARKER").map(name => {
    // Internal API credentials need gateway-specific validation in T11.
    check(!name.startsWith("TEAMCLU_INTERNAL_API_") && typeof vars[name] === "string");
    return [name, vars[name]];
  });
  return createHmac("sha256", key).update(JSON.stringify(["teamclu.fc.runtime.v1", keyVersion, scope(t), entries])).digest("hex");
}

const credentials = [
  ["TEAMCLU_CRON_SIGNING_KEY", APP_CRON_SIGNING_KEY_KIND],
  ["TEAMCLU_STORAGE_TOKEN", APP_STORAGE_TOKEN_KIND],
  ["TEAMCLU_ACTION_TOKEN", APP_ACTION_TOKEN_KIND],
  ["DATABASE_URL", "database_password"],
] as const;

async function runtimeEvidence({ admin, env, readLedger = captureMigrationLedger }: Sources, target: FcTarget, vars: Variables, pin: PgReservation | null) {
  const secretRefs: SecretRef[] = [];
  let database: Database | null = null;
  let ledger: LedgerEvidence = { ledgerState: "no_database", ledgerDigest: null };
  check(vars.TEAMCLU_CRON_SIGNING_KEY && (pin === null) === (vars.DATABASE_URL === undefined));
  for (const [name, kind] of credentials) {
    if (vars[name] === undefined) continue;
    const { value, ref } = await readEvidenceCredential(admin, {
      appId: target.appId, appEnvironmentId: target.environmentId, kind,
    }, env);
    if (name === "DATABASE_URL") {
      const adminUrl = readAppsAdminUrl(env);
      const appUrl = readAppsAppUrl(env);
      check(pin && adminUrl && pin.account === target.accountId && pin.region === target.region &&
        pin.instance && pin.instance === env.APPS_RDS_INSTANCE_ID && pin.endpoints === pgEndpoints(adminUrl, appUrl));
      const { instance, database: db, schema, role } = pin;
      check([db, schema, role].every(id => nonempty(id) && /^[a-z0-9_]{1,63}$/.test(id)));
      const login = appConnectionString(withDatabaseName(adminUrl, db), role, schema, value);
      check(constantTimeEquals(resolveAppConnectionString(login, adminUrl, appUrl, env), vars[name]));
      database = { instance, database: db, schema, role };
      ledger = await readLedger(login, schema);
    } else check(constantTimeEquals(value, vars[name]));
    secretRefs.push(ref);
  }
  return { secretRefs, database, ...ledger };
}

/** Call after migrations under the operation fence. On rollback always capture
 * again, even if the serving pointer did not change after a failed deployment. */
export function createFcEvidenceReader(sources: Sources) {
  return {
    async captureEvidence(target: FcTarget, attemptId: string): Promise<FcEvidence> {
      try {
        const { env } = sources;
        const keyVersion = env.APPS_FC_EVIDENCE_KEY_VERSION;
        const key = Buffer.from(env.APPS_FC_EVIDENCE_KEY ?? "", "base64");
        check(version(keyVersion) && key.length === 32 && key.toString("base64") === env.APPS_FC_EVIDENCE_KEY &&
          !key.equals(Buffer.from(env.APP_SECRETS_ENCRYPTION_KEY ?? "", "base64")));
        check(Object.keys(target).length === 6 && scope(target).every(nonempty) && nonempty(attemptId));
        const attempt = await sources.readAttempt(target, attemptId);
        const { versionId, artifactDigest, configRef, checksum, desired } = attempt;
        check(isDeepStrictEqual(attempt.target, target) && attempt.attemptId === attemptId && numeric(versionId) &&
          digest(artifactDigest) && nonempty(checksum) && /^[0-9]{1,20}$/.test(checksum) && (configRef === null || nonempty(configRef)));
        const body = await sources.readVersion({ target, versionId });
        const vars = body.environmentVariables;
        check(body.functionName === target.functionName && body.functionId === target.functionId &&
          body.codeChecksum === checksum && nonempty(vars?.TEAMCLU_DEPLOY_MARKER));
        const runtimeConfigMac = configMac(target, keyVersion, key, vars);
        const desiredConfigMac = configMac(target, keyVersion, key, desired);
        const evidence = await runtimeEvidence(sources, target, vars, attempt.database);
        return { target: { ...target }, attemptId, versionId, artifactDigest, configRef,
          keyVersion, runtimeConfigMac, desiredConfigMac, ...evidence };
      } catch { throw Error("fc_evidence_unavailable"); }
    },
  };
}

export type BlockReason = "missing_evidence" | "binding_changed" | "config_changed" | "credentials_changed" |
  "ledger_changed" | "ledger_unreadable" | "key_changed";

function complete(value: unknown): value is FcEvidence {
  const e = value as FcEvidence;
  return !!e?.target && scope(e.target).every(nonempty) && nonempty(e.attemptId) && numeric(e.versionId) &&
    digest(e.artifactDigest) && (e.configRef === null || nonempty(e.configRef)) && version(e.keyVersion) &&
    [e.runtimeConfigMac, e.desiredConfigMac].every(m => nonempty(m) && /^[0-9a-f]{64}$/.test(m)) &&
    Array.isArray(e.secretRefs) && e.secretRefs.some(r => r?.kind === APP_CRON_SIGNING_KEY_KIND) &&
    e.secretRefs.some(r => r?.kind === "database_password") === (e.database !== null) &&
    new Set(e.secretRefs.map(r => r?.kind)).size === e.secretRefs.length &&
    e.secretRefs.every(r => credentials.some(([, kind]) => kind === r?.kind) && nonempty(r.secretId) && Number.isSafeInteger(r.credentialRevision) &&
      r.credentialRevision > 0 && r.gatewayEnvironmentId === null && r.revoked === false) &&
    (e.database === null ? e.ledgerState === "no_database" && e.ledgerDigest === null :
      !!e.database && [e.database.instance, e.database.database, e.database.schema, e.database.role].every(nonempty) &&
      (e.ledgerState === "unreadable" || (["empty", "present"].includes(e.ledgerState) && digest(e.ledgerDigest))));
}

// Different builds are expected. The caller verifies the selected artifact
// against its own numeric version. Compare effective values, not edit counters.
export function compareEvidence(saved: unknown, current: FcEvidence): BlockReason[] {
  if (!complete(saved) || !complete(current)) return ["missing_evidence"];
  const blocked: BlockReason[] = [];
  if (!isDeepStrictEqual(saved.target, current.target) || !isDeepStrictEqual(saved.database, current.database))
    blocked.push("binding_changed");
  if (saved.keyVersion !== current.keyVersion) blocked.push("key_changed");
  if (!constantTimeEquals(saved.runtimeConfigMac, current.runtimeConfigMac) ||
      !constantTimeEquals(current.runtimeConfigMac, current.desiredConfigMac) ||
      !constantTimeEquals(saved.runtimeConfigMac, saved.desiredConfigMac)) blocked.push("config_changed");
  if (!isDeepStrictEqual(saved.secretRefs, current.secretRefs)) blocked.push("credentials_changed");
  if (saved.ledgerState === "unreadable" || current.ledgerState === "unreadable") blocked.push("ledger_unreadable");
  else if (saved.ledgerState !== current.ledgerState || saved.ledgerDigest !== current.ledgerDigest) blocked.push("ledger_changed");
  return blocked;
}
