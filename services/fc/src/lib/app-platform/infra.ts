/**
 * Infra profiles: more than one cloud account under one app platform.
 *
 * The platform's cloud is configured by environment variables (the APPS_*
 * family, ROLE_ARN, ALIYUN_ACCOUNT_ID …). That set is the DEFAULT profile, and
 * a deployment with nothing below configured behaves exactly as before.
 *
 * `APPS_INFRA_PROFILES` adds named profiles, each a complete replacement for
 * the account-specific variables:
 *
 *     {"second": {"APPS_ACCESS_KEY_ID": "…", "APPS_ACCESS_KEY_SECRET": "…",
 *                 "APPS_OSS_BUCKET": "…", "ROLE_ARN": "…", …}}
 *
 * and `APPS_INFRA_ORG_PROFILES` says which org's NEW apps land in which one:
 *
 *     {"<org uuid>": "second"}
 *
 * An app records the profile it was deployed under in `amux.apps.infra_profile`
 * (null = default), and every operation on it — deploy, files, data, logs,
 * origin checks, teardown — resolves its cloud from that column, never from the
 * org mapping. Changing the mapping therefore moves no existing app; moving one
 * is an explicit relocation.
 *
 * A named profile does NOT inherit any account-specific variable from the
 * default one: they are all removed before the profile's own are applied. A
 * profile that forgot APPS_FC_VPC_ID must not silently attach its functions to
 * the default account's VPC, and one that forgot APPS_ACCESS_KEY_ID must not
 * deploy into the default account under its own name. Platform-wide settings —
 * the public apps domain, the origin keyring, the image registry, secrets
 * encryption — are not account-specific and are shared by every profile.
 */

type Env = NodeJS.ProcessEnv;

export const DEFAULT_INFRA_PROFILE = "default";

/** What an app row stores: a profile name, or null for the default profile. */
export type InfraProfile = string | null | undefined;

/**
 * The account-specific variables. Exactly these are cleared for a named
 * profile and exactly these may be set by one.
 */
export const INFRA_PROFILE_KEYS = [
  // credentials
  "APPS_ALIYUN_CREDENTIAL_MODE",
  "ALIBABA_CLOUD_ROLE_ARN",
  "ALIBABA_CLOUD_OIDC_PROVIDER_ARN",
  "ALIBABA_CLOUD_OIDC_TOKEN_FILE",
  "APPS_ACCESS_KEY_ID",
  "APPS_ACCESS_KEY_SECRET",
  // object storage
  "APPS_OSS_BUCKET",
  "APPS_RELEASE_OSS_BUCKET",
  "APPS_RELEASE_OSS_POLICY_SHA256",
  "APPS_OSS_ENDPOINT",
  "APPS_STS_ROLE_ARN",
  // compute
  "APPS_REGION",
  "APPS_FC_ENDPOINT",
  "ALIYUN_ACCOUNT_ID",
  "ROLE_ARN",
  "APPS_FC_VPC_ID",
  "APPS_FC_VSWITCH_ID",
  "APPS_FC_SECURITY_GROUP_ID",
  "APPS_FC_ROUTE_DOMAIN",
  "APPS_FC_RESOURCE_GROUP_ID",
  // logs
  "APPS_SLS_PROJECT",
  "APPS_SLS_LOGSTORE",
  // database
  "APPS_DB_ADMIN_URL",
  "APPS_DB_APP_URL",
  "APPS_SQL_WORKBENCH_CONTROL_URL",
  "APPS_SQL_WORKBENCH_COORDINATION_KEY",
  "APPS_SQL_WORKBENCH_ROLE_PASSWORDS",
  "APPS_SQL_WORKBENCH_READER_KEY",
  "APPS_SQL_WORKBENCH_LOGGING_VERIFIED",
  "APPS_RDS_INSTANCE_ID",
  "APPS_RDS_REGION",
  "APPS_RDS_ACCESS_KEY_ID",
  "APPS_RDS_ACCESS_KEY_SECRET",
] as const;

const KEY_SET: ReadonlySet<string> = new Set(INFRA_PROFILE_KEYS);
const PROFILE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InfraProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InfraProfileError";
  }
}

type Parsed = { profiles: Map<string, Record<string, string>>; orgs: Map<string, string> };
let cache: { key: string; parsed: Parsed } | undefined;

