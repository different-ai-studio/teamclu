import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import {
  APP_CRON_SIGNING_KEY_KIND,
  CRON_SIGNATURE_HEADER,
  CRON_TIMESTAMP_HEADER,
  cronSignature,
  ensureAppCronSigningKey,
  loadAppCronSigningKey,
  signedCronHeaders,
  verifyCronSignature,
} from "../src/lib/app-cron-signing.js";
import { seal } from "../src/lib/provisioning/app-secrets.js";

const ENV = { APP_SECRETS_ENCRYPTION_KEY: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv;
const KEY = "k".repeat(43);
const NOW = 1_800_000_000;

function headersOf(map: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

function signed(over: Partial<Parameters<typeof cronSignature>[0]> = {}) {
  const input = { key: KEY, jobId: "job-1", timestamp: NOW, nonce: "n-1", method: "POST", path: "/api/cron/sync", body: "{}", ...over };
  return { input, headers: signedCronHeaders(input) };
}

test("a request the platform signed verifies with the same key", () => {
  const { input, headers } = signed();
  const out = verifyCronSignature({ key: KEY, method: "post", path: input.path, body: input.body, headers: headersOf(headers), now: NOW + 10 });
  assert.deepEqual(out, { ok: true, jobId: "job-1", nonce: "n-1" });
});

test("anything the signature covers cannot be changed in flight", () => {
  const { input, headers } = signed();
  const base = { key: KEY, method: "POST", path: input.path, body: input.body, now: NOW };
  const h = headersOf(headers);
  assert.equal(verifyCronSignature({ ...base, path: "/api/cron/other", headers: h }).ok, false, "path");
  assert.equal(verifyCronSignature({ ...base, method: "GET", headers: h }).ok, false, "method");
  assert.equal(verifyCronSignature({ ...base, body: '{"x":1}', headers: h }).ok, false, "body");
  assert.equal(verifyCronSignature({ ...base, key: "other".repeat(9), headers: h }).ok, false, "key");
  const otherJob = headersOf({ ...headers, "x-teamclu-cron-job": "job-2" });
  assert.equal(verifyCronSignature({ ...base, headers: otherJob }).ok, false, "a capture replayed under another job");
  const otherNonce = headersOf({ ...headers, "x-teamclu-cron-nonce": "n-2" });
  assert.equal(verifyCronSignature({ ...base, headers: otherNonce }).ok, false, "a fresh nonce on an old signature");
});

test("an old or future timestamp is refused even with a valid signature", () => {
  const { input, headers } = signed();
  const base = { key: KEY, method: "POST", path: input.path, body: input.body, headers: headersOf(headers) };
  assert.deepEqual(verifyCronSignature({ ...base, now: NOW + 301 }), { ok: false, reason: "stale" });
  assert.deepEqual(verifyCronSignature({ ...base, now: NOW - 301 }), { ok: false, reason: "stale" });
});

test("a request without the headers, or an app without a key, is refused as missing", () => {
  const { input, headers } = signed();
  assert.deepEqual(verifyCronSignature({ key: KEY, method: "POST", path: input.path, body: input.body, headers: headersOf({}), now: NOW }), { ok: false, reason: "missing" });
  assert.deepEqual(verifyCronSignature({ key: "", method: "POST", path: input.path, body: input.body, headers: headersOf(headers), now: NOW }), { ok: false, reason: "missing" });
});

test("no body and an empty body sign the same", () => {
  assert.equal(signed({ body: null }).headers[CRON_SIGNATURE_HEADER], signed({ body: "" }).headers[CRON_SIGNATURE_HEADER]);
  assert.match(signed().headers[CRON_SIGNATURE_HEADER], /^v1=[0-9a-f]{64}$/);
  assert.equal(signed().headers[CRON_TIMESTAMP_HEADER], String(NOW));
});

function secretsDb(rows: any[] = []) {
  return {
    rows,
    from(table: string) {
      if (table === "app_secret_mode") return {
        select() { return this; }, eq() { return this; },
        async maybeSingle() { return { data: { enabled: false }, error: null }; },
      };
      assert.equal(table, "app_secrets");
      const filters: Record<string, any> = {};
      const q: any = {
        select: () => q,
        eq: (c: string, v: any) => { filters[c] = v; return q; },
        maybeSingle: async () => ({ data: rows.find(r => Object.entries(filters).every(([c, v]) => r[c] === v)) ?? null, error: null }),
        upsert: async (row: any, opts: any = {}) => {
          const i = rows.findIndex(r => r.app_id === row.app_id && r.kind === row.kind);
          if (i >= 0 && opts.ignoreDuplicates) return { error: null };
          Object.assign(row, { revoked_at: null, encryption_version: 1, app_environment_id: null });
          if (i >= 0) rows[i] = row; else rows.push(row);
          return { error: null };
        },
      };
      return q;
    },
  };
}

test("the key is made once and kept across deploys", async () => {
  const db = secretsDb();
  const first = await ensureAppCronSigningKey(db, "app-1", ENV);
  const second = await ensureAppCronSigningKey(db, "app-1", ENV);
  assert.ok(first && first.length >= 43);
  assert.equal(second, first, "rotating would break requests landing mid-deploy");
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].kind, APP_CRON_SIGNING_KEY_KIND);
  assert.notEqual(db.rows[0].ciphertext, first, "stored sealed, never in the clear");
  assert.equal(await loadAppCronSigningKey(db, "app-1", ENV), first);
});

