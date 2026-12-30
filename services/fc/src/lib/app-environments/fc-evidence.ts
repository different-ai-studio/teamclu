import { isInternalApiVariable } from '../app-api/internal-variables.js';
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
  configVerification?: "qualified_readback_v1";
  // Only receipts written before qualified readback carry these fields.
  runtimeConfigMac?: string;
  desiredConfigMac?: string;
  keyVersion?: string;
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

export class FcConfigChanged extends Error {
  constructor() { super("fc_config_changed"); }
}

function configEntries(t: FcTarget, vars: Variables) {
  check(vars?.TEAMCLU_APP_ID === t.appId && vars.TEAMCLU_APP_ENVIRONMENT_ID === t.environmentId);
  return Object.keys(vars).sort().filter(name => name !== "TEAMCLU_DEPLOY_MARKER").map(name => {
    check(!isInternalApiVariable(name) && typeof vars[name] === "string");
    return [name, vars[name]];
  });
}

// Request-local only. No variable material or derived digest enters a receipt.
export function sameRuntimeVariables(target: FcTarget, actual: Variables, desired: Variables) {
  return isDeepStrictEqual(configEntries(target, actual), configEntries(target, desired));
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
        check(Object.keys(target).length === 6 && scope(target).every(nonempty) && nonempty(attemptId));
        const attempt = await sources.readAttempt(target, attemptId);
        const { versionId, artifactDigest, configRef, checksum, desired } = attempt;
        check(isDeepStrictEqual(attempt.target, target) && attempt.attemptId === attemptId && numeric(versionId) &&
          digest(artifactDigest) && nonempty(checksum) && /^[0-9]{1,20}$/.test(checksum) && (configRef === null || nonempty(configRef)));
        const body = await sources.readVersion({ target, versionId });
        const vars = body.environmentVariables;
        check(body.functionName === target.functionName && body.functionId === target.functionId &&
          body.codeChecksum === checksum && nonempty(vars?.TEAMCLU_DEPLOY_MARKER));
        if (!sameRuntimeVariables(target, vars, desired)) throw new FcConfigChanged();
        const evidence = await runtimeEvidence(sources, target, vars, attempt.database);
        return { target: { ...target }, attemptId, versionId, artifactDigest, configRef,
          configVerification: "qualified_readback_v1", ...evidence };
      } catch (error) {
        if (error instanceof FcConfigChanged) throw error;
        throw Error("fc_evidence_unavailable");
      }
    },
  };
}

export type BlockReason = "missing_evidence" | "binding_changed" | "config_changed" | "credentials_changed" |
  "ledger_changed" | "ledger_unreadable";

function verifiedReceipt(e: FcEvidence) {
  if (Object.hasOwn(e, "configVerification"))
    return e.configVerification === "qualified_readback_v1" &&
      !["keyVersion", "runtimeConfigMac", "desiredConfigMac"].some(k => Object.hasOwn(e, k));
  // Legacy receipts were accepted only with a matching MAC pair. Neither
  // value is used to authenticate a fresh read or compared across releases.
  return version(e.keyVersion) && nonempty(e.runtimeConfigMac) && /^[0-9a-f]{64}$/.test(e.runtimeConfigMac) &&
    e.runtimeConfigMac === e.desiredConfigMac;
}

function complete(value: unknown): value is FcEvidence {
  const e = value as FcEvidence;
  return !!e?.target && scope(e.target).every(nonempty) && nonempty(e.attemptId) && numeric(e.versionId) &&
    digest(e.artifactDigest) && (e.configRef === null || nonempty(e.configRef)) && verifiedReceipt(e) &&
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
  if (!isDeepStrictEqual(saved.secretRefs, current.secretRefs)) blocked.push("credentials_changed");
  if (saved.ledgerState === "unreadable" || current.ledgerState === "unreadable") blocked.push("ledger_unreadable");
  else if (saved.ledgerState !== current.ledgerState || saved.ledgerDigest !== current.ledgerDigest) blocked.push("ledger_changed");
  return blocked;
}
