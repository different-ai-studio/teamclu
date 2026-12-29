import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { registerAppGitRoutes } from "../../src/lib/forge/git-routes.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { environmentImageTag } from "../../src/lib/provisioning/apps-registry.js";
import { aliyunReleaseArchives } from "../../src/lib/app-platform/aliyun/index.js";
import { getAppsS3Client, sealOssArchive } from "../../src/lib/app-platform/aliyun/oss.js";

const appId = "10000000-0000-4000-8000-000000000001";
const environmentId = "20000000-0000-4000-8000-000000000002";
const attemptId = "30000000-0000-4000-8000-000000000003";
const sourcePin = {
  appId,
  appEnvironmentId: environmentId,
  branch: "team/test",
  bindingRevision: "3",
  repositoryId: "github:42",
  commitSha: "a".repeat(40),
  treeSha: "b".repeat(40),
};
const fence = { appId, environmentId, attemptId, token: "fixture", generation: "2", operationId: "op" };
const artifactKey = "env-deployments/" + environmentId + "/" + attemptId + "/code.zip";
const digest = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
const declaration = {
  start: { args: [], port: 9000, layers: [], fcRuntime: "custom.debian10", command: ["./run", "app"] },
  build: { kind: "node" },
};
const migrations = [{ name: "1_initial.sql", sql: "select 1;\n" }];
const buildProof = {
  commitSha: sourcePin.commitSha,
  treeSha: sourcePin.treeSha,
  buildInputDigest: digest("inputs"),
  declarationDigest: digest(
    '{"build":{"kind":"node"},"start":{"args":[],"command":["./run","app"],"fcRuntime":"custom.debian10","layers":[],"port":9000}}',
  ),
  migrationDigest: digest(JSON.stringify(migrations)),
  artifactDigest: digest("bytes"),
};
const receipt = { attemptId, sourcePin, declaration, migrations, buildProof };

test("git-head resolves only the exact target, rejects duplicates, gateway and branch overrides", async () => {
  const api = new Hono();
  const calls = [];
  const repository = {
    async resolveBuildSource(t) {
      calls.push(t);
      return sourcePin;
    },
  };
  registerAppGitRoutes(
    createHonoRouterAdapter(api, { createRepository: () => repository, createAuthRepository: () => ({}) }),
  );
  const query = "appEnvironmentId=" + environmentId;
  const get = (q: string) =>
    api.request("/v1/apps/" + appId + "/git-head?" + q, { headers: { authorization: "Bearer fixture" } });
  for (const q of [
    query + "&" + query,
    query + "&branch=main",
    query + "&gatewayEnvironmentId=x",
    "appEnvironmentId=x",
  ])
    assert.equal((await get(q)).status, 400, q);
  assert.deepEqual(await (await get(query)).json(), {
    sha: sourcePin.commitSha,
    branch: sourcePin.branch,
    deployedSha: null,
    undeployedCommits: null,
    sourcePin,
  });
  assert.deepEqual(calls, [{ appId, appEnvironmentId: environmentId }]);
});

test("git-head never falls back to default after multi-environment activation", async () => {
  const repo = appsRepo(
    appsSupabase({
      calls: [],
      sharedState: {
        app_environments: [],
        apps: [
          {
            id: appId,
            default_environment_id: environmentId,
            default_work_environment_id: null,
            multi_environment_enabled_at: "2026-12-29",
          },
        ],
      },
    }),
  );
  await assert.rejects(repo.getAppGitHead(appId), { code: "app_environment_required" });
});

const policy = JSON.stringify({
  Version: "1",
  Statement: [
    {
      Effect: "Deny",
      Principal: ["*"],
      Action: ["oss:PutObject", "oss:DeleteObject"],
      Resource: ["acs:oss:*:*:releases/*"],
      Condition: { StringNotEquals: { "acs:PrincipalARN": "fixture-publisher" } },
    },
  ],
});

