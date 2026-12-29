import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptLegacySession, resolveEntry } from "../../src/lib/app-environments/entry.js";
import { makeSupabaseVanityLookup } from "../../src/lib/apps-vanity.js";
import { makeSupabaseLoginAppLookup } from "../../src/lib/apps-login-service.js";
import { appOrigins } from "../../src/lib/apps-public-host.js";
import { makeSupabaseTraefikDomainLookup } from "../../src/lib/apps-traefik-provider.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";

const appId = "188fea38-2222-4333-8444-555555555555";
const initialId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const code = "e-0123456789ab";
const origin = "https://e-0123456789ab.apps.test";
const env = { APPS_PUBLIC_DOMAIN: "apps.test" };

function fixture(mode = "environment_code") {
  const initial = { id: initialId, app_id: appId, lifecycle: "active", code };
  const mapping = { app_id: appId, initial_environment_id: initialId, phase: "active", app_environments: initial };
  const row = { id: appId, slug: "demo", name: "demo", team_id: "team-1", created_by_actor_id: "actor-app-1",
    app_code: "a-0123456789ab", uses_app_code_domain: true, function_naming_mode: mode,
    custom_domain: "demo.example.org", custom_domain_verified_at: "2026-01-02T00:00:00Z",
    default_environment_id: otherId, default_work_environment_id: otherId, multi_environment_enabled_at: null,
    auth_mode: "platform", deployed_auth_mode: "none", fc_status: "live", app_environment_migrations: mapping,
    env_updated_at: "2026-01-02T00:00:00Z", env_deployed_at: "2026-01-01T00:00:00Z" };
  const state = { apps: [row], app_environments: [initial, { ...initial, id: otherId, code: "e-0123456789ac" }],
    app_environment_migrations: [mapping] };
  const db = appsSupabase({ sharedState: state });
  const rpc = db.rpc.bind(db);
  db.rpc = async (name, args) => name !== "runtime_entry" ? rpc(name, args) : {
    data: { ...row, initial_environment_id: initialId, app_environment_id: initial.id,
      session_version:"0", multi:false, code:initial.code }, error:null,
  };
  return { db, row, initial, mapping };
}

test("a1_entry legacy signature is scoped to the verified App and its immutable initial identity", () => {
  assert.equal(acceptLegacySession(appId, otherId, initialId), false);
  assert.equal(acceptLegacySession(appId, initialId, initialId), true);
  assert.equal(acceptLegacySession("", initialId, initialId), false);
});

test("a1_entry preserves migrated aliases, current policy and verified custom domain through default changes", async () => {
  const { db, row, mapping } = fixture("app_code");
  const lookup = makeSupabaseVanityLookup(() => db, env);
  for (const host of ["a-0123456789ab.apps.test", "demo-188fea38.apps.test", "demo.example.org"]) {
    assert.deepEqual(await resolveEntry(host, lookup, env), { appId, appEnvironmentId: initialId, environmentId: initialId, origin: "https://" + host });
    assert.equal((await lookup(host))?.authMode, "platform");
  }
  assert.equal(await lookup("e-0123456789ab.apps.test"), null);
  mapping.phase = "shadow";
  assert.equal((await resolveEntry("demo-188fea38.apps.test", lookup, env))?.environmentId, null);
  row.auth_mode = "none";
  assert.equal((await lookup("demo-188fea38.apps.test"))?.authMode, "none");
});

test("a1_entry environment code, login and Traefik agree; unknown, stale and non-initial hosts fail closed", async () => {
  const { db, initial } = fixture();
  const lookup = makeSupabaseVanityLookup(() => db, env);
  assert.deepEqual(await resolveEntry("E-0123456789AB.apps.test:443", lookup, env), { appId, appEnvironmentId: initialId, environmentId: initialId, origin });
  for (const host of ["e-0123456789ac.apps.test", "e-0123456789ad.apps.test", "demo-188fea38.apps.test", "a-0123456789ab.apps.test"]) {
    assert.equal(await lookup(host), null);
  }
  assert.deepEqual(appOrigins((await makeSupabaseLoginAppLookup(() => db)(appId))!, env), [origin, "https://demo.example.org"]);
  assert.deepEqual(await makeSupabaseTraefikDomainLookup(() => db, env)(),
    [{ domain: "demo.example.org", vanityHost: "e-0123456789ab.apps.test" }]);
  initial.lifecycle = "disabled";
  await assert.rejects(lookup("e-0123456789ab.apps.test"), { code: "app_environment_unavailable" });
});

