import { test } from "node:test";
import assert from "node:assert/strict";
import { handleBusinessApiRequest } from "../src/lib/business-api.js";
import {
  deriveLoginMode,
  readCapabilityPackConnector,
  readCapabilityPackWrite,
} from "../src/lib/validation/capability-pack.js";

function fakeRepo(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string, result: unknown = null) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(result);
    };
  return {
    calls,
    listTeamCapabilityPacks: record("listTeamCapabilityPacks", []),
    getTeamCapabilityPack: record("getTeamCapabilityPack", { slug: "wecom" }),
    createTeamCapabilityPack: record("createTeamCapabilityPack", { slug: "wecom" }),
    updateTeamCapabilityPack: record("updateTeamCapabilityPack", { slug: "wecom" }),
    deleteTeamCapabilityPack: record("deleteTeamCapabilityPack"),
    installTeamCapabilityPack: record("installTeamCapabilityPack", { slug: "wecom" }),
    uninstallTeamCapabilityPack: record("uninstallTeamCapabilityPack"),
    ...overrides,
  };
}

function request(overrides: Record<string, unknown>, repo: unknown) {
  return handleBusinessApiRequest(
    {
      headers: { Authorization: "Bearer caller-token" },
      ...overrides,
    } as never,
    { createRepository: () => repo } as never,
  );
}

const wecomConnector = {
  key: "wecom-cli",
  npmPackage: "@wecom/cli",
  lockedVersion: "1.3.4",
  detectBin: "wecom-cli",
  detectArgs: ["--version"],
  minVersion: "1.2.1",
  loginCheckArgs: ["auth", "show", "--status"],
  loginArgs: ["auth", "init", "--noninteractive", "--output-qrcode"],
  source: "npm" as const,
  registryUrl: null,
};

test("GET /v1/teams/:id/capability-packs returns the catalog", async () => {
  const repo = fakeRepo({
    listTeamCapabilityPacks: async () => [
      { slug: "wecom", installed: false },
      { slug: "other", installed: true },
    ],
  });
  const res = await request(
    { httpMethod: "GET", path: "/v1/teams/team-1/capability-packs" },
    repo,
  );
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.items.length, 2);
  assert.equal(body.items[0].installed, false);
});

test("POST creates a pack and returns 201", async () => {
  const repo = fakeRepo();
  const payload = {
    slug: "wecom",
    displayName: "企业微信",
    summary: "一次安装",
    skills: [{ slug: "wecomcli-doc", version: 1 }],
    connectors: [wecomConnector],
  };
  const res = await request(
    {
      httpMethod: "POST",
      path: "/v1/teams/team-1/capability-packs",
      body: JSON.stringify(payload),
    },
    repo,
  );
  assert.equal(res.statusCode, 201);
  assert.equal(repo.calls[0].method, "createTeamCapabilityPack");
  assert.equal(repo.calls[0].args[0], "team-1");
});

test("PUT install rejects actorId", async () => {
  const repo = fakeRepo();
  const res = await request(
    {
      httpMethod: "PUT",
      path: "/v1/teams/team-1/capability-packs/wecom/install",
      body: JSON.stringify({ actorId: "agent-1" }),
    },
    repo,
  );
  assert.equal(res.statusCode, 400);
  assert.equal(repo.calls.length, 0);
});