async function fixture() {
  const { environmentArtifacts } = await import("../../src/lib/app-environments/artifact-proof.js");
  const oss = {
    env: { APPS_RELEASE_OSS_BUCKET: "releases", APPS_RELEASE_OSS_POLICY_SHA256: digest(policy) },
    bucket: "artifacts",
    accessKeyId: "fixture",
    accessKeySecret: "fixture",
    region: "cn-hangzhou",
    forcePathStyle: false,
    endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  };
  const client = getAppsS3Client(oss);
  const state = {
    versions: ["stage-1"],
    remote: { ...sourcePin },
    writes: 0,
    reads: 0,
    versioning: "Enabled",
    sealed: "",
    version: "stage-1",
    staged: "bytes",
    afterRead: () => {},
    corrupt: false,
    releaseStatus: undefined,
    policy,
    acl: "private",
    releaseOwner: "1234567890123456",
    httpStatus: 200,
  };
  client.send = async (cmd: any) => {
    const { Key, Prefix, VersionId, Body, IfNoneMatch, Bucket } = cmd.input;
    assert.ok(Bucket === "releases" || Bucket === oss.bucket);
    switch (cmd.constructor.name) {
      case "GetBucketAclCommand":
        return {
          Owner: { ID: state.releaseOwner },
          Grants:
            state.acl === "private"
              ? [{ Grantee: { ID: state.releaseOwner, Type: "CanonicalUser" }, Permission: "FULL_CONTROL" }]
              : state.acl
                ? [{ Grantee: { Type: "Group", URI: "AllUsers" }, Permission: "WRITE" }]
                : undefined,
        };
      case "GetBucketPolicyCommand":
        return { Policy: state.policy };
      case "GetBucketLocationCommand":
        return { LocationConstraint: "oss-cn-hangzhou" };
      case "GetBucketVersioningCommand":
        return {
          Status: Bucket === oss.bucket ? state.versioning : state.releaseStatus,
          $metadata: { httpStatusCode: state.httpStatus },
        };
      case "HeadObjectCommand":
        assert.equal(Bucket, "releases");
        if (!state.sealed) throw Object.assign(Error(), { $metadata: { httpStatusCode: 404 } });
        return { ContentLength: 5 };
      case "ListObjectVersionsCommand": {
        assert.equal(Bucket, oss.bucket);
        assert.equal(Prefix, artifactKey);
        const ids = state.versions;
        return {
          IsTruncated: false,
          Versions: ids.map((VersionId) => ({ Key: Prefix, VersionId, IsLatest: true, Size: 5 })),
        };
      }
      case "GetObjectCommand": {
        state.reads++;
        assert.equal(VersionId, Key === artifactKey ? "stage-1" : undefined);
        assert.equal(Bucket, Key === artifactKey ? oss.bucket : "releases");
        const data = Key === artifactKey ? state.staged : state.corrupt ? "wrong" : state.sealed;
        state.afterRead();
        return {
          VersionId: Key === artifactKey ? state.version : undefined,
          ContentLength: data.length,
          Body: Readable.from(Buffer.from(data)),
        };
      }
      case "PutObjectCommand":
        assert.equal(Bucket, "releases");
        assert.match(Key, new RegExp("^app-releases/" + appId + "/" + attemptId + "/[a-f0-9]{64}/code.zip$"));
        assert.equal(IfNoneMatch, "*");
        state.writes++;
        for await (const part of Body) state.sealed += part.toString();
        return {};
      default:
        throw Error(cmd.constructor.name);
    }
  };
  const options = {
    releaseArchives: aliyunReleaseArchives(oss, () => client),
    sourcePin,
    resources: {
      appId,
      environmentId,
      generation: 2,
      deploymentAttemptId: attemptId,
      account: "1234567890123456",
      artifactBucket: oss.bucket,
      artifactKey,
      functionNamingMode: "environment_code" as const,
      region: oss.region,
    },
    assertFence: async (f) => assert.deepEqual(f, fence),
    resolveBuildSource: async () => state.remote,
  };
  return { state, oss, options, environmentArtifacts, ...environmentArtifacts(options) };
}

