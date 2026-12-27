"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const os = require("node:os");

const workflow = fs.readFileSync(
  path.join(__dirname, "../../.github/workflows/prod-images.yml"),
  "utf8",
);
const planner = workflow.match(/python3 - <<'PY'\n([\s\S]+?)\n +PY\n/)[1]
  .split("\n").map((line) => line.slice(10)).join("\n");

function releasePlan(ref, changed, requested) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-release-plan-"));
  const output = path.join(temp, "output");
  const fixture = [
    "import json, os, subprocess",
    "subprocess.run = lambda *args, **kwargs: None",
    "subprocess.check_output = lambda *args, **kwargs: b'\\0'.join(",
    "    path.encode() for path in json.loads(os.environ['TEST_CHANGED_PATHS']))",
  ].join("\n");
  try {
    execFileSync("python3", ["-c", fixture + "\n" + planner], {
      env: {
        ...process.env,
        BEFORE: "a".repeat(40),
        EVENT: requested ? "workflow_dispatch" : "push",
        GITHUB_OUTPUT: output,
        GITHUB_REF: "refs/heads/" + ref,
        SELECTED: requested || "",
        TEST_CHANGED_PATHS: JSON.stringify(changed),
      },
    });
    const outputs = Object.fromEntries(fs.readFileSync(output, "utf8").trimEnd()
      .split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
    return {
      built: JSON.parse(outputs.matrix).include.map(({ service }) => service),
      released: outputs.dev_services,
    };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test("independent dev workloads release only their own image", () => {
  for (const [file, service] of [
    ["services/ops-mcp/src/server.ts", "ops-mcp"],
    ["apps/daemon/src/main.rs", "amuxd"],
    ["services/ai-gateway/src/index.ts", "ai-gateway"],
  ]) {
    assert.deepEqual(releasePlan("dev", [file]), { built: [service], released: service });
    assert.deepEqual(releasePlan("dev", [], service), { built: [service], released: service });
  }
});

test("key writer publishes only on dev and waits for a separate GitOps rollout", () => {
  const service = "app-api-key-writer";
  const inputs = ["services/app-api-key-writer/src/main.ts"];
  const imageOnly = { built: [service], released: "" };
  assert.deepEqual(releasePlan("dev", inputs), imageOnly);
  assert.deepEqual(releasePlan("dev", [], service), imageOnly);
  assert.deepEqual(releasePlan("dev", [...inputs, "services/fc/src/app.ts"]), {
    built: ["cloud-api", service, "db-migrate"],
    released: "cloud-api,db-migrate",
  });
  assert.ok(releasePlan("dev", [".github/workflows/prod-images.yml"]).built.includes(service));
  assert.deepEqual(releasePlan("main", inputs), { built: [], released: "" });
  assert.ok(!releasePlan("main", [], "all").built.includes(service));
  assert.throws(() => releasePlan("main", [], service), /must run from dev/);
});

test("platform inputs retain the paired images alongside independent workloads", () => {
  assert.deepEqual(releasePlan("dev", [
    "services/ops-mcp/src/server.ts",
    "services/ai-gateway/src/index.ts",
    "services/supabase/migrations/20261213000000_example.sql",
  ]), {
    built: ["ops-mcp", "db-migrate", "ai-gateway", "cloud-api"],
    released: "ops-mcp,db-migrate,ai-gateway,cloud-api",
  });
});

test("main builds do not select a Hangzhou dev rollout", () => {
  assert.deepEqual(releasePlan("main", ["services/ops-mcp/src/server.ts"]), {
    built: ["ops-mcp"],
    released: "",
  });
  assert.deepEqual(releasePlan("main", [], "ai-gateway"), {
    built: ["ai-gateway"],
    released: "",
  });
});
