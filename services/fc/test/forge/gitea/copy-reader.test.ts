import { test } from "node:test";
import assert from "node:assert/strict";
import { makeCopyReader, COPY_TEAM } from "../../../src/lib/forge/gitea/copy-reader.js";
import { appRepoName, GITEA_AUTH_KIND, giteaOrgName } from "../../../src/lib/forge/gitea/client.js";

const id = "01234567-1234-1234-1234-123456789012";
const config = { url: "https://git", token: "bot", owner: "legacy" };
const env = {
  GITEA_APP_COPY_READ_TOKEN: "reader",
  GITEA_APP_COPY_READ_LOGIN: "copyreader",
  GITEA_APP_COPY_READ_ID: "7",
  GITEA_APP_COPY_READ_SINCE: "2026-12-01T00:00:00Z",
};
function fixture(owner = giteaOrgName(id)) {
  const name = appRepoName(id);
  const full_name = owner + "/" + name;
  const repo = {
    id: 33,
    full_name,
    private: true,
    archived: false,
    empty: false,
    ssh_url: "git@git:" + full_name + ".git",
  };
  const app = { id, org_id: id, created_at: "2026-12-28T00:00:00Z", slug: "example", provision_status: "ready" };
  const record = { app_id: id, remote_url: repo.ssh_url, auth_kind: GITEA_AUTH_KIND };
  const lifecycle = { deleting: false };
  const admin = {
    from(table: string) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle() {
          return {
            data:
              table === "apps"
                ? app
                : table === "app_lifecycle_operations"
                  ? lifecycle.deleting
                    ? { id }
                    : null
                  : record,
          };
        },
      };
    },
  };
  const user = { login: "copyreader", id: 7, is_admin: false };
  const team = {
    id: 5,
    name: COPY_TEAM,
    permission: "read",
    units: ["repo.code"],
    units_map: { "repo.code": "read" },
    includes_all_repositories: false,
    can_create_org_repo: false,
  };
  const permissions = { pull: true, push: false, admin: false };
  const members = [user];
  const writes: string[] = [];
  let attached = false;
  const request: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.slice(7);
    const method = init?.method ?? "GET";
    assert.equal(init?.redirect, "error");
    const reader = new Headers(init?.headers).get("authorization") === "token reader";
    if (method !== "GET") {
      assert.equal(reader, false);
      writes.push(method + " " + path);
    }
    if (new URL(String(input)).searchParams.get("page") === "2") return Response.json([]);
    if (path === "/user") return Response.json(user);
    if (path === "/repos/" + full_name) {
      if (reader && !attached) return new Response(null, { status: 404 });
      return Response.json({ ...repo, permissions });
    }
    if (path === "/orgs/" + owner + "/teams") return Response.json([team]);
    if (path === "/teams/5/members") return Response.json(members);
    if (path === "/teams/5/repos") return Response.json(attached ? [repo] : []);
    if (path === "/teams/5/repos/" + full_name) {
      if (method === "GET") return attached ? Response.json(repo) : new Response(null, { status: 404 });
      attached = method === "PUT";
      return new Response(null, { status: 204 });
    }
    throw Error(path);
  };
  const reader = makeCopyReader(config, env, request)!;
  return {
    repo,
    lifecycle,
    app,
    record,
    user,
    team,
    members,
    permissions,
    writes,
    admin,
    reader,
    request,
    run: () => reader.sync(admin, id, AbortSignal.timeout(3000)),
  };
}

for (const owner of ["legacy", giteaOrgName(id)])
  test("only the exact repo is attached once under " + owner, async () => {
    const f = fixture(owner);
    await f.run();
    await f.run();
    assert.deepEqual(f.writes, ["PUT /teams/5/repos/" + f.repo.full_name]);
  });

test("unsafe team, membership or token never receives a grant", async () => {
  for (const change of [
    (f) => (f.team.includes_all_repositories = true),
    (f) => (f.team.can_create_org_repo = true),
    (f) => f.team.units.push("repo.pulls"),
    (f) => (f.team.units_map["repo.code"] = "write"),
    (f) => f.members.push({ ...f.user, id: 8 }),
    (f) => f.user.id++,
    (f) => (f.user.is_admin = true),
    (f) => (f.user.login = "someone"),
    (f) => (f.repo.archived = true),
    (f) => (f.repo.private = false),
  ] as ((f: ReturnType<typeof fixture>) => unknown)[]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.writes, []);
  }
});

test("skip error, import, foreign owner and wrong repository", async () => {
  for (const key of ["error", "import", "owner", "repo"]) {
    const f = fixture(key === "owner" ? "other" : "legacy");
    if (key === "error") f.app.provision_status = "error";
    if (key === "import") f.record.auth_kind = null;
    if (key === "repo") f.record.remote_url += ".other";
    await f.run();
    assert.deepEqual(f.writes, []);
  }
});