test("scoped PUT, immutable version read and independent sealed readback, retries never overwrite", async () => {
  const { state, prepareArtifact, verifyArtifact } = await fixture();
  const handle = await prepareArtifact(fence);
  assert.equal(new URL(handle.presignedPut).pathname, "/" + artifactKey);
  assert.deepEqual(handle.sourcePin, sourcePin);
  assert.equal(handle.attemptId, attemptId);
  const artifact = await verifyArtifact(fence, receipt);
  assert.equal(artifact.kind, "zip");
  assert.equal(artifact.digest, digest("bytes"));
  assert.ok(artifact.locator.startsWith("oss://releases/app-releases/"));
  assert.deepEqual(await verifyArtifact(fence, receipt), artifact);
  assert.equal(state.writes, 1);
  assert.ok(state.reads >= 3);
});

test("reject cross-target, branch at same SHA, wrong revision, migration, declaration and empty digests", async () => {
  const { state, verifyArtifact } = await fixture();
  for (const patch of [
    { attemptId: appId },
    { sourcePin: { ...sourcePin, appEnvironmentId: appId } },
    { sourcePin: { ...sourcePin, branch: "main" } },
    { sourcePin: { ...sourcePin, bindingRevision: "5" } },
    { migrations: [] },
    { declaration: { ...declaration, start: { ...declaration.start, port: 9001 } } },
    ...Object.keys(buildProof).map((k) => ({ buildProof: { ...buildProof, [k]: "" } })),
  ])
    await assert.rejects(verifyArtifact(fence, { ...receipt, ...patch }));
  await assert.rejects(verifyArtifact({ ...fence, environmentId: appId }, receipt));
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
});

test("no release on HEAD movement, disabled versioning, second PUT, corrupt or substituted bytes", async () => {
  for (const configure of [
    (s) => (s.remote.commitSha = "c".repeat(40)),
    (s) => (s.versioning = "Suspended"),
    (s) => (s.versions = ["null"]),
    (s) => s.versions.push("second"),
    (s) => (s.version = "other"),
    (s) => (s.staged = "wrong"),
    (s) => (s.corrupt = true),
    (s) => (s.afterRead = () => s.versions.push("second")),
    (s) => (s.afterRead = () => (s.remote.branch = "main")),
  ]) {
    const { state, verifyArtifact } = await fixture();
    configure(state);
    await assert.rejects(verifyArtifact(fence, receipt), String(configure));
  }
});

test("registry resolves attempt tag and reads the digest manifest, rejects tag movement or bad bytes", async (t) => {
  const { options, environmentArtifacts } = await fixture();
  const registry = {
    host: "registry.test",
    pullHost: "internal.test",
    namespace: "apps",
    push: { username: "push", password: "x" },
    pull: { username: "pull", password: "x" },
  };
  const { prepareArtifact, verifyArtifact } = environmentArtifacts({
    ...options,
    registry,
    resources: { ...options.resources, artifactKey: null },
  });
  const ref = "registry.test/apps/tc-app-" + appId;
  const tag = environmentImageTag(environmentId, attemptId);
  const manifest = '{"schemaVersion":2}';
  const d = digest(manifest);
  const input = {
    ...receipt,
    declaration: { build: { kind: "container" }, start: {} },
    image: ref + "@" + d,
    buildProof: {
      ...buildProof,
      artifactDigest: d,
      declarationDigest: digest('{"build":{"kind":"container"},"start":{}}'),
    },
  };
  let tagDigest = d,
    bytes = manifest,
    moved = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    const path = "https://registry.test/v2/apps/tc-app-" + appId + "/manifests/";
    if (url === path + tag) return new Response(null, { headers: { "Docker-Content-Digest": tagDigest } });
    assert.equal(url, path + d);
    if (moved) tagDigest = digest("moved");
    return new Response(bytes, { headers: { "Docker-Content-Digest": d } });
  });
  await assert.rejects(prepareArtifact(fence), { code: "artifact_unverified" });
  assert.deepEqual(await verifyArtifact(fence, input), { kind: "container", locator: input.image, digest: d });
  await assert.rejects(verifyArtifact(fence, { ...input, image: ref + ":latest" }));
  await assert.rejects(verifyArtifact(fence, { ...input, image: "other.test/apps/x@" + d }));
  bytes = "different";
  await assert.rejects(verifyArtifact(fence, input));
  bytes = manifest;
  moved = true;
  await assert.rejects(verifyArtifact(fence, input));
  await assert.rejects(verifyArtifact(fence, input));
});

