import { createHmac, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { digest, digestPattern, fresh, type Check, type Proof } from "./audit.js";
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
    for (const path of [
      pin.apiReadback,
      pin.operationsReadback,
      ...(pin.devAcceptance ? [pin.devAcceptance] : []),
    ]) {
      ensure(isAbsolute(path));
      const directory = await realpath(dirname(path));
      ensure(outside(out, directory) && outside(root, directory));
    }
    ensure(pin.operationsReadback !== pin.apiReadback);
    return out;
  }
  const identity = {
    deployment,
    runId,
    commit: pin.commit,
    buildDigest: pin.buildDigest,
    pinDigest: digest(pin),
  };
  const mac = (data: unknown) =>
    createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(data)).digest("hex");
  const path = (name: string, run = runId) => join(root, run + "." + name + ".json");
  async function save(name: string, data: unknown, once = false) {
    const body = { ...identity, name, at: new Date().toISOString(), data };
    await write(path(name), JSON.stringify({ body, mac: mac(body) }), once);
  }
  async function checkpoint<T>(name: string, run = runId): Promise<T | null> {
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
          }),
    );
    return body.data;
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
  // A stale or missing row blocks the whole batch. Keep valid observations
  // available for the independent safety check of each committed writer.
  async function observationBatch(ids: string[], expectedStart?: string) {
    await validatePaths();
    const data = await read(pin.operationsReadback);
    ensure(data.platform === platform && data.deployment === deployment && data.runId === runId);
    const startedAt: string = data.startedAt;
    ensure(
      new Date(startedAt).toISOString() === startedAt && (!expectedStart || expectedStart === startedAt),
    );
    const records = new Map<string, Proof>();
    ensure(Array.isArray(data.records));
    const seen = new Set<string>();
    for (const row of data.records) {
      const id = row?.appId;
      if (typeof id !== "string" || !uuid.test(id)) continue;
      if (seen.has(id)) {
        records.delete(id);
        continue;
      }
      seen.add(id);
      if (fresh(row.observedAt) && row.observedAt >= startedAt) records.set(id, row);
    }
    const complete =
      data.records.length === ids.length && records.size === ids.length && ids.every((id) => records.has(id));
    return { startedAt, records, complete };
  }
  async function observations(ids: string[], expectedStart?: string) {
    const { startedAt, records, complete } = await observationBatch(ids, expectedStart);
    ensure(complete);
    return { startedAt, records };
  }
  async function report(checks: Check[], code: number, orphanCount: number) {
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
        { deployment, command, at, code, total: rows.length, orphanCount, totals, rows },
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
  // Only release engineering supplies the QA public key and deployment pins.
  // Never take keys, sign-off or exemptions from CLI arguments or a report.
  async function authorize() {
    if (deployment !== "prod") return;
    await validatePaths();
    ensure(
      pin.devAcceptance &&
        pin.qaPublicKey?.startsWith("-----BEGIN PUBLIC KEY-----") &&
        typeof pin.devPlatform === "string" &&
        pin.devPlatform.startsWith("https://") &&
        pin.devPlatform !== platform,
    );
    const key = createPublicKey(pin.qaPublicKey);
    const { body, signature } = await read(pin.devAcceptance);
    ensure(
      key.asymmetricKeyType === "ed25519" &&
        typeof signature === "string" &&
        verify(null, Buffer.from(JSON.stringify(body)), key, Buffer.from(signature, "base64")),
    );
    const age = Date.now() - Date.parse(body.issuedAt);
    ensure(
      age >= 0 &&
        age <= 86400000 &&
        new Date(body.issuedAt).toISOString() === body.issuedAt &&
        body.verdict === "PASS" &&
        body.deployment === "dev" &&
        body.platform === pin.devPlatform &&
        typeof body.runId === "string" &&
        /^[A-Za-z0-9_-]{1,80}$/.test(body.runId) &&
        body.runId !== runId &&
        body.prodPlatform === platform &&
        body.prodRunId === runId &&
        body.commit === pin.commit &&
        body.buildDigest === pin.buildDigest &&
        Number.isSafeInteger(body.total) &&
        body.total > 0 &&
        body.passed === body.total &&
        typeof body.inventoryDigest === "string" &&
        digestPattern.test(body.inventoryDigest) &&
        Object.keys(body.tests).length === 10,
    );
    for (let i = 1; i <= 10; i++) {
      const evidence = body.tests["T" + String(i).padStart(2, "0")];
      ensure(typeof evidence === "string" && digestPattern.test(evidence));
    }
  }
  return {
    save,
    load,
    verifyInvalidated,
    observationBatch,
    observations,
    report,
    candidate,
    validatePaths,
    authorize,
  };
}