function parseJsonObject(raw: string, name: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Never echo the value: it carries credentials.
    throw new InfraProfileError(`${name} is not valid JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InfraProfileError(`${name} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parse(env: Env): Parsed {
  const rawProfiles = env.APPS_INFRA_PROFILES?.trim() || "";
  const rawOrgs = env.APPS_INFRA_ORG_PROFILES?.trim() || "";
  const key = JSON.stringify([rawProfiles, rawOrgs]);
  if (cache?.key === key) return cache.parsed;

  const profiles = new Map<string, Record<string, string>>();
  if (rawProfiles) {
    for (const [name, value] of Object.entries(parseJsonObject(rawProfiles, "APPS_INFRA_PROFILES"))) {
      if (!PROFILE_NAME.test(name) || name === DEFAULT_INFRA_PROFILE) {
        throw new InfraProfileError(`APPS_INFRA_PROFILES: invalid profile name ${JSON.stringify(name)}`);
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new InfraProfileError(`APPS_INFRA_PROFILES.${name} must be an object`);
      }
      const vars: Record<string, string> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!KEY_SET.has(k)) {
          throw new InfraProfileError(`APPS_INFRA_PROFILES.${name}: ${k} is not an account-specific variable`);
        }
        if (typeof v !== "string") throw new InfraProfileError(`APPS_INFRA_PROFILES.${name}.${k} must be a string`);
        if (v.trim()) vars[k] = v.trim();
      }
      // Without a dedicated key the apps OSS resolver falls back to the shared
      // ACCESS_KEY_ID — the default account's — and the profile would deploy
      // into the wrong account under its own name.
      const rrsa = vars.APPS_ALIYUN_CREDENTIAL_MODE === "rrsa";
      if (!rrsa && (!vars.APPS_ACCESS_KEY_ID || !vars.APPS_ACCESS_KEY_SECRET)) {
        throw new InfraProfileError(
          `APPS_INFRA_PROFILES.${name} must set APPS_ACCESS_KEY_ID and APPS_ACCESS_KEY_SECRET`,
        );
      }
      if (!vars.APPS_OSS_BUCKET) {
        throw new InfraProfileError(`APPS_INFRA_PROFILES.${name} must set APPS_OSS_BUCKET`);
      }
      profiles.set(name, vars);
    }
  }

  const orgs = new Map<string, string>();
  if (rawOrgs) {
    for (const [orgId, name] of Object.entries(parseJsonObject(rawOrgs, "APPS_INFRA_ORG_PROFILES"))) {
      if (!UUID.test(orgId)) throw new InfraProfileError(`APPS_INFRA_ORG_PROFILES: ${JSON.stringify(orgId)} is not an org id`);
      if (typeof name !== "string" || (name !== DEFAULT_INFRA_PROFILE && !profiles.has(name))) {
        throw new InfraProfileError(`APPS_INFRA_ORG_PROFILES.${orgId} names an unknown profile`);
      }
      if (name !== DEFAULT_INFRA_PROFILE) orgs.set(orgId.toLowerCase(), name);
    }
  }

  const parsed = { profiles, orgs };
  cache = { key, parsed };
  return parsed;
}

/** Stored form: the default profile is null, so existing rows need no backfill. */
export function normalizeInfraProfile(profile: InfraProfile): string | null {
  const name = profile?.trim();
  return !name || name === DEFAULT_INFRA_PROFILE ? null : name;
}

/** Names of the configured profiles, default first. */
export function infraProfileNames(env: Env = process.env): string[] {
  return [DEFAULT_INFRA_PROFILE, ...parse(env).profiles.keys()];
}

/**
 * The environment the app platform reads for `profile`.
 *
 * The default profile is `env` itself. A named one is `env` with every
 * account-specific variable removed and the profile's own applied. Throws
 * {@link InfraProfileError} for a profile the deployment does not configure —
 * an app stored under a name the environment lost must fail loudly rather
 * than fall back to another account.
 */
export function infraEnv(profile: InfraProfile, env: Env = process.env): Env {
  const name = normalizeInfraProfile(profile);
  if (!name) return env;
  const vars = parse(env).profiles.get(name);
  if (!vars) throw new InfraProfileError(`infra profile ${JSON.stringify(name)} is not configured (APPS_INFRA_PROFILES)`);
  const out: Env = { ...env };
  for (const k of INFRA_PROFILE_KEYS) delete out[k];
  return Object.assign(out, vars);
}

/** The profile an org's new apps are created under; null = default. */
export function orgInfraProfile(orgId: string | null | undefined, env: Env = process.env): string | null {
  if (!orgId) return null;
  return parse(env).orgs.get(orgId.toLowerCase()) ?? null;
}
