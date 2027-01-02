import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { registerAppGitRoutes } from "../../src/lib/forge/git-routes.js";
import { createHonoRouterAdapter } from "../../src/lib/hono-adapter.js";
import { appsRepo, appsSupabase } from "../fixtures/apps-repository.js";
import { environmentImageTag } from "../../src/lib/provisioning/apps-registry.js";
import { aliyunReleaseArchives, resolveAliyunAppPlatform } from "../../src/lib/app-platform/aliyun/index.js";
import { getAppsS3Client } from "../../src/lib/app-platform/aliyun/oss.js";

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
const zip = Buffer.from(
  "UEsDBBQAAAAIAAAAIVDD37w/FgAAABQAAAAJAAAAc2VydmVyLmpzy81PKc1J1UutKMgvKilWsFUwMeICAFBLAQIUAxQAAAAIAAAAIVDD37w/FgAAABQAAAAJAAAAAAAAAAAAAACAAQAAAABzZXJ2ZXIuanNQSwUGAAAAAAEAAQA3AAAAPQAAAAAA",
  "base64",
);
const digest = (s: string | Buffer) => "sha256:" + createHash("sha256").update(s).digest("hex");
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
  artifactDigest: digest(zip),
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

async function fixture() {
  const { environmentArtifacts } = await import("../../src/lib/app-environments/artifact-proof.js");
  const oss = {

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
    objects: new Map<string, Map<string, string | Buffer>>(),
    version: "stage-1",
    staged: zip as string | Buffer,
    afterRead: () => {},
    afterWrite: () => {},
    corrupt: false,
    acl: "private",
    owner: "1234567890123456",
    versionHeader: "x-oss-version-id",
    crc64: "18223344556677889900",
    conflict: false,
    putVersion: "",
    deleted: false,
  };
  // Exercise the real SDK's XML decoding, version query and native OSS headers.
  client.config.requestHandler.handle = async (req) => {
    assert.equal(req.hostname, "artifacts.oss-cn-hangzhou.aliyuncs.com");
    const key = req.path.slice(1);
    const reply = (data: string | Buffer, statusCode = 200, headers = {}) => ({
      response: {
        statusCode,
        headers: { "content-length": String(Buffer.byteLength(data)), ...headers },
        body: Readable.from(Buffer.from(data)),
      },
    });
    if ("acl" in req.query)
      return reply(
        "<AccessControlPolicy><Owner><ID>" + state.owner + "</ID></Owner><AccessControlList><Grant>" +
          state.acl + "</Grant></AccessControlList></AccessControlPolicy>",
      );
    if ("location" in req.query) return reply('<LocationConstraint xmlns="http://oss.aliyuncs.com/doc/2006-03-01/">oss-cn-hangzhou</LocationConstraint>');
    if ("versioning" in req.query)
      return reply("<VersioningConfiguration><Status>" + state.versioning + "</Status></VersioningConfiguration>");
    if ("versions" in req.query) {
      const prefix = String(req.query.prefix);
      const ids = prefix === artifactKey ? state.versions : [...(state.objects.get(prefix)?.keys() ?? [])];
      return reply("<ListVersionsResult><IsTruncated>false</IsTruncated>" +
        ids.map(id => `<Version><Key>${prefix}</Key><VersionId>${id}</VersionId><IsLatest>true</IsLatest><Size>${Buffer.byteLength(prefix === artifactKey ? state.staged : state.objects.get(prefix).get(id))}</Size></Version>`).join("") +
        "</ListVersionsResult>");
    }
    const versions = state.objects.get(key);
    if (req.method === "HEAD") {
      const latest = [...(versions?.keys() ?? [])].at(-1);
      if (!latest || state.deleted) return reply("", 404);
      return reply("", 200, { [state.versionHeader]: latest, "content-length": String(Buffer.byteLength(versions.get(latest))) });
    }
    if (req.method === "PUT") {
      assert.match(key, new RegExp("^app-releases/" + appId + "/" + attemptId + "/[a-f0-9]{64}/code.zip$"));
      assert.equal(req.headers["if-none-match"], undefined);
      assert.equal(req.headers["x-oss-forbid-overwrite"], undefined);
      assert.equal(versions, undefined);
      const chunks: Buffer[] = [];
      for await (const part of req.body) chunks.push(Buffer.from(part));
      const bytes = Buffer.concat(chunks);
      const id = "release+/=" + ++state.writes;
      state.objects.set(key, new Map([[id, bytes]]));
      state.afterWrite();
      return reply("", 200, { [state.versionHeader]: state.putVersion || id });
    }
    assert.equal(req.method, "GET");
    const id = req.query.versionId;
    assert.equal(typeof id, "string", "every body read must be pinned");
    state.reads++;
    const stage = key === artifactKey;
    if (stage) assert.equal(id, "stage-1");
    const data = stage ? state.staged : versions?.get(String(id));
    if (data === undefined) return reply("", 404);
    state.afterRead();
    return reply(!stage && state.corrupt ? "wrong" : data, 200, {
      [state.versionHeader]: stage ? state.version : id,
      ...(state.conflict ? { "x-amz-version-id": "different" } : {}),
      ...(!stage && state.crc64 ? { "x-oss-hash-crc64ecma": state.crc64 } : {}),
    });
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
  assert.equal(artifact.digest, digest(zip));
  assert.ok(artifact.locator.startsWith("oss://artifacts/app-releases/"));
  assert.equal(artifact.versionId, "release+/=1");
  assert.equal(artifact.crc64, state.crc64);
  assert.equal(artifact.size, zip.length);
  assert.deepEqual(await verifyArtifact(fence, receipt), artifact);
  assert.equal(state.writes, 1);
  assert.ok(state.reads >= 3);
});