test("PUT install is self-only and passes the slug", async () => {
  const repo = fakeRepo();
  const res = await request(
    { httpMethod: "PUT", path: "/v1/teams/team-1/capability-packs/wecom/install" },
    repo,
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(repo.calls[0], {
    method: "installTeamCapabilityPack",
    args: ["team-1", "wecom"],
  });
});

test("DELETE install is self-only", async () => {
  const repo = fakeRepo();
  const res = await request(
    { httpMethod: "DELETE", path: "/v1/teams/team-1/capability-packs/wecom/install" },
    repo,
  );
  assert.equal(res.statusCode, 204);
  assert.equal(repo.calls[0].method, "uninstallTeamCapabilityPack");
});

test("a connector version must be an exact semver", () => {
  assert.throws(
    () => readCapabilityPackConnector({ ...wecomConnector, lockedVersion: "^1.3.4" }),
    (err: any) => err.statusCode === 400 && /exact semver/.test(err.message),
  );
  assert.throws(
    () => readCapabilityPackConnector({ ...wecomConnector, lockedVersion: "latest" }),
    (err: any) => err.statusCode === 400,
  );
  const ok = readCapabilityPackConnector(wecomConnector);
  assert.equal(ok.npmPackage, "@wecom/cli");
  assert.equal(ok.source, "npm");
});

test("a connector cannot name an arbitrary registry or a path as its bin", () => {
  assert.throws(
    () => readCapabilityPackConnector({ ...wecomConnector, registryUrl: "https://evil.example/npm" }),
    (err: any) => err.statusCode === 400,
  );
  assert.throws(
    () => readCapabilityPackConnector({ ...wecomConnector, detectBin: "../wecom-cli" }),
    (err: any) => err.statusCode === 400,
  );
  assert.throws(
    () =>
      readCapabilityPackConnector({
        ...wecomConnector,
        loginArgs: ["auth", "init\nrm"],
      }),
    (err: any) => err.statusCode === 400,
  );
});

test("a pack needs a skill or a connector, and cannot list a skill twice", () => {
  assert.throws(
    () =>
      readCapabilityPackWrite(
        { slug: "empty", displayName: "Empty", skills: [], connectors: [] },
        { partial: false },
      ),
    (err: any) => err.statusCode === 400,
  );
  const ops = readCapabilityPackWrite(
    { slug: "ops-mcp", displayName: "Ops MCP", summary: "只读", skills: [], connectors: [] },
    { partial: false },
  );
  assert.deepEqual(ops.skills, []);
  assert.deepEqual(ops.connectors, []);
  for (const slug of ["jianying", "notion", "linear", "canva"]) {
    const pack = readCapabilityPackWrite(
      { slug, displayName: slug, summary: "", skills: [], connectors: [] },
      { partial: false },
    );
    assert.equal(pack.slug, slug);
  }
  assert.throws(
    () =>
      readCapabilityPackWrite(
        {
          slug: "dup",
          displayName: "Dup",
          skills: [
            { slug: "wecomcli-doc", version: 1 },
            { slug: "wecomcli-doc", version: 2 },
          ],
          connectors: [],
        },
        { partial: false },
      ),
    (err: any) => err.statusCode === 400 && /twice/.test(err.message),
  );
});

test("a connector without loginMode is read the way its argv says", () => {
  assert.equal(readCapabilityPackConnector(wecomConnector).loginMode, "qrcode");
  assert.equal(
    readCapabilityPackConnector({ ...wecomConnector, loginArgs: ["login"] }).loginMode,
    "browser",
  );
  assert.equal(
    readCapabilityPackConnector({ ...wecomConnector, loginArgs: [] }).loginMode,
    "token",
  );
  assert.equal(
    readCapabilityPackConnector({ ...wecomConnector, loginArgs: [], loginCheckArgs: [] }).loginMode,
    "none",
  );
  assert.equal(deriveLoginMode([], []), "none");
});

test("loginMode must agree with the login argv", () => {
  const bad = (patch: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(
      () => readCapabilityPackConnector({ ...wecomConnector, ...patch }),
      (err: any) => err.statusCode === 400 && pattern.test(err.message),
    );
  bad({ loginMode: "magic" }, /loginMode must be one of/);
  bad({ loginMode: "qrcode", loginArgs: ["login"] }, /--output-qrcode/);
  bad({ loginMode: "browser" }, /use loginMode qrcode/);
  bad({ loginMode: "device_code", loginArgs: [] }, /needs loginArgs/);
  bad({ loginMode: "token" }, /loginArgs must be empty/);
  bad({ loginMode: "none", loginArgs: [] }, /must be empty/);
  bad({ loginMode: "browser", loginArgs: ["login"], loginCheckArgs: [] }, /needs loginCheckArgs/);

  const wrangler = readCapabilityPackConnector({
    ...wecomConnector,
    key: "wrangler",
    npmPackage: "wrangler",
    detectBin: "wrangler",
    loginMode: "browser",
    loginCheckArgs: ["whoami"],
    loginArgs: ["login"],
  });
  assert.equal(wrangler.loginMode, "browser");
  const token = readCapabilityPackConnector({
    ...wecomConnector,
    loginMode: "token",
    loginArgs: [],
    loginCheckArgs: [],
  });
  assert.equal(token.loginMode, "token");
  assert.equal(
    readCapabilityPackConnector({
      ...wecomConnector,
      loginMode: "device_code",
      loginArgs: ["auth", "login", "--device"],
    }).loginMode,
    "device_code",
  );
});

test("phase 1 rejects a non-npm connector source", () => {
  assert.throws(
    () => readCapabilityPackConnector({ ...wecomConnector, source: "mcp" }),
    (err: any) => err.statusCode === 400 && /npm/.test(err.message),
  );
});
