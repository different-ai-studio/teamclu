import { test } from "node:test";
import assert from "node:assert/strict";
import { makeAppMainSessionRepo } from "../src/lib/teamclu-apps/main-session-repo.js";
import { APP_ACTION_TOKEN_KIND, seal } from "../src/lib/provisioning/app-secrets.js";
import { buildAppActionEnv } from "../src/lib/provisioning/app-deploy.js";

// Server actions (spec 2026-11-29 §11): the repository's token check is the
// whole gate behind `auth: "app-token"`.

process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");

function fakeSupabase(opts: { sealed?: string | null; outcome?: string; message?: unknown }) {
  const calls: Array<{ fn: string; args: any }> = [];
  const client = {
    from(table: string) {
      if (table === "app_secret_mode") return {
        select() { return this; }, eq() { return this; },
        async maybeSingle() { return { data: { enabled: false }, error: null }; },
      };
      assert.equal(table, "app_secrets");
      const q: any = {
        filters: {} as Record<string, string>,
        select() { return q; },
        eq(col: string, val: string) { q.filters[col] = val; return q; },
        async maybeSingle() {
          assert.equal(q.filters.kind, APP_ACTION_TOKEN_KIND, "reads the action token, never the storage token");
          return { data: opts.sealed ? {
            ...q.filters, id: "s", app_environment_id: null, encryption_version: 1,
            credential_revision: 1, revoked_at: null, ciphertext: opts.sealed,
          } : null, error: null };
        },
      };
      return q;
    },
    async rpc(fn: string, args: any) {
      calls.push({ fn, args });
      if (fn === "post_app_server_action") {
        return {
          data: [{
            outcome: opts.outcome ?? "created",
            action: { id: "x1", status: "queued" },
            message: opts.message ?? { id: "m1", kind: "app_action" },
          }],
          error: null,
        };
      }
      return { data: { id: "x1", status: "done" }, error: null };
    },
  };
  return { client, calls };
}

test("a wrong token, a missing token and an app with no token look the same", async () => {
  for (const [sealed, token] of [
    [seal(APP_ACTION_TOKEN_KIND, "right"), "wrong"],
    [seal(APP_ACTION_TOKEN_KIND, "right"), ""],
    [null, "right"],
  ] as const) {
    const { client, calls } = fakeSupabase({ sealed });
    const repo = makeAppMainSessionRepo({ supabase: client });
    await assert.rejects(
      repo.postAppServerAction("a1", token, { name: "resume.evaluate", clientId: "c1" }),
      (err: any) => err.statusCode === 401 && !String(err.message).includes("right"),
    );
    assert.equal(calls.length, 0, "nothing is written before the token holds");
  }
});

test("the right token posts, passes the declared subject, and wakes the agent once", async () => {
  const { client, calls } = fakeSupabase({ sealed: seal(APP_ACTION_TOKEN_KIND, "right") });
  const published: unknown[] = [];
  const repo = makeAppMainSessionRepo({
    supabase: client,
    publishAgentInbox: async (m) => { published.push(m); },
  });
  const out = await repo.postAppServerAction("a1", "right", {
    name: "resume.evaluate",
    clientId: "application-a-123",
    data: { fileKey: "resumes/a-123.pdf" },
    subject: { ref: "a-123", label: "张三 · 申请 #123" },
  });
  assert.deepEqual(out, { outcome: "created", action: { id: "x1", status: "queued" } });
  assert.equal(calls[0].fn, "post_app_server_action");
  assert.equal(calls[0].args.p_subject_label, "张三 · 申请 #123");
  assert.deepEqual(calls[0].args.p_data, { fileKey: "resumes/a-123.pdf" });
  assert.equal(published.length, 1);
});

test("a duplicate or a refusal does not wake the agent", async () => {
  for (const outcome of ["duplicate", "server_actions_off", "daily_cap"]) {
    const { client } = fakeSupabase({ sealed: seal(APP_ACTION_TOKEN_KIND, "t"), outcome });
    const published: unknown[] = [];
    const repo = makeAppMainSessionRepo({ supabase: client, publishAgentInbox: async (m) => { published.push(m); } });
    const out = await repo.postAppServerAction("a1", "t", { name: "a", clientId: "c" });
    assert.equal(out.outcome, outcome);
    assert.equal(published.length, 0, outcome);
  }
});

test("bad input is refused after the token, before the database", async () => {
  const { client, calls } = fakeSupabase({ sealed: seal(APP_ACTION_TOKEN_KIND, "t") });
  const repo = makeAppMainSessionRepo({ supabase: client });
  const bad: Array<[any, string]> = [
    [{ name: "Bad Name", clientId: "c" }, "invalid_name"],
    [{ name: "a", clientId: "" }, "invalid_client_id"],
    [{ name: "a", clientId: "c", data: { blob: "x".repeat(70 * 1024) } }, "invalid_body"],
    [{ name: "a", clientId: "c", subject: { label: "x".repeat(201) } }, "invalid_subject"],
  ];
  for (const [input, code] of bad) {
    await assert.rejects(repo.postAppServerAction("a1", "t", input), (err: any) => err.code === code, code);
  }
  assert.equal(calls.length, 0);
});

test("the action env names the app's own server-actions URL", () => {
  assert.deepEqual(buildAppActionEnv({ appId: "a1", token: "t", cloudApiUrl: "https://api.example" }), {
    TEAMCLU_APP_ID: "a1",
    TEAMCLU_ACTION_TOKEN: "t",
    TEAMCLU_ACTION_URL: "https://api.example/v1/apps/a1/server-actions",
  });
});
