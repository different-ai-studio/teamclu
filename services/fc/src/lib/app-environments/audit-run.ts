import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { digest, digestPattern, type Check } from "./audit.js";
import { uuid } from "./inventory.js";

export type Options = {
  deployment: "dev" | "prod";
  runId: string;
  out: string;
  command: "inventory" | "shadow" | "verify" | "activate" | "resume";
  apply: boolean;
};

function ensure(value: unknown): asserts value {
  if (!value) throw Error("invalid_audit_input");
}

async function privateDir(path: string) {
  ensure(isAbsolute(path));
  const st = await lstat(path);
  ensure(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o077));
  return realpath(path);
}
function outside(dir: string, file: string) {
  const suffix = relative(dir, file);
  return suffix === ".." || suffix.startsWith("../");
}
async function read(path: string) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    ensure(
      st.isFile() &&
        st.nlink === 1 &&
        st.uid === process.getuid?.() &&
        !(st.mode & 0o077) &&
        st.size <= 16777216,
    );
    return JSON.parse(await fd.readFile("utf8"));
  } finally {
    await fd.close();
  }
}
async function write(path: string, body: string, once = false) {
  const tmp = join(dirname(path), randomUUID() + ".tmp");
  await writeFile(tmp, body, { mode: 0o600, flag: "wx", flush: true });
  if (once) {
    try {
      await link(tmp, path);
    } finally {
      await unlink(tmp);
    }
  } else await rename(tmp, path);
}

export async function auditRun(opts: Options, env: NodeJS.ProcessEnv) {
  const { deployment, runId, command } = opts;
  const pins = JSON.parse(env.APP_INVENTORY_PINS || "{}"),
    pin = pins[deployment];
  const platform = env.SUPABASE_URL,
    key = env.APP_ENVIRONMENT_AUDIT_KEY;
  ensure(
    platform &&
      pin?.platform === platform &&
      pins[deployment === "dev" ? "prod" : "dev"]?.platform !== platform,
  );
  ensure(
    digestPattern.test(key) &&
      /^[a-f0-9]{40}$/.test(pin.commit) &&
      digestPattern.test(pin.buildDigest) &&
      pin.profiles?.default,
  );
  const root = await privateDir(pin.checkpointDir);
  ensure(/^[A-Za-z0-9_-]{1,80}$/.test(runId));
  // Resolve the trusted checkpoint store first. The runner must invalidate a
  // previous acceptance even when its output or readback directory is gone.
  async function validatePaths() {
    const out = await privateDir(resolve(opts.out));
    ensure(outside(out, root) && outside(root, out));
    return out;
  }
  const identity = {
    deployment,
    runId,
    commit: pin.commit,
    buildDigest: pin.buildDigest,
    pinDigest: digest(pin),
    schema: "a1-batch-v1",
  };
  const mac = (data: unknown) =>
    createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(data)).digest("hex");
  const path = (name: string, run = runId) => join(root, run + "." + name + ".json");
  type Review = { approvalId: string; inventoryDigest: string };
  function review(inventory: unknown): Review | undefined {
    if (deployment !== "prod") return;
    return { approvalId: randomBytes(32).toString("hex"), inventoryDigest: digest(inventory) };
  }
  async function save(name: string, data: unknown, once = false, review?: Review) {
    const body = { ...identity, name, at: new Date().toISOString(), data, review };
    await write(path(name), JSON.stringify({ body, mac: mac(body) }), once);
  }
  async function checkpointBody(name: string, run = runId) {
    ensure(/^[A-Za-z0-9_-]{1,80}$/.test(run));
    const { body, mac: tag } = await read(path(name, run));
    ensure(
      mac(body) === tag &&
        body.name === name &&
        digest({ ...identity, runId: run }) ===
          digest({
            deployment: body.deployment,
            runId: body.runId,
            commit: body.commit,
            buildDigest: body.buildDigest,
            pinDigest: body.pinDigest,
            schema: body.schema,
          }),
    );
    return body;
  }
  async function checkpoint<T>(name: string, run = runId): Promise<T | null> {
    return (await checkpointBody(name, run)).data;
  }
  async function load<T>(name: string, run = runId): Promise<T> {
    const data = await checkpoint<T>(name, run);
    ensure(data != null);
    return data;
  }
  // Distinguish an authenticated invalidation from corruption or a missing file.
  async function verifyInvalidated() {
    return (await checkpoint("verify")) === null;
  }
  async function report(checks: Check[], code: number, orphanCount: number, approvalId?: string) {
    const rows = checks.map((c) => ({ ...c, appId: mac([deployment, c.appId]).slice(0, 24) }));
    const totals = Object.fromEntries(
      ["PASS", "PASS_WITH_WARNINGS", "FAILED", "BLOCKED", "SKIPPED", "UNPROCESSED"].map((status) => [
        status,
        rows.filter((c) => c.status === status).length,
      ]),
    );
    const base = join(await validatePaths(), runId + "-" + command);
    const at = new Date().toISOString();
    await write(
      base + ".json",
      JSON.stringify(
        { deployment, command, at, code, total: rows.length, orphanCount, totals, rows, approvalId },
        null,
        2,
      ),
    );
    await write(
      base + ".md",
      [
        "# A1 " + deployment + " " + command,
        at,
        "Exit " + code + " · " + rows.length + " apps · " + orphanCount + " orphans",
        ...(approvalId ? ["Approval ID " + approvalId] : []),
        Object.entries(totals)
          .map(([k, v]) => k + " " + v)
          .join(" · "),
        "",
        "| App | Result | Reasons | Fields |",
        "|---|---|---|---|",
        ...rows.map((c) =>
          [c.appId, c.status, c.reasonCodes.join(", "), c.changedFields.join(", ")].join(" | "),
        ),
        "",
      ].join("\n"),
    );
  }
  async function candidate(id: string) {
    ensure(uuid.test(id));
    try {
      return await load<{ initialId: string; code: string; targetRevision: string }>("candidate-" + id);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return null;
    }
  }
  // The operator records the user's decision outside this tool. Match it to
  // one authenticated verification, even when a rerun has identical receipts.
  async function authorize(inventoryDigest: string, receiptDigest: string) {
    const body = await checkpointBody("verify");
    ensure(body.data != null && digest(body.data) === receiptDigest);
    if (deployment !== "prod") return;
    const age = Date.now() - Date.parse(body.at);
    ensure(
      age >= 0 &&
        age <= 86400000 &&
        body.review?.inventoryDigest === inventoryDigest &&
        typeof body.review.approvalId === "string" &&
        digestPattern.test(body.review.approvalId) &&
        env.APP_ENVIRONMENT_APPROVED_VERIFY === body.review.approvalId,
    );
  }
  return {
    save,
    review,
    load,
    verifyInvalidated,
    report,
    candidate,
    validatePaths,
    authorize,
  };
}
