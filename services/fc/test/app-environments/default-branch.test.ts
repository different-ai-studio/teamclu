import { test } from "node:test";
import assert from "node:assert/strict";
import { environmentBranches } from "../../src/lib/forge/environment-branches.js";
import { makeEnvironmentManagementRepo } from "../../src/lib/app-environments/management.js";
import { bindDefaultBranch } from "../../src/lib/app-environments/default-branch.js";

const appId = "10000000-0000-4000-8000-000000000001";
const initial = "30000000-0000-4000-8000-000000000003";
const fullName = "owner/tc-app-" + appId;
const hostedRemote = { remoteUrl: "git@forge.test:" + fullName + ".git", authKind: "gitea_deploy_key" };
const root = "https://forge.test/api/v1/repos/" + fullName;
const config = { GITEA_URL: "https://forge.test", GITEA_TOKEN: "fixture", GITEA_OWNER: "owner" };

function fixture(over: Record<string, any> = {}) {
  const s: Record<string, any> = {
    branch: null, revision: 4, frozen: false, mapped: initial, admins: ["caller"], level: "admin",
    creator: "owner", conflict: false, race: null, remote: hostedRemote,
    repo: { id: 31, full_name: fullName, default_branch: "trunk", empty: false },
    head: true, forgeStatus: 200, reads: 0, calls: [] as string[], ...over,
  };
  const item = () => ({ appEnvironmentId: initial, code: "default", name: "default", branch: s.branch,
    bindingRevision: String(s.revision), lifecycle: "active", frozen: s.frozen });
  const page = () => ({ items: [item()], defaultEnvironmentId: initial, defaultWorkEnvironmentId: initial });
  const service = {
    from(table: string) {
      s.calls.push(table);
      const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: table === "apps"
        ? { created_by_user_id: s.creator } : { initial_environment_id: s.mapped } }) };
      return q;
    },
    async rpc(name: string, args: any) {
      if (name === "app_access_for_user") {
        assert.deepEqual(args, { p_app_id: appId, p_user_id: "caller" });
        return { data: [{ level: s.level }] };
      }
      const { p_caller_user_id: user, p_operation: op, p_input: input } = args;
      s.calls.push(op + ":" + user);
      if (name === "manage_app_environment") {
        assert.equal(op, "list");
        return { data: page() };
      }
      assert.equal(name, "manage_app_environment_branch");
      assert.equal(input.appEnvironmentId, initial);
      assert.ok(input.branch);
      if (!s.admins.includes(user)) return { error: { code: "PT403" } };
      if (s.conflict || input.expectedBindingRevision !== String(s.revision)) return { error: { code: "PT409" } };
      if (op === "inspect") return { data: { remote: s.remote, revision: String(s.revision) } };
      assert.deepEqual(input.remote, s.remote);
      assert.equal(input.revision, String(s.revision));
      s.branch = input.branch;
      s.revision++;
      return { data: item() };
    },
  };
  const request = (async (url: string) => {
    s.reads++;
    if (s.race) { s.branch = s.race; s.revision++; s.race = null; }
    if (s.forgeStatus !== 200) return new Response(null, { status: s.forgeStatus });
    if (url === root) return Response.json(s.repo);
    assert.equal(url, root + "/branches/trunk");
    return s.head ? Response.json({ name: "trunk", commit: { id: "a".repeat(40) } }) : new Response(null, { status: 404 });
  }) as typeof fetch;
  const forge = { environmentBranches: async (row: any) => environmentBranches(row, "fixture", config, request) };
  const repo = makeEnvironmentManagementRepo({
    getCurrentUser: async () => ({ data: { user: { id: "caller" } } }),
    serviceRoleClient: async () => service, forge,
  });
  const list = async () => ((await repo.manageAppEnvironment({ appId, operation: "list", input: {} })) as any).items[0];
  return { s, list, page, service, forge };
}

test("listing binds the empty initial environment to the repository default branch once", async () => {
  const { s, list } = fixture();
  const bound = await list();
  assert.equal(bound.branch, "trunk");
  assert.equal(bound.bindingRevision, "5");
  s.calls.length = 0;
  s.reads = 0;
  assert.equal((await list()).branch, "trunk");
  assert.deepEqual(s.calls, ["list:caller"]);
  assert.equal(s.reads, 0);
});

test("writers and delegated agents bind under the creator and read back as themselves", async () => {
  for (const level of ["write", "admin"]) {
    const { s, list } = fixture({ admins: ["owner"], level });
    assert.equal((await list()).branch, "trunk");
    assert.deepEqual(s.calls.slice(-2), ["patch:owner", "list:caller"]);
  }
  for (const over of [{ level: "read" }, { creator: null }, { admins: [] }]) {
    const { s, list } = fixture({ admins: ["owner"], level: "write", ...over });
    assert.equal((await list()).branch, null);
    assert.equal(s.reads, 0);
  }
});

test("a concurrent choice wins and is returned", async () => {
  const { list } = fixture({ race: "release" });
  assert.equal((await list()).branch, "release");
});

test("anything that prevents binding leaves the list intact", async () => {
  const cases = [
    { frozen: true }, { mapped: "other" }, { conflict: true }, { head: false }, { forgeStatus: 500 },
    { repo: { id: 31, full_name: fullName, default_branch: "trunk", empty: true } },
    { repo: { id: 31, full_name: fullName } },
    { remote: { remoteUrl: "https://github.com/example/demo.git", authKind: "https_token" } },
  ];
  for (const over of cases) {
    const { s, list } = fixture(over);
    assert.equal((await list()).branch, null, JSON.stringify(over));
    assert.ok(!s.calls.some((c: string) => c.startsWith("patch")));
  }
});

test("a slow forge does not hold the list", async () => {
  const { s, page, service } = fixture();
  const forge = { environmentBranches: () => new Promise<never>(() => {}) };
  assert.equal(await bindDefaultBranch(appId, page(), { userId: "caller", service, forge }, 10), false);
  assert.equal(s.branch, null);
});

test("maintenance modes keep listing read-only", async () => {
  const previous = process.env.APPS_MANAGEMENT_MODE;
  try {
    for (const mode of ["drain", "paused"]) {
      process.env.APPS_MANAGEMENT_MODE = mode;
      const { s, list } = fixture();
      assert.equal((await list()).branch, null);
      assert.deepEqual(s.calls, ["list:caller"]);
    }
  } finally {
    if (previous === undefined) delete process.env.APPS_MANAGEMENT_MODE;
    else process.env.APPS_MANAGEMENT_MODE = previous;
  }
});
