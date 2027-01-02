import { test } from "node:test";
import assert from "node:assert/strict";
import { findVerifiedEmail } from "../../src/lib/approvals/verified-email.js";

const account = (email: string, over: Record<string, unknown> = {}) =>
  ({ email, email_confirmed_at: "2026-12-01T00:00:00Z", ...over });

function client(users: Record<string, any>, linked: string[] = Object.keys(users)) {
  return {
    auth: { admin: { getUserById: async (id: string) => users[id]
      ? { data: { user: { id, ...users[id] } }, error: null }
      : { data: { user: null }, error: { status: 404, code: "user_not_found" } } } },
    rpc: async (fn: string, args: any) => {
      assert.equal(fn, "person_identities");
      return { data: [args.p_user_id, ...linked], error: null };
    },
  };
}
const find = (users: Record<string, any>, phoneDomain = "") => findVerifiedEmail(client(users), "me", phoneDomain);

test("a confirmed email is the answer, trimmed and lowercased", async () => {
  assert.equal(await find({ me: account("  Li.Wei@Example.COM "), other: account("chen@example.com") }), "li.wei@example.com");
  assert.equal(await find({ me: account("li@teamclu.cn") }), "li@teamclu.cn");
});

test("an account without a real, confirmed email has none", async () => {
  for (const user of [
    account("li@example.com", { email_confirmed_at: null }),
    account("li@example.com", { deleted_at: "2026-12-02T00:00:00Z" }),
    account("li@example.com", { is_sso_user: true }),
    account("li@example.com", { app_metadata: { provider: "sso:abc" } }),
    account("li@example.com", { identities: [{ provider: "sso:abc" }] }),
    account(""),
    account("wx_abc@teamclu.wecom"),
    account("13800000000@teamclu.mobile"),
    account("abc@teamclu.betly"),
    account("abc@teamclu.acme", { app_metadata: { sso_provider: "acme" } }),
    account("daemon.1@amuxd.run"),
  ]) assert.equal(await find({ me: user }), null, JSON.stringify(user));
  assert.equal(await find({ me: account("138@phone.example.com") }, "Phone.Example.com"), null);
  assert.equal(await find({}), null);
  assert.equal(await findVerifiedEmail(client({}), "", ""), null);
});

test("without one of its own, the single email among linked accounts is used", async () => {
  const me = account("wx@teamclu.wecom");
  assert.equal(await find({ me, a: account("chen@example.com") }), "chen@example.com");
  assert.equal(await find({ me, a: account("chen@example.com"), b: account("CHEN@example.com") }), "chen@example.com");
  assert.equal(await find({ me, a: account("chen@example.com"), b: account("li@example.com") }), null);
  assert.equal(await findVerifiedEmail(client({ me }, ["gone"]), "me", ""), null);
  const many = Array.from({ length: 21 }, (_, i) => `u${i}`);
  assert.equal(await findVerifiedEmail(client({ me, u0: account("chen@example.com") }, many), "me", ""), null);
});

test("a failed lookup is an error, not a missing email", async () => {
  const down = client({});
  down.auth.admin.getUserById = async () => ({ data: { user: null }, error: { status: 503, code: "unavailable" } });
  await assert.rejects(findVerifiedEmail(down, "me", ""), { status: 503 });
  const noLinks: any = client({ me: account("wx@teamclu.wecom") });
  noLinks.rpc = async () => ({ data: null, error: { code: "42501" } });
  await assert.rejects(findVerifiedEmail(noLinks, "me", ""), { code: "42501" });
});