test("the env it is given is the one it seals and opens with", async () => {
  // process.env has no secrets key here; the call must not fall back to it.
  assert.equal(process.env.APP_SECRETS_ENCRYPTION_KEY, undefined);
  const db = secretsDb();
  const key = await ensureAppCronSigningKey(db, "app-1", ENV);
  assert.ok(key);
  assert.equal(await loadAppCronSigningKey(db, "app-1", ENV), key);
});

test("two first deploys at once end up with one key, the one that is stored", async () => {
  const rows: any[] = [];
  const db = secretsDb(rows);
  // Both read "no key yet" before either writes.
  const gate = new Promise<void>(r => setTimeout(r, 0));
  const slow = {
    from(t: string) {
      const q = db.from(t);
      const maybe = q.maybeSingle;
      q.maybeSingle = async () => { const out = await maybe(); await gate; return out; };
      return q;
    },
  };
  const [a, b] = await Promise.all([ensureAppCronSigningKey(slow, "app-1", ENV), ensureAppCronSigningKey(slow, "app-1", ENV)]);
  assert.equal(rows.length, 1);
  assert.equal(a, b, "the function and the scheduler must hold the same key");
  assert.equal(await loadAppCronSigningKey(db, "app-1", ENV), a);
});

test("a deployment without an app secrets key neither makes nor reads one", async () => {
  const db = secretsDb();
  assert.equal(await ensureAppCronSigningKey(db, "app-1", {}), undefined);
  assert.equal(await loadAppCronSigningKey(db, "app-1", {}), null);
  assert.equal(db.rows.length, 0);
});

test("an unreadable key means unsigned, not a failed run", async () => {
  const db = secretsDb([{ revoked_at: null, encryption_version: 1, app_environment_id: null, app_id: "app-1", kind: APP_CRON_SIGNING_KEY_KIND, ciphertext: seal("some_other_kind", "x", ENV) }]);
  assert.equal(await loadAppCronSigningKey(db, "app-1", ENV), null);
});

test("the template's copy of the verifier accepts what the platform signs", async () => {
  // Apps carry their own copy (templates/tanstack-postgres/src/lib/teamclu-cron.ts);
  // if the two drift, every templated app's cron silently starts answering 401.
  const { verifyTeamcluCron } = await import(new URL("../../../templates/tanstack-postgres/src/lib/teamclu-cron.ts", import.meta.url).href);
  const saved = process.env.TEAMCLU_CRON_SIGNING_KEY;
  process.env.TEAMCLU_CRON_SIGNING_KEY = KEY;
  try {
    const body = '{"kind":"daily"}';
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = signedCronHeaders({ key: KEY, jobId: "job-9", timestamp, nonce: "abc", method: "POST", path: "/api/cron/sync?full=1", body });
    const ok = new Request("https://a-x.apps.example.com/api/cron/sync?full=1", { method: "POST", headers, body });
    assert.deepEqual(verifyTeamcluCron(ok, body), { ok: true, jobId: "job-9", nonce: "abc" });
    const tampered = new Request("https://a-x.apps.example.com/api/cron/sync", { method: "POST", headers, body });
    assert.equal(verifyTeamcluCron(tampered, body).status, 401);
    delete process.env.TEAMCLU_CRON_SIGNING_KEY;
    const missing = verifyTeamcluCron(ok, body);
    assert.equal(missing.status, 503);
    assert.equal(missing.code, "CRON_SIGNING_UNAVAILABLE");
    assert.match(missing.reason, /APP_SECRETS_ENCRYPTION_KEY/, "names the cause a redeploy cannot fix, too");
  } finally {
    if (saved === undefined) delete process.env.TEAMCLU_CRON_SIGNING_KEY; else process.env.TEAMCLU_CRON_SIGNING_KEY = saved;
  }
});

test("a legacy retry cannot reuse or dispatch with a revoked signing key", async () => {
  const db = secretsDb();
  await ensureAppCronSigningKey(db, "app-1", ENV);
  db.rows[0].revoked_at = "now";
  await assert.rejects(ensureAppCronSigningKey(db, "app-1", ENV));
  await assert.rejects(loadAppCronSigningKey(db, "app-1", ENV));
  assert.equal(db.rows.length, 1);
});