test("require dedicated unversioned release bucket in the same account before signing, without probe writes", async () => {
  for (const change of [
    (s, o) => (o.env.APPS_RELEASE_OSS_BUCKET = ""),
    (s, o) => (o.env.APPS_RELEASE_OSS_BUCKET = o.bucket),
    (s) => (s.releaseOwner = "another"),
    (s) => (s.releaseStatus = "Enabled"),
    (s) => (s.releaseStatus = "Suspended"),
    (s) => (s.httpStatus = 403),
  ]) {
    const { state, oss, prepareArtifact, verifyArtifact } = await fixture();
    change(state, oss);
    await assert.rejects(prepareArtifact(fence));
    await assert.rejects(verifyArtifact(fence, receipt));
    assert.equal(state.writes, 0);
  }
});

test("OSS SDK carries pinned version query and native forbid-overwrite through signing", async () => {
  const { options, oss, environmentArtifacts } = await fixture();
  const client = getAppsS3Client(oss);
  let grant = "private";
  let uploaded = "",
    forbidden = false,
    versionedReads = 0;
  client.config.requestHandler.handle = async (req) => {
    const stage = req.hostname.startsWith("artifacts.");
    const reply = (data: string, statusCode = 200, headers = {}) => ({
      response: {
        statusCode,
        headers: { "content-length": String(Buffer.byteLength(data)), ...headers },
        body: Readable.from(Buffer.from(data)),
      },
    });
    if ("acl" in req.query)
      return reply(
        "<AccessControlPolicy><Owner><ID>1234567890123456</ID></Owner><AccessControlList><Grant>" +
          grant +
          "</Grant></AccessControlList></AccessControlPolicy>",
      );
    if ("policy" in req.query) return reply(policy);
    if ("location" in req.query)
      return reply(
        '<LocationConstraint xmlns="http://oss.aliyuncs.com/doc/2006-03-01/">oss-cn-hangzhou</LocationConstraint>',
      );
    if ("versioning" in req.query)
      return reply(
        stage
          ? "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>"
          : "<VersioningConfiguration/>",
      );
    if ("versions" in req.query)
      return reply(
        `<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>${artifactKey}</Key><VersionId>stage-1</VersionId><IsLatest>true</IsLatest><Size>5</Size></Version></ListVersionsResult>`,
      );
    if (req.method === "HEAD") return reply("", 404);
    if (req.method === "PUT" && !stage) {
      forbidden =
        req.headers["x-oss-forbid-overwrite"] === "true" &&
        req.headers["if-none-match"] === "*" &&
        req.headers.authorization.includes("x-oss-forbid-overwrite");
      for await (const part of req.body) uploaded += part.toString();
      return reply("");
    }
    if (stage && req.query.versionId === "stage-1") {
      versionedReads++;
      return reply("bytes", 200, { "x-oss-version-id": "stage-1" });
    }
    if (!stage && req.method === "GET") return reply(uploaded);
    throw Error("unrecognized storage call");
  };
  const result = await sealOssArchive(
    client,
    oss,
    options.resources.account,
    artifactKey,
    appId,
    attemptId,
    buildProof.artifactDigest,
    async () => {},
  );
  assert.equal(result.digest, digest("bytes"));
  assert.equal(versionedReads, 2);
  assert.equal(forbidden, true);
  assert.equal(uploaded, "bytes");
  grant = "public-read-write";
  const scoped = environmentArtifacts({ ...options, releaseArchives: aliyunReleaseArchives(oss, () => client) });
  for (const action of [() => scoped.prepareArtifact(fence), () => scoped.verifyArtifact(fence, receipt)]) {
    await assert.rejects(action, (e) => {
      assert.ok(e instanceof Error && "code" in e);
      assert.equal(e.code, "artifact_unverified");
      assert.doesNotMatch(JSON.stringify(e), /public-read-write|1234567890123456|PrincipalARN|fixture-publisher/);
      return true;
    });
  }
  assert.equal(versionedReads, 2);
});