test("rejects malformed archives even when their upload digest matches, then seals a corrected build", async () => {
  const previous = await sealedFixture();
  const corrupt = Buffer.from(zip);
  // Change the central directory CRC without truncating the deflated data.
  corrupt[zip.readUInt32LE(zip.length - 6) + 16] ^= 1;
  for (const bytes of [Buffer.alloc(0), Buffer.from("plain text"), zip.subarray(0, 62), corrupt]) {
    const { state, verifyArtifact } = await fixture();
    state.staged = bytes;
    await assert.rejects(verifyArtifact(fence, {
      ...receipt, buildProof: { ...buildProof, artifactDigest: digest(bytes) },
    }), { code: "invalid_deploy_artifact", statusCode: 422 });
    assert.equal(state.writes, 0);
    assert.deepEqual(await previous.resolve(), previous.artifact);
  }
  const corrected = await fixture();
  assert.equal((await corrected.verifyArtifact(fence, receipt)).digest, digest(zip));
  assert.equal(corrected.state.writes, 1);
});

test("staging, legacy upload and teardown cannot write the release prefix", async () => {
  const { options, oss } = await fixture();
  const key = `app-releases/${appId}/${attemptId}/${"a".repeat(64)}/code.zip`;
  await assert.rejects(options.releaseArchives.prepare(options.resources.account, key));
  const { platform } = resolveAliyunAppPlatform({
    APPS_ACCESS_KEY_ID: oss.accessKeyId, APPS_ACCESS_KEY_SECRET: oss.accessKeySecret,
    APPS_OSS_BUCKET: oss.bucket, APPS_REGION: oss.region,
  });
  platform.objectStore.client.send = async () => { throw Error("unexpected storage request"); };
  await assert.rejects(platform.objectStore.presignPut(key, 60), /Protected release/);
  await assert.rejects(platform.objectStore.deleteArchives([artifactKey, key]), /Protected release/);
});

