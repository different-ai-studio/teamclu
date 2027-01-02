import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadPackManifestFile,
  parsePackYaml,
  validatePackManifest,
  verifyNpmPackageVersion,
} from "../src/partner/pack-manifest.mjs";
import {
  getPartnerPackStatus,
  publishPartnerPack,
  publishPartnerSkill,
  resolvePartnerEnv,
  rollbackPartnerPack,
} from "../src/partner/commands.mjs";
import { zipDir, zipKnowledgeDir } from "../src/_shared/fs-pack.mjs";

const SAMPLE_PACK_YAML = `
slug: betly-core
displayName: Betly 智能体能力包
summary: Betly 业务数据与工单工具
installPolicy: org_required
autoEnable: true
connectors:
  - key: betly-cli
    npmPackage: "@betly/cli"
    lockedVersion: "0.2.0"
    minVersion: "0.2.0"
    detectBin: betly
    loginCheckArgs: ["whoami"]
    loginArgs: ["login"]
    bootstrapLoginArgs: ["login", "--from-grant-stdin"]
    runtimeEnv:
      BETLY_NO_UPDATE_CHECK: "1"
skills:
  - dynamic-query
  - slug: create-ticket
    pinnedVersion: 2
knowledgeMounts:
  - mountKey: betly-guide
    title: Betly 官方手册
    sourceDir: knowledge/managed
`;

test("parsePackYaml + validatePackManifest parses nested connectors, runtimeEnv, skills, and mounts", () => {
  const parsed = parsePackYaml(SAMPLE_PACK_YAML);
  const manifest = validatePackManifest(parsed);
  assert.equal(manifest.slug, "betly-core");
  assert.equal(manifest.installPolicy, "org_required");
  assert.equal(manifest.autoEnable, true);
  assert.deepEqual(manifest.skills, [
    { slug: "dynamic-query", pinnedVersion: null },
    { slug: "create-ticket", pinnedVersion: 2 },
  ]);
  assert.equal(manifest.connectors.length, 1);
  assert.equal(manifest.connectors[0].npmPackage, "@betly/cli");
  assert.equal(manifest.connectors[0].lockedVersion, "0.2.0");
  assert.deepEqual(manifest.connectors[0].bootstrapLoginArgs, ["login", "--from-grant-stdin"]);
  assert.deepEqual(manifest.connectors[0].runtimeEnv, { BETLY_NO_UPDATE_CHECK: "1" });
  assert.equal(manifest.knowledgeMounts.length, 1);
});

test("validatePackManifest rejects range semver and forbidden runtimeEnv overrides", () => {
  const badSemver = parsePackYaml(SAMPLE_PACK_YAML.replace('"0.2.0"', '"^0.2.0"'));
  assert.throws(() => validatePackManifest(badSemver), /exact semver/);

  const badEnv = parsePackYaml(
    SAMPLE_PACK_YAML.replace('BETLY_NO_UPDATE_CHECK: "1"', 'NODE_OPTIONS: "--evil"'),
  );
  assert.throws(() => validatePackManifest(badEnv), /may not override NODE_OPTIONS/);
});

test("resolvePartnerEnv never falls back to MARKETPLACE_ADMIN_SECRET", () => {
  const env = resolvePartnerEnv({
    MARKETPLACE_ADMIN_SECRET: "admin-secret",
    TEAMCLU_ADMIN_SECRET: "legacy-admin",
    TEAMCLU_API_BASE: "https://api.teamclu.cn/",
  });
  assert.equal(env.secret, "");
  assert.equal(env.base, "https://api.teamclu.cn");
});