test("a1_entry authorized list, detail, origin check and DNS project initial Code and keep pending drafts", async t => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = env.APPS_PUBLIC_DOMAIN;
  t.after(() => { if (previous == null) delete process.env.APPS_PUBLIC_DOMAIN; else process.env.APPS_PUBLIC_DOMAIN = previous; });
  const { db } = fixture();
  let checked: string | undefined;
  const repo = appsRepo(db, { readAppOriginSecurity: async (row: any) => { checked = row.environment_code; } });
  for (const view of [(await repo.listAppsPage({ teamId: "team-1" })).items[0], await repo.getApp(appId)]) {
    assert.equal(view.publicUrl, origin);
    assert.equal(view.appCodeUrl, null);
    assert.equal(view.usesAppCodeDomain, false);
    assert.equal(view.authModePendingRedeploy, true);
    assert.equal(view.envPendingRedeploy, true);
  }
  assert.equal(checked, code);
  const domain = await repo.getAppCustomDomain(appId);
  assert.equal(domain.dns[0].value, "e-0123456789ab.apps.test");
});

test("a1_entry never treats a lost mapping with default references as an unmigrated app", async () => {
  const { db, row } = fixture("legacy");
  Reflect.deleteProperty(row, "app_environment_migrations");
  await assert.rejects(makeSupabaseVanityLookup(() => db, env)("demo-188fea38.apps.test"),
    { code: "app_environment_unavailable" });
});

test("a1_entry a miss before creation cannot mask an environment host; updated policy is read each time", async t => {
  const { makeVanityLookup, __resetVanityCache } = await import("../../src/lib/apps-vanity.js");
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = env.APPS_PUBLIC_DOMAIN;
  t.after(() => {
    __resetVanityCache();
    if (previous == null) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  });
  const { db, row, initial } = fixture();
  const lookup = makeVanityLookup({ getServiceRoleClient: () => db });
  initial.code = "e-0123456789ad";
  assert.equal(await lookup("e-0123456789ab.apps.test"), null);
  initial.code = code;
  assert.equal((await lookup("e-0123456789ab.apps.test"))?.authMode, "platform");
  row.auth_mode = "none";
  assert.equal((await lookup("e-0123456789ab.apps.test"))?.authMode, "none");
});

test("a1_entry a common legacy slug resolves past the first fifty owners and duplicate prefixes stay closed", async () => {
  const { row, db: source } = fixture("legacy");
  const rows = Array.from({ length: 60 }, (_, i) => ({ ...row, id: "00000000-0000-4000-8000-" + String(i).padStart(12, "0") }));
  rows.push(row);
  const db = { rpc: source.rpc, from() {
    let hits = rows;
    const q = {
      select() { return q; },
      eq(key: "slug", value: string) { hits = hits.filter(r => r[key] === value); return q; },
      gte(key: "id", value: string) { hits = hits.filter(r => r[key] >= value); return q; },
      lte(key: "id", value: string) { hits = hits.filter(r => r[key] <= value); return q; },
      limit(size: number) { return { data: hits.slice(0, size) }; },
    };
    return q;
  } };
  const lookup = makeSupabaseVanityLookup(() => db, env);
  assert.equal((await lookup("demo-188fea38.apps.test"))?.id, appId);
  rows.push({ ...row, id: "188fea38-2222-4333-8444-555555555556" });
  assert.equal(await lookup("demo-188fea38.apps.test"), null);
});

test("a1_entry a PostgREST relationship error only falls back on a proven pre-expansion database", async () => {
  let expanded = false;
  const db = { from() {
    let selection = "";
    const q = {
      select(columns: string) { selection = columns; return q; },
      eq() { return q; },
      limit() {
        if (selection === "default_environment_id") {
          return expanded ? { data: [] } : { error: { code: "42703", message: "column apps.default_environment_id does not exist" } };
        }
        if (selection.includes("app_environment_migrations(")) return { error: { code: "PGRST200", message: "missing relationship" } };
        return { data: [{ id: appId, slug: "demo", function_naming_mode: "legacy" }] };
      },
    };
    return q;
  } };
  const lookup = makeSupabaseVanityLookup(() => db, env);
  assert.deepEqual(await resolveEntry("demo-188fea38.apps.test", lookup, env),
    { appId, appEnvironmentId: null, environmentId: null, origin: "https://demo-188fea38.apps.test" });
  expanded = true;
  await assert.rejects(lookup("demo-188fea38.apps.test"), /missing relationship/);
});
