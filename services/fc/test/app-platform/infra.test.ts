/**
 * Infra profiles (src/lib/app-platform/infra.ts): a second cloud account under
 * the same app platform. What matters is isolation — a named profile reads only
 * its own account-specific variables — and that every path that touches an
 * app's cloud reaches the account the app is in.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  infraEnv,
  infraProfileNames,
  InfraProfileError,
  normalizeInfraProfile,
  orgInfraProfile,
} from "../../src/lib/app-platform/infra.js";
import { resolveAppPlatform, setAppPlatformForTests } from "../../src/lib/app-platform/index.js";
import { makeAppDataDeps, makeDeployDeps, resetAppPlatformDepsForTests } from "../../src/lib/app-platform/deps.js";
import { makeAppUndeployDeps } from "../../src/lib/provisioning/app-undeploy-config.js";
import { runAppUndeployTick } from "../../src/lib/app-undeploy-runner.js";
import { resolveAppConnectionString } from "../../src/lib/provisioning/app-postgres.js";
import { createFakeAppPlatform } from "../fixtures/app-platform/fake.js";
import { installOriginEnv } from "../fixtures/apps-origin-auth/config.js";

const ORG_BANANA = "5f7cb659-7302-4465-85b1-68a64bb3322e";
const ORG_OTHER = "89a9d5c7-2646-4a17-b644-86d0582d9135";
const APP_ID = "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f";

const BANANA = {
  APPS_ACCESS_KEY_ID: "LTAIbanana",
  APPS_ACCESS_KEY_SECRET: "banana-secret",
  APPS_OSS_BUCKET: "banana-apps",
  ROLE_ARN: "acs:ram::1457752404144823:role/banana-fc",
  APPS_FC_ROUTE_DOMAIN: "banana.origins.test",
  APPS_DB_ADMIN_URL: "postgres://admin:pw@banana-db:5432/postgres",
};

const DEFAULT_ACCOUNT = {
  ACCESS_KEY_ID: "LTAIdefault",
  ACCESS_KEY_SECRET: "default-secret",
  BUCKET: "default-team-bucket",
  ENDPOINT: "https://oss-cn-shenzhen.aliyuncs.com",
  REGION: "cn-shenzhen",
  APPS_OSS_BUCKET: "default-apps",
  ROLE_ARN: "acs:ram::1317424610922997:role/default-fc",
  APPS_FC_VPC_ID: "vpc-default",
  APPS_FC_VSWITCH_ID: "vsw-default",
  APPS_FC_SECURITY_GROUP_ID: "sg-default",
  APPS_DB_ADMIN_URL: "postgres://admin:pw@default-db:5432/postgres",
  APPS_PUBLIC_DOMAIN: "apps.example.test",
  APPS_DB_APP_URL: "postgres://x@default-db-private:5432/postgres",
};

const TOUCHED = [
  ...Object.keys(DEFAULT_ACCOUNT), ...Object.keys(BANANA),
  "APPS_INFRA_PROFILES", "APPS_INFRA_ORG_PROFILES", "APPS_FC_ORIGIN_MODE",
];
let saved: Record<string, string | undefined>;
let restoreOrigin: () => void;

beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
  restoreOrigin = installOriginEnv();
  delete process.env.APPS_FC_ORIGIN_MODE;
  Object.assign(process.env, DEFAULT_ACCOUNT);
  process.env.APPS_INFRA_PROFILES = JSON.stringify({ banana: BANANA });
  process.env.APPS_INFRA_ORG_PROFILES = JSON.stringify({ [ORG_BANANA]: "banana", [ORG_OTHER]: "default" });
});

afterEach(() => {
  setAppPlatformForTests(null);
  resetAppPlatformDepsForTests();
  restoreOrigin();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("the default profile is the deployment's own environment", () => {
  assert.equal(infraEnv(null), process.env);
  assert.equal(infraEnv("default"), process.env);
  assert.equal(normalizeInfraProfile("default"), null);
  assert.equal(normalizeInfraProfile("  "), null);
  assert.deepEqual(infraProfileNames(), ["default", "banana"]);
});

test("a named profile inherits no account-specific variable from the default one", () => {
  const env = infraEnv("banana");
  assert.equal(env.APPS_OSS_BUCKET, "banana-apps");
  assert.equal(env.ROLE_ARN, BANANA.ROLE_ARN);
  assert.equal(env.APPS_DB_ADMIN_URL, BANANA.APPS_DB_ADMIN_URL);
  // Left unset by the profile, so unset — not the default account's VPC.
  assert.equal(env.APPS_FC_VPC_ID, undefined);
  assert.equal(env.APPS_FC_VSWITCH_ID, undefined);
  // Platform-wide settings are shared.
  assert.equal(env.APPS_PUBLIC_DOMAIN, "apps.example.test");
  assert.ok(env.APPS_FC_ORIGIN_KEYRING);
  // And the process environment itself is untouched.
  assert.equal(process.env.APPS_OSS_BUCKET, "default-apps");
  assert.equal(process.env.APPS_FC_VPC_ID, "vpc-default");
});

test("an unknown profile fails loudly instead of falling back to another account", () => {
  assert.throws(() => infraEnv("gone"), InfraProfileError);
  assert.match(String(resolveAppPlatform("gone").error), /"gone" is not configured/);
});

test("profiles are validated, and their values never echoed", () => {
  const bad = (profiles: unknown, re: RegExp) => {
    process.env.APPS_INFRA_PROFILES = typeof profiles === "string" ? profiles : JSON.stringify(profiles);
    process.env.APPS_INFRA_ORG_PROFILES = "";
    assert.throws(() => infraEnv("banana"), (e: unknown) => e instanceof InfraProfileError && re.test(e.message));
  };
  bad("{nope", /not valid JSON/);
  bad({ banana: { ...BANANA, ACCESS_KEY_ID: "x" } }, /ACCESS_KEY_ID is not an account-specific variable/);
  bad({ banana: { ...BANANA, APPS_ACCESS_KEY_ID: "" } }, /must set APPS_ACCESS_KEY_ID/);
  bad({ banana: { ...BANANA, APPS_OSS_BUCKET: undefined } }, /must set APPS_OSS_BUCKET/);
  bad({ Banana: BANANA }, /invalid profile name/);
  bad({ default: BANANA }, /invalid profile name/);
  process.env.APPS_INFRA_PROFILES = JSON.stringify({ banana: { ...BANANA, APPS_ACCESS_KEY_SECRET: "s3cr3t-value" } });
  process.env.APPS_INFRA_ORG_PROFILES = JSON.stringify({ [ORG_BANANA]: "nope" });
  assert.throws(() => orgInfraProfile(ORG_BANANA), (e: unknown) =>
    e instanceof InfraProfileError && /unknown profile/.test(e.message) && !e.message.includes("s3cr3t"));
});

test("orgs map to the profile their new apps land in", () => {
  assert.equal(orgInfraProfile(ORG_BANANA), "banana");
  assert.equal(orgInfraProfile(ORG_BANANA.toUpperCase()), "banana");
  assert.equal(orgInfraProfile(ORG_OTHER), null, "naming the default profile is the same as no entry");
  assert.equal(orgInfraProfile("00000000-0000-0000-0000-000000000000"), null);
  assert.equal(orgInfraProfile(null), null);
});

test("the Aliyun provider resolves a named profile entirely from that profile", () => {
  const banana = resolveAppPlatform("banana");
  assert.equal(banana.error, undefined);
  assert.equal(banana.platform!.bucket, "banana-apps");
  assert.equal(banana.platform!.compute.joinsPrivateNetwork(), false, "the default VPC is not inherited");
  const fallback = resolveAppPlatform(null);
  assert.equal(fallback.platform!.bucket, "default-apps");
  assert.equal(fallback.platform!.compute.joinsPrivateNetwork(), true);
});

test("deploy deps for a profile use that account's cloud, route domain and database", async () => {
  const fakes = {
    default: createFakeAppPlatform({ bucket: "default-apps" }),
    banana: createFakeAppPlatform({ bucket: "banana-apps" }),
  };
  setAppPlatformForTests((profile) => ({ platform: fakes[(profile ?? "default") as keyof typeof fakes].platform }));
  resetAppPlatformDepsForTests();

  const deps = makeDeployDeps("banana");
  assert.ok("startDeploy" in deps && deps.startDeploy && deps.finalizeDeploy);
  const started = await deps.startDeploy({ appId: APP_ID, slug: "demo", region: "x", buildKind: "node" } as any);
  assert.match(started.presignedPut!, /^https:\/\/banana-apps\./);
  await deps.finalizeDeploy({
    appId: APP_ID, slug: "demo", appType: "static_web",
    fcFunctionName: started.fcFunctionName, ossObjectName: started.ossObjectName!,
  });
  assert.equal(fakes.banana.state.functions.size, 1, "the function went to the profile's account");
  assert.equal(fakes.default.state.functions.size, 0, "and not to the default one");
  const [domain] = [...fakes.banana.state.customDomains.keys()];
  assert.ok(domain.endsWith(".banana.origins.test"), `origin under the profile's route domain, got ${domain}`);

  assert.ok(makeAppDataDeps("banana").appData, "the profile's database is configured");
  process.env.APPS_INFRA_PROFILES = JSON.stringify({ banana: { ...BANANA, APPS_DB_ADMIN_URL: undefined } });
  assert.match(String(makeAppDataDeps("banana").appDataUnavailableReason), /APPS_DB_ADMIN_URL/,
    "and a profile without one does not borrow the default account's");
});

test("an unknown profile makes its deploy unavailable, naming why", () => {
  assert.match(String((makeDeployDeps("gone") as any).deployUnavailableReason), /"gone" is not configured/);
});

test("undeploy cleanup reaches the account named in the operation snapshot", async () => {
  const fakes = {
    default: createFakeAppPlatform(),
    banana: createFakeAppPlatform(),
  };
  setAppPlatformForTests((profile) => ({ platform: fakes[(profile ?? "default") as keyof typeof fakes].platform }));
  const op = {
    id: "op-1", lease_owner: "me",
    snapshot: { appId: APP_ID, slug: "demo", functionName: "a-banana", oauthClientId: null, originDomain: null, infraProfile: "banana" },
    steps: {},
  };
  const store = {
    list: async () => [{ id: op.id }],
    claim: async () => op,
    save: async () => {},
    finish: async () => {},
  };
  const seen: (string | null)[] = [];
  await runAppUndeployTick({
    store,
    deps: (profile) => { seen.push(profile); return makeAppUndeployDeps(profile); },
  });
  assert.deepEqual(seen, ["banana"]);
  assert.ok(fakes.banana.state.calls.includes("deleteFunction a-banana"));
  assert.equal(fakes.default.state.calls.length, 0);
});

test("a deployed app's DATABASE_URL never points at the default account's database", () => {
  const conn = "postgres://app_x:pw@banana-db:5432/tc_org_abc";
  // The profile sets no APPS_DB_APP_URL: the admin host is the one to use.
  assert.equal(resolveAppConnectionString(conn, BANANA.APPS_DB_ADMIN_URL, undefined, infraEnv("banana")), conn);
  // Whereas the default account rewrites to its private host, as before.
  assert.match(resolveAppConnectionString(conn, DEFAULT_ACCOUNT.APPS_DB_ADMIN_URL, undefined, infraEnv(null)), /@default-db-private:5432\/tc_org_abc$/);
});