test("zipDir with excludeHidden omits .DS_Store and .git artifacts", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-cli-zip-"));
  try {
    writeFileSync(join(dir, "SKILL.md"), "# skill\n");
    writeFileSync(join(dir, ".DS_Store"), "junk");
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");

    const zip = zipDir(dir, { excludeHidden: true });
    const text = zip.toString("latin1");
    assert.ok(text.includes("SKILL.md"));
    assert.ok(!text.includes(".DS_Store"));
    assert.ok(!text.includes(".git/HEAD"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishPartnerSkill enforces 6 required fields, uploads blob, and uses Bearer auth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-cli-skill-"));
  try {
    writeFileSync(
      join(dir, "SKILL.md"),
      [
        "---",
        "name: dynamic-query",
        "description: Query Betly gym metrics via betly-cli",
        "owner: Betly",
        "category: data",
        "when_to_use: Query orders or checkins",
        "when_not_to_use: Modifying business data",
        "---",
        "# Dynamic Query",
      ].join("\n"),
    );

    // Missing when_not_to_use fails before any network call.
    const badDir = mkdtempSync(join(tmpdir(), "tc-cli-skill-bad-"));
    try {
      writeFileSync(join(badDir, "SKILL.md"), "---\nname: x\nowner: Betly\ncategory: data\n---\n");
      await assert.rejects(
        () =>
          publishPartnerSkill({
            dir: badDir,
            provider: "betly",
            changelog: "v1",
            base: "https://api.teamclu.cn",
            secret: "pub-secret",
            fetchImpl: async () => {
              throw new Error("should not call fetch");
            },
            log: () => {},
          }),
        /missing required publish fields/,
      );
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }

    const calls = [];
    const fetchStub = async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers?.authorization });
      if (url.endsWith("/skill-blobs/prepare")) {
        return new Response(
          JSON.stringify({
            requiresUpload: true,
            presignedPut: "https://storage.test/upload-1",
          }),
          { status: 200 },
        );
      }
      if (url === "https://storage.test/upload-1") {
        return new Response("", { status: 200 });
      }
      if (url.endsWith("/skills/dynamic-query/versions")) {
        const body = JSON.parse(init.body);
        assert.equal(body.owner, "Betly");
        assert.equal(body.category, "data");
        assert.equal(body.changelog, "Switch to betly-cli");
        return new Response(JSON.stringify({ version: { version: 1 } }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const res = await publishPartnerSkill({
      dir,
      provider: "betly",
      changelog: "Switch to betly-cli",
      base: "https://api.teamclu.cn",
      secret: "pub-secret-1",
      fetchImpl: fetchStub,
      log: () => {},
    });
    assert.equal(res.version.version, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].auth, "Bearer pub-secret-1");
    assert.equal(calls[2].auth, "Bearer pub-secret-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishPartnerPack checks npm version first, publishes pack, queries status, and rolls back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-cli-pack-"));
  try {
    mkdirSync(join(dir, "knowledge", "managed"), { recursive: true });
    writeFileSync(join(dir, "knowledge", "managed", "guide.md"), "# Betly Guide\n");
    const manifestPath = join(dir, "pack.yaml");
    writeFileSync(manifestPath, SAMPLE_PACK_YAML);
    assert.equal(loadPackManifestFile(manifestPath).slug, "betly-core");

    // 404 on npm aborts before calling Cloud API.
    await assert.rejects(
      () =>
        verifyNpmPackageVersion("@betly/cli", "9.9.9", null, async () => new Response("", { status: 404 })),
      /npm check failed/,
    );

    const calls = [];
    const fetchStub = async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers?.authorization });
      if (url === "https://registry.npmjs.org/%40betly%2Fcli/0.2.0") {
        return new Response(JSON.stringify({ name: "@betly/cli", version: "0.2.0" }), { status: 200 });
      }
      if (url === "https://api.teamclu.cn/v1/partners/betly/knowledge-blobs/prepare" && init.method === "POST") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            contentHash: body.contentHash,
            size: body.size,
            objectPath: "partner-knowledge/betly/blobs/sha256/00/00/mock",
            requiresUpload: false,
            presignedPut: null,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.teamclu.cn/v1/partners/betly/packs/betly-core" && init.method === "PUT") {
        return new Response(JSON.stringify({ provider: "betly", slug: "betly-core", revision: 2 }), {
          status: 200,
        });
      }
      if (url === "https://api.teamclu.cn/v1/partners/betly/packs/betly-core" && init.method === "GET") {
        return new Response(
          JSON.stringify({
            provider: "betly",
            slug: "betly-core",
            displayName: "Betly 智能体能力包",
            revision: 2,
            installPolicy: "org_required",
            autoEnable: true,
            revisions: [{ revision: 2, changelog: "bump" }, { revision: 1, changelog: "init" }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.teamclu.cn/v1/partners/betly/packs/betly-core/rollback") {
        assert.deepEqual(JSON.parse(init.body), { revision: 1, changelog: "revert" });
        return new Response(JSON.stringify({ provider: "betly", slug: "betly-core", revision: 3 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch: ${init.method} ${url}`);
    };

    const pub = await publishPartnerPack({
      manifestPath,
      provider: "betly",
      changelog: "bump",
      base: "https://api.teamclu.cn",
      secret: "pub-secret",
      fetchImpl: fetchStub,
      log: () => {},
    });
    assert.equal(pub.revision, 2);

    const status = await getPartnerPackStatus({
      provider: "betly",
      pack: "betly-core",
      base: "https://api.teamclu.cn",
      secret: "pub-secret",
      fetchImpl: fetchStub,
      log: () => {},
    });
    assert.equal(status.revision, 2);

    const rb = await rollbackPartnerPack({
      provider: "betly",
      pack: "betly-core",
      toRevision: 1,
      changelog: "revert",
      base: "https://api.teamclu.cn",
      secret: "pub-secret",
      fetchImpl: fetchStub,
      log: () => {},
    });
    assert.equal(rb.revision, 3);
    assert.equal(calls.length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPackManifestFile resolves uiTemplates sourceFile, enforces namespace and component whitelist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-cli-uitpl-"));
  try {
    mkdirSync(join(dir, "ui-templates"));
    writeFileSync(
      join(dir, "ui-templates", "store-daily-kpi.json"),
      JSON.stringify({
        name: "门店日报 KPI",
        description: "每日核心经营指标",
        boundSkillOrApi: "dynamic-query",
        specTemplate: {
          root: "main",
          elements: {
            main: { type: "Card", props: { title: "门店日报" }, children: ["m1"] },
            m1: { type: "MetricCard", props: { label: "营业额", valuePath: "/revenue", format: "currency" } },
          },
        },
      }),
    );

    const manifestPath = join(dir, "pack.yaml");
    writeFileSync(
      manifestPath,
      [
        "slug: betly-core",
        "displayName: Betly 智能体能力包",
        "uiTemplates:",
        "  - slug: betly/store-daily-kpi",
        "    sourceFile: ui-templates/store-daily-kpi.json",
      ].join("\n"),
    );

    const loaded = loadPackManifestFile(manifestPath, { provider: "betly" });
    assert.equal(loaded.uiTemplates.length, 1);
    assert.equal(loaded.uiTemplates[0].slug, "betly/store-daily-kpi");
    assert.equal(loaded.uiTemplates[0].name, "门店日报 KPI");
    assert.equal(loaded.uiTemplates[0].boundSkillOrApi, "dynamic-query");

    // Wrong provider namespace fails locally
    assert.throws(
      () => loadPackManifestFile(manifestPath, { provider: "acme" }),
      /namespaced under acme\//,
    );

    // Disallowed component (Iframe) fails locally
    writeFileSync(
      join(dir, "ui-templates", "evil.json"),
      JSON.stringify({
        name: "Evil",
        specTemplate: {
          root: "main",
          elements: { main: { type: "Iframe", props: { src: "https://evil.example" } } },
        },
      }),
    );
    const evilManifest = join(dir, "evil-pack.yaml");
    writeFileSync(
      evilManifest,
      [
        "slug: betly-evil",
        "displayName: Evil",
        "uiTemplates:",
        "  - slug: betly/evil",
        "    sourceFile: ui-templates/evil.json",
      ].join("\n"),
    );
    assert.throws(
      () => loadPackManifestFile(evilManifest, { provider: "betly" }),
      /disallowed component type/,
    );

    // publishPartnerPack sends resolved uiTemplates payload
    let sentBody = null;
    await publishPartnerPack({
      manifestPath,
      provider: "betly",
      changelog: "add ui templates",
      skipNpmCheck: true,
      base: "https://api.teamclu.cn",
      secret: "pub-secret",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/v1/partners/betly/packs/betly-core") && init.method === "PUT") {
          sentBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ provider: "betly", slug: "betly-core", revision: 1 }), {
            status: 200,
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      log: () => {},
    });
    assert.equal(sentBody.uiTemplates.length, 1);
    assert.equal(sentBody.uiTemplates[0].slug, "betly/store-daily-kpi");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("zipKnowledgeDir enforces extension allowlist, rejects symlinks, skips hidden files, and publishPartnerPack uploads bundles (#2940)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-cli-kb-"));
  try {
    const mountDir = join(dir, "knowledge", "managed");
    const seedDir = join(dir, "knowledge", "seeds");
    mkdirSync(mountDir, { recursive: true });
    mkdirSync(seedDir, { recursive: true });
    writeFileSync(join(mountDir, "index.md"), "# Betly Manual\n");
    writeFileSync(join(mountDir, ".DS_Store"), "hidden");
    writeFileSync(join(seedDir, "sop.md"), "# Opening Checklist\n");

    const packed = zipKnowledgeDir(mountDir);
    assert.equal(packed.fileCount, 1);
    assert.match(packed.contentHash, /^[a-f0-9]{64}$/);
    assert.ok(!packed.zip.toString("latin1").includes(".DS_Store"));

    // Disallowed extension rejected
    const badExtDir = join(dir, "bad-ext");
    mkdirSync(badExtDir);
    writeFileSync(join(badExtDir, "run.sh"), "#!/bin/sh\n");
    assert.throws(() => zipKnowledgeDir(badExtDir), /disallowed extension/);

    // Symlink rejected
    const symDir = join(dir, "bad-sym");
    mkdirSync(symDir);
    symlinkSync(join(mountDir, "index.md"), join(symDir, "link.md"));
    assert.throws(() => zipKnowledgeDir(symDir), /symlinks/);

    // Seed targeting reserved knowledge/_partner/ rejected
    assert.throws(
      () =>
        validatePackManifest({
          slug: "betly-kb",
          displayName: "Betly KB",
          knowledgeSeeds: [
            {
              seedKey: "sop",
              title: "SOP",
              targetPrefix: "knowledge/_partner/betly",
              sourceDir: "knowledge/seeds",
            },
          ],
        }),
      /knowledge\/_partner\//,
    );

    // End-to-end publishPartnerPack uploads both mount and seed blobs
    const manifestPath = join(dir, "pack.yaml");
    writeFileSync(
      manifestPath,
      [
        "slug: betly-kb",
        "displayName: Betly 知识包",
        "knowledgeMounts:",
        "  - mountKey: betly-guide",
        "    title: Betly 官方手册",
        "    sourceDir: knowledge/managed",
        "knowledgeSeeds:",
        "  - seedKey: climbing-gym-sop",
        "    title: 门店 SOP",
        "    targetPrefix: knowledge/门店SOP",
        "    sourceDir: knowledge/seeds",
      ].join("\n"),
    );

    let uploadedBlobs = 0;
    let packPayload = null;
    await publishPartnerPack({
      manifestPath,
      provider: "betly",
      changelog: "publish kb",
      skipNpmCheck: true,
      base: "https://api.teamclu.cn",
      secret: "pub-secret",
      fetchImpl: async (url, init) => {
        if (url === "https://api.teamclu.cn/v1/partners/betly/knowledge-blobs/prepare") {
          const body = JSON.parse(init.body);
          return new Response(
            JSON.stringify({
              contentHash: body.contentHash,
              size: body.size,
              objectPath: `partner-knowledge/betly/blobs/sha256/00/00/${body.contentHash}`,
              requiresUpload: true,
              presignedPut: `https://storage.example/upload/${body.contentHash}`,
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://storage.example/upload/") && init.method === "PUT") {
          uploadedBlobs++;
          return new Response(null, { status: 200 });
        }
        if (url === "https://api.teamclu.cn/v1/partners/betly/packs/betly-kb" && init.method === "PUT") {
          packPayload = JSON.parse(init.body);
          return new Response(JSON.stringify({ provider: "betly", slug: "betly-kb", revision: 1 }), {
            status: 200,
          });
        }
        throw new Error(`unexpected fetch: ${init.method} ${url}`);
      },
      log: () => {},
    });

    assert.equal(uploadedBlobs, 2);
    assert.equal(packPayload.knowledgeMounts.length, 1);
    assert.equal(packPayload.knowledgeMounts[0].mountKey, "betly-guide");
    assert.equal(packPayload.knowledgeMounts[0].fileCount, 1);
    assert.equal(packPayload.knowledgeSeeds.length, 1);
    assert.equal(packPayload.knowledgeSeeds[0].targetPrefix, "knowledge/门店SOP");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