test("failed effective permission check undoes only the new binding and can retry", async () => {
  const f = fixture();
  f.permissions.push = true;
  await assert.rejects(f.run());
  f.permissions.push = false;
  await f.run();
  assert.deepEqual(
    f.writes.map((w) => w.split(" ")[0]),
    ["PUT", "DELETE", "PUT"],
  );
});

test("token alone never enables grants", () => {
  assert.equal(makeCopyReader(config, { GITEA_APP_COPY_READ_TOKEN: "reader" }), undefined);
});

test("periodic repair continues after a failure and retries next pass", async () => {
  const f = fixture("legacy");
  const db = {
    from: () => ({
      select() {
        return this;
      },
      eq() {
        return this;
      },
      order() {
        return this;
      },
      limit() {
        return this;
      },
      gt() {
        return this;
      },
      abortSignal() {
        return { data: [{ app_id: id }, { app_id: "other" }] };
      },
    }),
  };
  const seen: string[] = [];
  const { makeReaderSweep } = await import("../../../src/lib/forge/gitea/copy-reader.js");
  const sweep = makeReaderSweep(async (_db, appId) => {
    seen.push(appId);
    if (seen.length === 1) throw Error("offline");
    if (appId === id) await f.run();
  });
  assert.equal((await sweep(db, Date.now() + 1000)).failed, 1);
  assert.equal((await sweep(db, Date.now() + 1000)).failed, 0);
  assert.deepEqual(seen, [id, "other", id, "other"]);
  assert.equal(f.writes.length, 1);
});

test("do not race a delete or leave the repo attached when deletion starts during PUT", async () => {
  const f = fixture();
  f.lifecycle.deleting = true;
  await f.run();
  assert.deepEqual(f.writes, []);
  f.lifecycle.deleting = false;
  const reader = makeCopyReader(config, env, async (input, init) => {
    if (init?.method === "PUT") f.lifecycle.deleting = true;
    return f.request(input, init);
  });
  await assert.rejects(reader.sync(f.admin, id, AbortSignal.timeout(1000)));
  assert.deepEqual(
    f.writes.map((w) => w.split(" ")[0]),
    ["PUT", "DELETE"],
  );
});

test("source operations reject a mismatch even if the wrong account has read access", async () => {
  const f = fixture();
  f.user.id++;
  await assert.rejects(f.reader.verifyIdentity(AbortSignal.timeout(1000)), /identity/);
});

test("historical grants require the exact owner/name and numeric repository id", async () => {
  const f = fixture();
  f.app.created_at = "2025-01-01T00:00:00Z";
  const run = (approved: string) =>
    makeCopyReader(config, { ...env, GITEA_APP_COPY_READ_REPOS: approved }, f.request)!.sync(
      f.admin,
      id,
      AbortSignal.timeout(1000),
    );
  await f.run();
  await run(f.repo.full_name + "#34");
  await run("other/" + appRepoName(id) + "#33");
  assert.deepEqual(f.writes, []);
  await run(f.repo.full_name + "#33");
  assert.equal(f.writes.length, 1);
});

test("no implicit opt-in, no QA grants, no second-page members", async () => {
  const f = fixture();
  await makeCopyReader(config, { ...env, GITEA_APP_COPY_READ_SINCE: "" }, f.request)!.sync(
    f.admin,
    id,
    AbortSignal.timeout(1000),
  );
  f.app.slug = "qa-a1-copy-example";
  await f.run();
  assert.deepEqual(f.writes, []);
  f.app.slug = "example";
  const reader = makeCopyReader(config, env, async (input, init) => {
    if (String(input).includes("/members?limit=50&page=2")) return Response.json([{ id: 88, login: "unrelated" }]);
    if (String(input).includes("page=3")) return Response.json([]);
    return f.request(input, init);
  })!;
  await assert.rejects(reader.sync(f.admin, id, AbortSignal.timeout(1000)));
  assert.deepEqual(f.writes, []);
});

test("concurrent repair shares the grant and independent cleanup removes only the exact repo", async () => {
  const f = fixture();
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.writes.length, 1);
  await f.reader.detach(giteaOrgName(id), id, AbortSignal.timeout(1000));
  await f.reader.detach(giteaOrgName(id), id, AbortSignal.timeout(1000));
  assert.deepEqual(
    f.writes.map((w) => w.split(" ")[0]),
    ["PUT", "DELETE"],
  );
});

test("a lost PUT response is reconciled before retry", async () => {
  const f = fixture();
  const reader = makeCopyReader(config, env, async (input, init) => {
    const res = await f.request(input, init);
    if (init?.method === "PUT") throw Error("response lost");
    return res;
  })!;
  await assert.rejects(reader.sync(f.admin, id, AbortSignal.timeout(1000)));
  await f.run();
  assert.deepEqual(
    f.writes.map((w) => w.split(" ")[0]),
    ["PUT", "DELETE", "PUT"],
  );
});