test("correct bucket owner alone cannot prove private access or exclusive writing", async () => {
  for (const change of [
    (s) => (s.acl = "public-read-write"),
    (s) => (s.acl = undefined),
    (s) => (s.policy = undefined),
    (s) => (s.policy = "{}"),
    (s, o) => delete o.env.APPS_RELEASE_OSS_POLICY_SHA256,
    (s, o) => {
      s.policy = policy.replace("Deny", "Allow");
      o.env.APPS_RELEASE_OSS_POLICY_SHA256 = digest(s.policy);
    },
  ]) {
    const { state, oss, prepareArtifact, verifyArtifact } = await fixture();
    change(state, oss);
    await assert.rejects(prepareArtifact(fence));
    await assert.rejects(verifyArtifact(fence, receipt));
    assert.equal(state.writes, 0);
  }
});

test("same app environments cannot exchange short-lived tag grants or obtain the deployment login", async () => {
  const { options, environmentArtifacts } = await fixture();
  const registry = {
    host: "registry.test",
    pullHost: "internal.test",
    namespace: "apps",
    push: { username: "static", password: "secret" },
    pull: { username: "reader", password: "read-only" },
  };
  const grants = new Map<string, string>();
  async function mintImageUpload(reference: string) {
    const password = "token-" + grants.size;
    grants.set(password, reference);
    return { reference, password, username: "temporary", expiresAt: Date.now() + 60_000 };
  }
  async function start(id: string, attempt: string, issuer: typeof mintImageUpload | undefined) {
    const pin = { ...sourcePin, appEnvironmentId: id };
    const ctx = {
      ...options,
      registry,
      sourcePin: pin,
      resolveBuildSource: async () => pin,
      assertFence: async () => {},
      resources: { ...options.resources, environmentId: id, deploymentAttemptId: attempt, artifactKey: null },
      mintImageUpload: issuer,
    };
    return (await environmentArtifacts(ctx).prepareArtifact({ ...fence, environmentId: id, attemptId: attempt }))
      .image;
  }
  const first = await start(environmentId, attemptId, mintImageUpload);
  const second = await start(appId, environmentId, mintImageUpload);
  assert.equal(grants.get(first.password), first.reference);
  assert.equal(grants.get(second.password), second.reference);
  assert.notEqual(grants.get(first.password), second.reference);
  assert.notEqual(grants.get(second.password), first.reference);
  for (const issuer of [
    undefined,
    async () => ({ ...first, expiresAt: Date.now() + 60000 }),
    async (reference) => ({ ...registry.push, reference, expiresAt: Date.now() + 60000 }),
    async (reference) => ({ ...second, reference, expiresAt: Date.now() - 1 }),
  ])
    await assert.rejects(start(appId, environmentId, issuer));
});

test("revoked privacy after reading the staging version blocks the write", async () => {
  const { state, verifyArtifact } = await fixture();
  state.afterRead = () => (state.acl = "public-read-write");
  await assert.rejects(verifyArtifact(fence, receipt), { code: "artifact_unverified" });
  assert.equal(state.writes, 0);
});

test("missing or mismatched release storage capability blocks signing and verification", async () => {
  const { options, state, environmentArtifacts } = await fixture();
  for (const releaseArchives of [
    undefined,
    { ...options.releaseArchives, bucket: "foreign" },
    { ...options.releaseArchives, region: "foreign" },
  ]) {
    const scoped = environmentArtifacts({ ...options, releaseArchives });
    await assert.rejects(scoped.prepareArtifact(fence), { code: "artifact_unverified" });
    await assert.rejects(scoped.verifyArtifact(fence, receipt), { code: "artifact_unverified" });
  }
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
});
