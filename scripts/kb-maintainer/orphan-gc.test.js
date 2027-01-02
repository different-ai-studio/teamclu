"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { serializeFrontmatter } = require("./frontmatter");
const { gcOrphanPages } = require("./orphan-gc");

function writePage(wikiRoot, name, sources, body = `# ${name}\n\nbody\n`) {
  const abs = path.join(wikiRoot, "pages", name);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(
    abs,
    serializeFrontmatter(
      {
        type: "process",
        summary: name,
        managed_by: "llm-wiki",
        schema_version: 1,
        sources,
        updated: "2026-09-20",
      },
      body,
    ),
  );
}

test("gcOrphanPages deletes pages whose sources are all gone from state", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-orphan-"));
  const wikiRoot = path.join(root, "wiki");
  writePage(wikiRoot, "gone.md", [
    {
      path: "documents/spec-docs/gone.md",
      sha256: "aa".repeat(32),
      locators: ["heading=gone"],
    },
  ]);
  writePage(wikiRoot, "kept.md", [
    {
      path: "documents/spec-docs/kept.md",
      sha256: "bb".repeat(32),
      locators: ["heading=kept"],
    },
  ]);
  fs.writeFileSync(path.join(wikiRoot, "index.md"), "# Index\n");

  const result = gcOrphanPages({
    wikiRoot,
    state: {
      sources: {
        "documents/spec-docs/kept.md": {
          status: "imported",
          sourceSha256: "bb".repeat(32),
        },
      },
    },
  });

  assert.deepEqual(result.removed, ["pages/gone.md"]);
  assert.equal(fs.existsSync(path.join(wikiRoot, "pages", "gone.md")), false);
  assert.equal(fs.existsSync(path.join(wikiRoot, "pages", "kept.md")), true);
  assert.match(fs.readFileSync(path.join(wikiRoot, "index.md"), "utf8"), /kept/);
  assert.doesNotMatch(fs.readFileSync(path.join(wikiRoot, "index.md"), "utf8"), /gone/);
});

test("gcOrphanPages strips a missing source and keeps the page when others remain", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-orphan-"));
  const wikiRoot = path.join(root, "wiki");
  writePage(
    wikiRoot,
    "shared.md",
    [
      {
        path: "documents/handbook/a.md",
        sha256: "aa".repeat(32),
        locators: ["heading=a"],
      },
      {
        path: "documents/handbook/b.md",
        sha256: "bb".repeat(32),
        locators: ["heading=b"],
      },
    ],
    "# shared\n\nfrom a and b\n",
  );

  const result = gcOrphanPages({
    wikiRoot,
    state: {
      sources: {
        "documents/handbook/b.md": {
          status: "imported",
          sourceSha256: "bb".repeat(32),
        },
      },
    },
  });

  assert.deepEqual(result.rewritten, ["pages/shared.md"]);
  const text = fs.readFileSync(path.join(wikiRoot, "pages", "shared.md"), "utf8");
  assert.match(text, /documents\/handbook\/b\.md/);
  assert.doesNotMatch(text, /documents\/handbook\/a\.md/);
});

test("gcOrphanPages deletes a page citing a restricted source instead of detaching it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-orphan-"));
  const wikiRoot = path.join(root, "wiki");
  writePage(
    wikiRoot,
    "leave.md",
    [
      { path: "documents/handbook/leave.md", sha256: "aa".repeat(32), locators: ["heading=请假"] },
      { path: "documents/finance/pay.md", sha256: "bb".repeat(32), locators: ["heading=工资"] },
    ],
    "# 请假\n\n请假期间工资按八折发放。\n",
  );
  writePage(wikiRoot, "other.md", [
    { path: "documents/handbook/other.md", sha256: "cc".repeat(32), locators: ["heading=其他"] },
  ]);
  const state = {
    sources: {
      "documents/handbook/leave.md": { status: "imported" },
      "documents/handbook/other.md": { status: "imported" },
    },
  };

  const result = gcOrphanPages({
    wikiRoot,
    state,
    restrictedPrefixes: ["documents/finance/"],
  });

  assert.deepEqual(result.removed, ["pages/leave.md"]);
  assert.deepEqual(result.rewritten, []);
  assert.deepEqual(result.recompile, ["documents/handbook/leave.md"]);
  assert.equal(fs.existsSync(path.join(wikiRoot, "pages", "leave.md")), false);
  assert.equal(fs.existsSync(path.join(wikiRoot, "pages", "other.md")), true);
});

test("gcOrphanPages gives a page that lost its source list back to the source that wrote it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kb-gc-nosrc-"));
  const wikiRoot = path.join(root, "wiki");
  fs.mkdirSync(path.join(wikiRoot, "pages"), { recursive: true });
  const text = "---\ntype: policy\nsummary: x\nmanaged_by: llm-wiki\nschema_version: 1\nsources:\nupdated: 2026-09-20\n---\n# x\n";
  fs.writeFileSync(path.join(wikiRoot, "pages", "owned.md"), text);
  fs.writeFileSync(path.join(wikiRoot, "pages", "nobody.md"), text);
  const result = gcOrphanPages({
    wikiRoot,
    state: {
      sources: {
        "documents/a.md": { status: "imported", sourceSha256: "aa".repeat(32), affectedPages: ["pages/owned.md"] },
      },
    },
  });
  assert.deepEqual(result, {
    removed: ["pages/nobody.md"],
    rewritten: ["pages/owned.md"],
    recompile: ["documents/a.md"],
  });
  assert.match(fs.readFileSync(path.join(wikiRoot, "pages", "owned.md"), "utf8"), /path: documents\/a\.md/);
});