test("retries refuse ambiguous seal history even when bytes match", async () => {
  const { state, verifyArtifact } = await fixture();
  await verifyArtifact(fence, receipt);
  state.objects.values().next().value.set("second", zip);
  await assert.rejects(verifyArtifact(fence, receipt), { code: "artifact_unverified" });
  assert.equal(state.writes, 1);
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

test("bucket must be private, owned and versioning Enabled before signing or sealing", async () => {
  for (const change of [
    (s) => (s.owner = "another"),
    (s) => (s.versioning = "Suspended"),
    (s) => (s.versioning = ""),
    (s) => (s.acl = "public-read-write"),
    (s) => (s.acl = undefined),
  ]) {
    const { state, prepareArtifact, verifyArtifact } = await fixture();
    change(state);
    await assert.rejects(prepareArtifact(fence), { code: "artifact_unverified" });
    await assert.rejects(verifyArtifact(fence, receipt), { code: "artifact_unverified" });
    assert.equal(state.writes, 0);
  }
});

test("reject ambiguous release versions, mismatched PUT, conflicting headers and invalid CRC", async () => {
  for (const change of [
    (s) => (s.afterWrite = () => s.objects.values().next().value.set("another", zip)),
    (s) => (s.afterWrite = () => s.versions.push("another")),
    (s) => (s.putVersion = "another"),
    (s) => (s.conflict = true),
    (s) => (s.crc64 = ""),
    (s) => (s.crc64 = "18446744073709551616"),
    (s) => (s.crc64 = "1.2"),
  ]) {
    const { state, verifyArtifact } = await fixture();
    change(state);
    await assert.rejects(verifyArtifact(fence, receipt), { code: "artifact_unverified" }, String(change));
  }
});

async function sealedFixture(versionHeader = "x-oss-version-id") {
  const { state, options, verifyArtifact } = await fixture();
  state.versionHeader = versionHeader;
  const artifact = await verifyArtifact(fence, receipt);
  assert.equal(artifact.kind, "zip");
  const original = state.objects.values().next().value;
  const resolve = (patch = {}) => options.releaseArchives.resolve({
    account: options.resources.account, appId, attemptId, artifact, beforeWrite: async () => {}, ...patch,
  });
  return { state, artifact, resolve, original };
}

test("resolve uses the pinned version, restores overwritten or deleted latest into a fresh sibling", async () => {
  for (const deleted of [false, true]) {
    const { state, artifact, resolve, original } = await sealedFixture(deleted ? "x-amz-version-id" : "x-oss-version-id");
    assert.deepEqual(await resolve(), artifact);
    assert.equal(state.writes, 1);
    if (deleted) state.deleted = true;
    else original.set("changed", "wrong");
    let fences = 0;
    for (const count of [2, 3]) {
      const restored = await resolve({ beforeWrite: async () => { fences++; } });
      assert.notEqual(restored.locator, artifact.locator);
      assert.deepEqual(restored, { ...artifact, locator: restored.locator, versionId: "release+/=" + count });
      assert.equal(state.objects.size, count);
    }
    assert.equal(fences, 2);
    assert.deepEqual(original.get(artifact.versionId), zip);
    assert.equal(original.get("changed"), deleted ? undefined : "wrong");
  }
});

test("resolve rejects missing or corrupt originals, metadata drift, crossed scopes and lost fence", async () => {
  const { state, artifact, resolve, original } = await sealedFixture();
  for (const patch of [
    { appId: environmentId }, { attemptId: environmentId },
    ...[{ size: 6 }, { crc64: "123" }, { digest: digest("wrong") }, { versionId: "null" },
      { locator: artifact.locator.replace("artifacts", "foreign") }].map(p => ({ artifact: { ...artifact, ...p } })),
  ]) await assert.rejects(resolve(patch));
  original.set("changed", "wrong");
  await assert.rejects(resolve({ beforeWrite: async () => { throw Error("stale"); } }), /stale/);
  original.set(artifact.versionId, "wrong");
  await assert.rejects(resolve());
  original.delete(artifact.versionId);
  await assert.rejects(resolve());
  assert.equal(state.writes, 1);
});

test("restored sibling is verified again after writing", async () => {
  const { state, resolve, original } = await sealedFixture();
  original.set("changed", "wrong");
  state.afterWrite = () => (state.crc64 = "100");
  await assert.rejects(resolve());
  assert.equal(state.writes, 2);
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
