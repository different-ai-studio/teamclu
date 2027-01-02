import { APP_ENVIRONMENT_COLUMNS } from "../src/lib/supabase-repo/shared.js";
import { appsSupabase, appsRepo, fakeGitea } from "./fixtures/apps-repository.js";
import { startDeploy as provisionStartDeploy, finalizeDeploy as provisionFinalizeDeploy } from "../src/lib/provisioning/app-deploy.js";
import { ApiError } from "../src/lib/http-utils.js";
import { installOriginEnv, ORIGIN_ENV } from "./fixtures/apps-origin-auth/config.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { SignJWT } from "jose";
import {
  createSupabaseBusinessRepository,
  createSupabaseAuthRepository,
  publishableKeyFromEnv,
} from "../src/lib/supabase-repo.js";
import { DEFAULT_MESSAGE_LIST_LIMIT } from "../src/lib/routing-utils.js";
import { preflightAppDeploy } from "../src/lib/provisioning/app-deploy-preflight.js";
import { CLIENT_PROVISION_ERROR_FALLBACK } from "../src/lib/validation/app-status.js";

test("createSupabaseBusinessRepository creates caller-scoped Supabase client", async () => {
  const calls = [];
  const repo = createSupabaseBusinessRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    accessToken: "caller-token",
    createClient(url, key, options) {
      calls.push({ url, key, options });
      return fakeSupabase();
    },
  });

  await repo.listSessions({ limit: 25, teamId: "team-1" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.supabase.co");
  assert.equal(calls[0].key, "publishable-key");
  assert.deepEqual(calls[0].options.auth, { persistSession: false, autoRefreshToken: false });
  assert.deepEqual(calls[0].options.global.headers, { Authorization: "Bearer caller-token" });
  // realtime transport is wired so supabase-js doesn't crash on Node 20 (FC runtime);
  // we don't assert on its identity, just that it's set.
  assert.ok(calls[0].options.realtime?.transport, "expected realtime transport to be set");
  // Same treatment for the URL-length guard: identity isn't the contract, being
  // wired is — an unguarded fetch is how a 48KB PostgREST URL reached kong.
  assert.equal(typeof calls[0].options.global.fetch, "function", "expected guarded fetch");
});

test("attachment downloads verify the caller's team before reading Storage", async () => {
  const teamId = "00000000-0000-4000-8000-000000000001";
  const storagePath = `${teamId}/session/a/file.png`;
  const encoded = encodeURIComponent(storagePath);
  const bytes = Uint8Array.of(1, 2, 3);

  for (const isMember of [false, true]) {
    const rpcCalls = [];
    const storageCalls = [];
    const supabase = fakeSupabase({ rpcCalls, rpcData: { is_team_member: isMember } });
    supabase.storage = {
      from(bucket) {
        return {
          async download(path) {
            storageCalls.push({ bucket, path });
            return { data: new Blob([bytes], { type: "image/png" }), error: null };
          },
        };
      },
    };
    const repo = createRepo(supabase);
    const download = () => repo.downloadAttachment(encoded);
    const thumbnail = () => repo.downloadAttachmentThumbnail(storagePath, {
      bucket: "attachments", width: 100, quality: 70,
    });

    if (isMember) {
      assert.deepEqual((await download()).bytes, Buffer.from(bytes));
      assert.deepEqual((await thumbnail()).bytes, Buffer.from(bytes));
      assert.equal(storageCalls.length, 2);
    } else {
      const isForbidden = (error) => error instanceof ApiError && error.statusCode === 403;
      await assert.rejects(download, isForbidden);
      await assert.rejects(thumbnail, isForbidden);
      assert.equal(storageCalls.length, 0);
    }
    assert.deepEqual(rpcCalls, Array.from({ length: 2 }, () => ({
      name: "is_team_member", args: { target_team_id: teamId },
    })));
  }
});

test("publishableKeyFromEnv prefers publishable key and falls back to anon key", () => {
  assert.equal(publishableKeyFromEnv({ SUPABASE_PUBLISHABLE_KEY: "pk", SUPABASE_ANON_KEY: "anon" }), "pk");
  assert.equal(publishableKeyFromEnv({ SUPABASE_ANON_KEY: "anon" }), "anon");
});

test("listSessions maps current actor session rpc rows", async () => {
  const rpcCalls = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: {
      list_current_actor_sessions: [{
        id: "session-1",
        team_id: "team-1",
        title: "Plan",
        mode: "collab",
        idea_id: "idea-1",
        last_message_at: "2026-05-27T01:00:00Z",
        last_message_preview: "hello",
        has_unread: true,
        created_at: "2026-05-26T01:00:00Z",
        updated_at: "2026-05-27T01:00:00Z",
      }],
    },
  }));

  const rows = await repo.listSessions({
    limit: 10,
    teamId: "team-1",
    kind: "regular",
    cursor: { lastMessageAt: "2026-05-27T00:00:00Z", createdAt: "2026-05-26T00:00:00Z", id: "s0" },
  });

  // p_team_id arrived with 20260802000000_session_list_team_and_idea_scope and
  // became mandatory in 20260804020000 — it is what resolves the caller's
  // actor. p_idea_id stays optional and is passed as null when unset.
  assert.deepEqual(rpcCalls, [{
    name: "list_current_actor_sessions",
    args: {
      p_limit: 10,
      p_before_last_message_at: "2026-05-27T00:00:00Z",
      p_before_created_at: "2026-05-26T00:00:00Z",
      p_before_id: "s0",
      p_team_id: "team-1",
      p_idea_id: null,
      p_kind: "regular",
    },
  }]);
  // The row grew after this test was written: source/cronJobId came with cron
  // sessions, participantCount with the list redesign, hasMention with the
  // mention badge (#1835). A fixture that omits
  // them exercises the defaults, which is the contract clients rely on.
  assert.deepEqual(rows, [{
    id: "session-1",
    teamId: "team-1",
    title: "Plan",
    mode: "collab",
    ideaId: "idea-1",
    lastMessageAt: "2026-05-27T01:00:00Z",
    lastMessagePreview: "hello",
    hasUnread: true,
    hasMention: false,
    // 20261202000000 columns, absent from this fixture: null, not 0, so a
    // client can tell "no count" from "nothing unread".
    unreadCount: null,
    lastReadAt: null,
    pinnedAt: null,
    source: "user",
    cronJobId: null,
    summary: null,
    primaryAgentId: null,
    createdByActorId: null,
    participantCount: 0,
    appId: null,
    createdAt: "2026-05-26T01:00:00Z",
    updatedAt: "2026-05-27T01:00:00Z",
    // No session_participants rows in this fixture.
    participantActorIds: [],
  }]);
});

test("listSessions attaches the first joined participants per row, capped", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    rpcData: {
      list_current_actor_sessions: [
        { id: "session-1", team_id: "team-1", title: "A", created_at: "2026-05-26T01:00:00Z" },
        { id: "session-2", team_id: "team-1", title: "B", created_at: "2026-05-26T01:00:00Z" },
      ],
    },
    tableData: {
      session_participants: [
        { session_id: "session-1", actor_id: "a1", joined_at: "2026-05-26T01:00:00Z" },
        { session_id: "session-1", actor_id: "a2", joined_at: "2026-05-26T01:01:00Z" },
        { session_id: "session-1", actor_id: "a3", joined_at: "2026-05-26T01:02:00Z" },
        { session_id: "session-1", actor_id: "a4", joined_at: "2026-05-26T01:03:00Z" },
        { session_id: "session-1", actor_id: "a5", joined_at: "2026-05-26T01:04:00Z" },
        { session_id: "session-2", actor_id: "b1", joined_at: "2026-05-26T01:00:00Z" },
      ],
    },
  }));

  const rows = await repo.listSessions({ limit: 10, teamId: "team-1" });

  assert.deepEqual(rows.map((row) => row.participantActorIds), [["a1", "a2", "a3", "a4"], ["b1"]]);
});

test("listSessions keeps the page when the participant read fails", async () => {
  const repo = createRepo(fakeSupabase({
    rpcData: {
      list_current_actor_sessions: [{ id: "session-1", team_id: "team-1", title: "A" }],
    },
    tableErrors: { session_participants: { code: "42501", message: "rls denied" } },
  }));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const rows = await repo.listSessions({ limit: 10, teamId: "team-1" });
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].participantActorIds, []);
  } finally {
    console.warn = warn;
  }
});

test("listSessions batches participant previews and preserves page order and fallback", async (t) => {
  const cases = [
    { count: 0, batches: [] },
    { count: 1, batches: [1] },
    { count: 50, batches: [50] },
    { count: 51, batches: [51] },
    { count: 52, batches: [51, 1] },
    { count: 100, batches: [51, 49] },
    { count: 101, batches: [51, 50] },
    { count: 101, batches: [51, 50], failSecond: true },
  ];
  for (const { count, batches, failSecond } of cases) {
    await t.test(`${count} sessions${failSecond ? ", second batch fails" : ""}`, async (t) => {
      const sessionIds = Array.from({ length: count }, (_, index) =>
        `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`).reverse();
      const emptyPreviewId = count > 1 ? sessionIds.at(-1) : undefined;
      const requestedIds: string[][] = [];
      const orders: Array<string | null> = [];
      const repo = createRepo(null, {
        createClient(url, key, options) {
          return createClient(url, key, {
            ...options,
            global: {
              ...options.global,
              async fetch(input) {
                const request = new URL(String(input));
                if (request.pathname === "/rest/v1/rpc/list_current_actor_sessions") {
                  return Response.json(sessionIds.map((id) => ({ id, team_id: "team-1" })));
                }
                assert.equal(request.pathname, "/rest/v1/session_participants");
                const ids = request.searchParams.get("session_id")!.slice(4, -1).split(",");
                requestedIds.push(ids);
                orders.push(request.searchParams.get("order"));
                if (failSecond && requestedIds.length === 2) {
                  return new Response("Bad Gateway", { status: 502 });
                }
                return Response.json(ids.filter((id) => id !== emptyPreviewId).sort().flatMap((session_id) =>
                  Array.from({ length: 5 }, (_, index) => ({ session_id, actor_id: `${session_id}/${index}` }))));
              },
            },
          });
        },
      });
      const warn = t.mock.method(console, "warn", () => {});

      const rows = await repo.listSessions({ limit: Math.max(count, 1), teamId: "team-1" });

      assert.deepEqual(requestedIds.map((ids) => ids.length), batches);
      assert.deepEqual(requestedIds.flat(), sessionIds);
      assert.deepEqual(orders, batches.map(() => "joined_at.asc,actor_id.asc"));
      assert.deepEqual(rows.map((row) => row.id), sessionIds);
      assert.deepEqual(rows.map((row) => row.participantActorIds), sessionIds.map((id) =>
        failSecond || id === emptyPreviewId ? [] : Array.from({ length: 4 }, (_, index) => `${id}/${index}`)));
      assert.equal(warn.mock.callCount(), failSecond ? 1 : 0);
    });
  }
});

test("listSessions carries unread count, read position and pin (20261202000000)", async () => {
  const repo = createRepo(fakeSupabase({
    rpcData: {
      list_current_actor_sessions: [{
        id: "session-1",
        team_id: "team-1",
        title: "Plan",
        mode: "collab",
        has_unread: true,
        unread_count: 7,
        last_read_at: "2026-12-01T10:00:00Z",
        pinned_at: "2026-12-01T09:00:00Z",
      }, {
        id: "session-2",
        team_id: "team-1",
        title: "Quiet",
        mode: "collab",
        has_unread: false,
        unread_count: 0,
        last_read_at: null,
        pinned_at: null,
      }],
    },
  }));

  const rows = await repo.listSessions({ limit: 10, teamId: "team-1" });
  assert.deepEqual(
    rows.map((r: any) => [r.unreadCount, r.lastReadAt, r.pinnedAt]),
    [[7, "2026-12-01T10:00:00Z", "2026-12-01T09:00:00Z"], [0, null, null]],
  );
});

test("updateOwnedAgentProfile sends an avatar-only patch to update_owned_agent_avatar alone", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await repo.updateOwnedAgentProfile("agent-1", { displayName: null, avatarUrl: "https://cdn.example.com/a.png" });
  assert.deepEqual(rpcCalls, [{
    name: "update_owned_agent_avatar",
    args: { p_agent_id: "agent-1", p_avatar_url: "https://cdn.example.com/a.png" },
  }]);
});

test("updateOwnedAgentProfile leaves the avatar alone when the patch omits it", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await repo.updateOwnedAgentProfile("agent-1", { displayName: "Renamed", visibility: "team" });
  assert.deepEqual(rpcCalls, [{
    name: "update_owned_agent_profile",
    args: { p_agent_id: "agent-1", p_display_name: "Renamed", p_visibility: "team" },
  }]);
});

test("updateOwnedAgentProfile rejects a patch that changes nothing", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await assert.rejects(
    () => repo.updateOwnedAgentProfile("agent-1", { displayName: null }),
    (err: any) => err?.statusCode === 400,
  );
  assert.deepEqual(rpcCalls, []);
});

test("updateOwnedAgentProfile passes a non-owner refusal through for the 403 mapping", async () => {
  const repo = createRepo(fakeSupabase({
    rpcErrors: { update_owned_agent_avatar: { code: "42501", message: "only agent owner can update agent avatar" } },
  }));
  await assert.rejects(
    () => repo.updateOwnedAgentProfile("agent-1", { avatarUrl: null }),
    (err: any) => err?.code === "42501",
  );
});

test("setSessionPinned calls the RPC and returns the caller's pin time", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: { set_current_actor_session_pinned: "2026-12-02T08:00:00Z" },
  }));
  assert.deepEqual(await repo.setSessionPinned("session-1", true), {
    sessionId: "session-1",
    pinnedAt: "2026-12-02T08:00:00Z",
  });
  assert.deepEqual(rpcCalls, [{
    name: "set_current_actor_session_pinned",
    args: { p_session_id: "session-1", p_pinned: true },
  }]);
});

test("setSessionPinned maps the RPC's SQLSTATEs to 404 / 403", async () => {
  for (const [code, status] of [["P0002", 404], ["42501", 403]] as const) {
    const repo = createRepo(fakeSupabase({
      rpcErrors: { set_current_actor_session_pinned: { code, message: "x" } },
    }));
    await assert.rejects(
      () => repo.setSessionPinned("session-1", false),
      (err: any) => err?.statusCode === status,
    );
  }
});

test("registerLiveActivityToken and deleteLiveActivityToken call their RPCs", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await repo.registerLiveActivityToken("session-1", { deviceId: "d1", token: "00ff00ff00ff00ff" });
  await repo.deleteLiveActivityToken("session-1", { deviceId: "d1", token: "00ff00ff00ff00ff" });
  assert.deepEqual(rpcCalls, [
    {
      name: "upsert_current_user_live_activity_token",
      args: { p_session_id: "session-1", p_device_id: "d1", p_token: "00ff00ff00ff00ff" },
    },
    {
      name: "delete_current_user_live_activity_token",
      args: { p_session_id: "session-1", p_device_id: "d1", p_token: "00ff00ff00ff00ff" },
    },
  ]);
});

test("registerLiveActivityToken answers 404 for a session the caller is not in", async () => {
  const repo = createRepo(fakeSupabase({
    rpcErrors: { upsert_current_user_live_activity_token: { code: "P0002", message: "session not found" } },
  }));
  await assert.rejects(
    () => repo.registerLiveActivityToken("session-x", { deviceId: "d1", token: "00ff00ff00ff00ff" }),
    (err: any) => err?.statusCode === 404,
  );
});

test("listSessions carries the app a session belongs to", async () => {
  // `amux.sessions.app_id` reached the list RPC in 20260907000000. It is what
  // lets a client tell an app's session from any other; before it, the sidebar
  // had only the workspace label — that directory's basename, which for an
  // app's checkout is the app's own uuid.
  const repo = createRepo(fakeSupabase({
    rpcData: {
      list_current_actor_sessions: [{
        id: "session-1",
        team_id: "team-1",
        title: "teamclu website",
        mode: "collab",
        created_at: "2026-05-26T01:00:00Z",
        updated_at: "2026-05-27T01:00:00Z",
        app_id: "app-9",
      }],
    },
  }));

  const rows = await repo.listSessions({ limit: 10, teamId: "team-1" });
  assert.equal(rows[0].appId, "app-9");
});

test("listSessionsV2 calls list_current_actor_sessions_v2 with required kind", async () => {
  const rpcCalls = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: {
      list_current_actor_sessions_v2: [{
        id: "session-1",
        team_id: "team-1",
        title: "Plan",
        mode: "collab",
        idea_id: null,
        last_message_at: "2026-05-27T01:00:00Z",
        last_message_preview: "hello",
        has_unread: false,
        created_at: "2026-05-26T01:00:00Z",
        updated_at: "2026-05-27T01:00:00Z",
        source: "user",
        app_id: null,
      }],
    },
  }));

  const rows = await repo.listSessionsV2({
    limit: 10,
    teamId: "team-1",
    kind: "channel",
    cursor: { lastMessageAt: "2026-05-27T00:00:00Z", createdAt: "2026-05-26T00:00:00Z", id: "s0" },
  });

  assert.deepEqual(rpcCalls, [{
    name: "list_current_actor_sessions_v2",
    args: {
      p_team_id: "team-1",
      p_kind: "channel",
      p_limit: 10,
      p_before_last_message_at: "2026-05-27T00:00:00Z",
      p_before_created_at: "2026-05-26T00:00:00Z",
      p_before_id: "s0",
      p_idea_id: null,
    },
  }]);
  assert.equal(rows[0].id, "session-1");
});

test("listSessionsV2 refuses missing or invalid kind", async () => {
  const repo = createRepo(fakeSupabase({ rpcData: {} }));
  await assert.rejects(
    () => repo.listSessionsV2({ limit: 10, teamId: "team-1" }),
    (err: any) => err.statusCode === 400,
  );
  await assert.rejects(
    () => repo.listSessionsV2({ limit: 10, teamId: "team-1", kind: "all" }),
    (err: any) => err.statusCode === 400,
  );
});

test("insertMessage writes a messages row and maps response", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      messages: [{
        id: "message-1",
        team_id: "team-1",
        session_id: "session-1",
        turn_id: null,
        sender_actor_id: "actor-1",
        reply_to_message_id: null,
        kind: "text",
        content: "hello",
        metadata: null,
        model: null,
        created_at: "2026-05-27T01:00:00Z",
        updated_at: null,
      }],
    },
  }));

  const message = await repo.insertMessage("session-1", {
    id: "message-1",
    teamId: "team-1",
    senderActorId: "actor-1",
    content: "hello",
  });

  assert.equal(tableCalls[0].table, "messages");
  assert.equal(tableCalls[0].op, "insert");
  assert.deepEqual(tableCalls[0].row, {
    id: "message-1",
    team_id: "team-1",
    session_id: "session-1",
    sender_actor_id: "actor-1",
    kind: "text",
    content: "hello",
    metadata: {},
    model: null,
    turn_id: null,
    reply_to_message_id: null,
  });
  assert.equal(message.id, "message-1");
  assert.equal(message.teamId, "team-1");
  assert.equal(message.senderActorId, "actor-1");
});

test("insertMessage calls injected fanoutMessage once with the whole snake_case row", async () => {
  const calls: any[] = [];
  const repo = createRepo(fakeSupabase({
    tableData: {
      messages: [{
        id: "message-1",
        team_id: "team-1",
        session_id: "session-1",
        turn_id: null,
        sender_actor_id: "actor-1",
        reply_to_message_id: null,
        kind: "text",
        content: "hello",
        metadata: null,
        model: null,
        created_at: "2026-05-27T01:00:00Z",
        updated_at: null,
      }],
    },
  }), {
    fanoutMessage: async (record) => { calls.push(record); },
  });

  const message = await repo.insertMessage("session-1", {
    id: "message-1",
    teamId: "team-1",
    senderActorId: "actor-1",
    content: "hello",
  });

  await new Promise((r) => setImmediate(r));

  assert.equal(calls.length, 1, "fanoutMessage should be called exactly once");
  assert.equal(calls[0].id, message.id);
  assert.equal(calls[0].session_id, "session-1");
  assert.equal(calls[0].team_id, "team-1");
  assert.equal(calls[0].sender_actor_id, "actor-1");
  assert.equal(calls[0].kind, "text");
  assert.equal(calls[0].content, "hello");
  // The agent inbox carries the row itself, so the fields the six-field digest
  // used to drop have to survive the hop — `metadata` above all, it holds
  // `mention_actor_ids`.
  assert.ok("metadata" in calls[0], "metadata must reach the fan-out");
  assert.ok("turn_id" in calls[0], "turn_id must reach the fan-out");
  assert.ok("created_at" in calls[0], "created_at must reach the fan-out");
});

test("insertMessage succeeds even when fanoutMessage throws", async () => {
  const repo = createRepo(fakeSupabase({
    tableData: {
      messages: [{
        id: "message-2",
        team_id: "team-1",
        session_id: "session-1",
        turn_id: null,
        sender_actor_id: "actor-1",
        reply_to_message_id: null,
        kind: "text",
        content: "push throws",
        metadata: null,
        model: null,
        created_at: "2026-05-27T01:00:00Z",
        updated_at: null,
      }],
    },
  }), {
    fanoutMessage: async () => { throw new Error("push failure"); },
  });

  const message = await repo.insertMessage("session-1", {
    id: "message-2",
    teamId: "team-1",
    senderActorId: "actor-1",
    content: "push throws",
  });

  await new Promise((r) => setImmediate(r));

  assert.equal(message.id, "message-2");
});

test("auth repo claimInvite calls claim_team_invite RPC anonymously", async () => {
  // The bootstrap claim flow has no caller bearer; the auth repo must use an
  // anon-key Supabase client (no Authorization header) to invoke the
  // SECURITY DEFINER RPC `claim_team_invite`.
  const createCalls = [];
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    createClient(url, key, options) {
      createCalls.push({ url, key, options });
      return fakeSupabase({
        rpcData: {
          claim_team_invite: [{
            actor_id: "actor-1",
            team_id: "team-1",
            actor_type: "agent",
            display_name: "Daemon",
            refresh_token: "refresh-1",
          }],
        },
      });
    },
  });

  assert.deepEqual(await repo.claimInvite("invite-token"), {
    actorId: "actor-1",
    teamId: "team-1",
    actorType: "agent",
    displayName: "Daemon",
    refreshToken: "refresh-1",
  });
  // Auth repo must NOT attach a caller bearer header.
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].options.global, undefined);
});

test("auth repo claimInvite forwards the caller bearer for member claims", async () => {
  // Member claims arrive authenticated: the joining user's bearer must reach
  // PostgREST so the RPC resolves auth.uid(). The repo builds a per-token client
  // with an Authorization header instead of using the shared anon client.
  // roles_users member binding is written with service-role (RLS chicken-egg).
  const createCalls = [];
  const adminCalls: any[] = [];
  const admin = fakeSupabase({
    tableCalls: adminCalls,
    tableData: {
      teams: [{ id: "team-9", oid: "org-9" }],
      roles: [{ id: "role-member", org_id: "org-9", code: "member", is_system: true }],
      org_roles_users: [],
    },
  });
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    createServiceRoleClient: () => admin,
    createClient(url, key, options) {
      createCalls.push({ url, key, options });
      return fakeSupabase({
        auth: {
          async getUser() {
            return { data: { user: { id: "joiner-user-1" } }, error: null };
          },
        },
        rpcData: {
          claim_team_invite: [{
            actor_id: "actor-9",
            team_id: "team-9",
            actor_type: "member",
            display_name: "Joiner",
            refresh_token: null,
          }],
        },
      });
    },
  });

  assert.deepEqual(await repo.claimInvite("invite-token", { accessToken: "member-jwt" }), {
    actorId: "actor-9",
    teamId: "team-9",
    actorType: "member",
    displayName: "Joiner",
    refreshToken: null,
  });
  // Two clients: the shared anon client at construction, then a per-token
  // authed client carrying the caller bearer.
  assert.equal(createCalls.length, 2);
  assert.equal(createCalls[1].options.global.headers.Authorization, "Bearer member-jwt");
  const insert = adminCalls.find((c) => c.table === "org_roles_users" && c.op === "insert");
  assert.ok(insert, "member roles_users must be inserted via service-role");
  assert.equal(insert.row.user_id, "joiner-user-1");
  assert.equal(insert.row.role_id, "role-member");
});

test("auth repo claimInvite grants the org role to the identity the actor joined as", async () => {
  // claim_team_invite joins as the caller's identity IN the team's org, minting
  // a new account when the caller already has one elsewhere. The role belongs
  // to that identity, not to the account that sent the request.
  const adminCalls: any[] = [];
  const admin = fakeSupabase({
    tableCalls: adminCalls,
    tableData: {
      actors: [{ id: "actor-9", user_id: "identity-in-org-9" }],
      teams: [{ id: "team-9", oid: "org-9" }],
      roles: [{ id: "role-member", org_id: "org-9", code: "member", is_system: true }],
      org_roles_users: [],
    },
  });
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    createServiceRoleClient: () => admin,
    createClient() {
      return fakeSupabase({
        auth: {
          async getUser() {
            return { data: { user: { id: "caller-account" } }, error: null };
          },
        },
        rpcData: {
          claim_team_invite: [{
            actor_id: "actor-9",
            team_id: "team-9",
            actor_type: "member",
            display_name: "Joiner",
            refresh_token: "rt-for-identity",
          }],
        },
      });
    },
  });

  const result = await repo.claimInvite("invite-token", { accessToken: "member-jwt" });
  assert.equal(result.refreshToken, "rt-for-identity");
  const insert = adminCalls.find((c) => c.table === "org_roles_users" && c.op === "insert");
  assert.ok(insert, "member roles_users must be inserted via service-role");
  assert.equal(insert.row.user_id, "identity-in-org-9");
});

test("auth repo claimInvite fails loud when member claim has no authenticated user", async () => {
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    createServiceRoleClient: () => fakeSupabase(),
    createClient() {
      return fakeSupabase({
        auth: {
          async getUser() {
            return { data: { user: null }, error: null };
          },
        },
        rpcData: {
          claim_team_invite: [{
            actor_id: "actor-9",
            team_id: "team-9",
            actor_type: "member",
            display_name: "Joiner",
            refresh_token: null,
          }],
        },
      });
    },
  });

  await assert.rejects(
    () => repo.claimInvite("invite-token", { accessToken: "member-jwt" }),
    (err: any) => err?.statusCode === 401 && /member org role/.test(err.message),
  );
});

test("repository throws upstream errors without hiding Supabase error codes", async () => {
  const repo = createRepo(fakeSupabase({
    rpcErrors: {
      list_current_actor_sessions: { code: "42501", message: "rls denied" },
    },
  }));

  await assert.rejects(() => repo.listSessions({ teamId: "team-1" }), (err: any) => {
    assert.equal(err.code, "42501");
    return true;
  });
});

// Released clients that predate 20260804020000 send no teamId. They must keep
// getting a list rather than an error, via the deprecated un-scoped RPC.
// The un-scoped rpc this used to assert on is dropped in
// 20260810010000_drop_unscoped_session_list.sql. Without a team the query has no
// index to walk, so it scanned every participant row the caller had and sorted:
// 4.5s at 6k sessions, statement_timeout 500 past ~13k. Reject instead of
// reaching for a query that cannot scale.
test("listSessions refuses to run without a teamId", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));

  await assert.rejects(
    () => repo.listSessions({ limit: 10 }),
    (err: any) => err?.statusCode === 400 && err?.code === "validation_failed",
  );
  assert.equal(rpcCalls.length, 0, "must not issue an un-scoped rpc");
});

test("createSupabaseAuthRepository refreshAccessToken calls Supabase auth endpoint", async () => {
  const fetchCalls = [];
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "anon-key",
    async fetchImpl(url, options) {
      fetchCalls.push({ url, options });
      return new Response(JSON.stringify({
        access_token: "new-at",
        refresh_token: "new-rt",
        expires_at: 1234567890,
      }), { status: 200 });
    },
  });

  const result = await repo.refreshAccessToken({ refreshToken: "old-rt" });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://example.supabase.co/auth/v1/token?grant_type=refresh_token");
  assert.equal(fetchCalls[0].options.method, "POST");
  assert.equal(fetchCalls[0].options.headers.apikey, "anon-key");
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { refresh_token: "old-rt" });
  assert.deepEqual(result, { accessToken: "new-at", refreshToken: "new-rt", expiresAt: 1234567890 });
});

test("createSupabaseAuthRepository refreshAccessToken throws on auth failure", async () => {
  const repo = createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "anon-key",
    async fetchImpl() {
      return new Response("Invalid refresh token", { status: 401 });
    },
  });

  await assert.rejects(
    () => repo.refreshAccessToken({ refreshToken: "bad-rt" }),
    (err: any) => {
      assert.equal(err.statusCode, 401);
      assert.equal(err.code, "missing_auth");
      return true;
    },
  );
});

test("renameTeam maps rename_team output columns onto the team shape", async () => {
  const rpcCalls = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: {
      rename_team: [{ team_id: "team-1", team_name: "Renamed", team_slug: "renamed" }],
    },
  }));

  const team = await repo.renameTeam("team-1", { name: "Renamed" });

  assert.deepEqual(rpcCalls, [{
    name: "rename_team",
    args: { p_team_id: "team-1", p_name: "Renamed" },
  }]);
  assert.deepEqual(team, {
    id: "team-1",
    name: "Renamed",
    slug: "renamed",
    createdAt: null,
    orgId: null,
    orgName: null,
    visibility: "private",
  });
});

function createRepo(
  supabase,
  extra: { createServiceRoleClient?: () => unknown } & Record<string, unknown> = {},
) {
  const admin = extra.createServiceRoleClient?.() ?? supabase;
  return createSupabaseBusinessRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "publishable-key",
    accessToken: "caller-token",
    createClient: () => supabase,
    createServiceRoleClient: () => admin,
    ...extra,
  });
}

const OWNER_AUTH = {
  auth: {
    async getUser() {
      return { data: { user: { id: "user-owner-1" } }, error: null };
    },
  },
};

function fakeSupabaseForOwnerRpc(rpcData, rpcCalls = []) {
  return fakeSupabase({
    rpcCalls,
    rpcData: {
      current_team_role: "owner",
      ...rpcData,
    },
    tableData: {
      actors: [{ id: "actor-owner-1" }],
    },
    auth: OWNER_AUTH.auth,
  });
}

// ── turn traces ──────────────────────────────────────────────────────────────

const TRACE_CLAIM = {
  teamId: "team-1",
  sessionId: "session-1",
  turnId: "turn-1",
  messageId: "message-1",
  size: 10,
  sha256: "a".repeat(64),
};

test("turn trace rpcs pass the claim's ids and return the stored pointer", async () => {
  const rpcCalls: any[] = [];
  const pointer = { key: "turns/k", size: 10, sha256: "a".repeat(64), status: "uploaded" };
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: { authorize_turn_trace_upload: null, record_turn_trace: pointer },
  }));

  assert.equal(await repo.authorizeTurnTraceUpload(TRACE_CLAIM), null);
  assert.deepEqual(await repo.recordTurnTrace(TRACE_CLAIM, pointer), pointer);
  const ids = { p_team_id: "team-1", p_session_id: "session-1", p_turn_id: "turn-1", p_message_id: "message-1" };
  assert.deepEqual(rpcCalls, [
    { name: "authorize_turn_trace_upload", args: ids },
    { name: "record_turn_trace", args: { ...ids, p_trace: pointer } },
  ]);
});

test("turn trace rpc errors map to HTTP statuses", async () => {
  for (const [code, status] of [["P0002", 404], ["42501", 403], ["22023", 400]] as const) {
    const repo = createRepo(fakeSupabase({
      rpcErrors: {
        authorize_turn_trace_upload: { code, message: "no" },
        record_turn_trace: { code, message: "no" },
      },
    }));
    await assert.rejects(() => repo.authorizeTurnTraceUpload(TRACE_CLAIM), (e: any) => e.statusCode === status);
    await assert.rejects(() => repo.recordTurnTrace(TRACE_CLAIM, {}), (e: any) => e.statusCode === status);
  }
});

test("getTurnTrace reads the pointer off the turn's reply", async () => {
  const tableCalls: any[] = [];
  const pointer = { key: "turns/k", size: 10, sha256: "a".repeat(64), status: "uploaded" };
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: { messages: [{ trace: null }, { trace: pointer }] },
  }));

  assert.deepEqual(await repo.getTurnTrace({ teamId: "team-1", sessionId: "session-1", turnId: "turn-1" }), pointer);
  const filters = tableCalls.filter((c) => c.op === "eq").map((c) => [c.column, c.value]);
  assert.deepEqual(filters, [["team_id", "team-1"], ["session_id", "session-1"], ["turn_id", "turn-1"]]);

  const empty = createRepo(fakeSupabase({ tableData: { messages: [] } }));
  assert.equal(await empty.getTurnTrace({ teamId: "team-1", sessionId: "session-1", turnId: "turn-1" }), null);
});

// ── listMessages pagination ──────────────────────────────────────────────────
// The query fetches NEWEST-first so `limit` truncates the old end of a long
// history, then reverses so the page reads oldest-first. Fetching ascending and
// slicing would keep the wrong end of a 6k-message session.

function msgRow(id: string, createdAt: string) {
  return {
    id,
    team_id: "team-1",
    session_id: "session-1",
    kind: "text",
    content: id,
    created_at: createdAt,
  };
}

test("listMessages fetches the newest page descending and returns it oldest-first", async () => {
  const tableCalls: any[] = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    // What Postgres would hand back for ORDER BY created_at DESC.
    tableData: {
      messages: [
        msgRow("m3", "2026-05-27T00:00:03Z"),
        msgRow("m2", "2026-05-27T00:00:02Z"),
        msgRow("m1", "2026-05-27T00:00:01Z"),
      ],
    },
  }));

  const rows = await repo.listMessages("session-1", { limit: 3 });

  assert.deepEqual(rows.map((r: any) => r.id), ["m1", "m2", "m3"], "page reads oldest-first");
  const orders = tableCalls.filter((c) => c.op === "order");
  assert.deepEqual(
    orders.map((o) => [o.column, o.options.ascending]),
    [["created_at", false], ["id", false]],
    "must sort descending so the limit cuts the OLD end",
  );
  assert.ok(tableCalls.some((c) => c.op === "limit" && c.count === 3), "limit must reach the query");
});

test("listMessages applies a default limit when the caller gives none", async () => {
  const tableCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ tableCalls, tableData: { messages: [] } }));

  await repo.listMessages("session-1");

  assert.ok(
    tableCalls.some((c) => c.op === "limit" && c.count === DEFAULT_MESSAGE_LIST_LIMIT),
    "an omitted limit must not mean 'the entire history'",
  );
});

test("listMessages cursor asks for strictly older rows, tiebroken on id", async () => {
  const tableCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ tableCalls, tableData: { messages: [] } }));

  await repo.listMessages("session-1", {
    limit: 2,
    cursor: { createdAt: "2026-05-27T00:00:02Z", id: "m-9" },
  });

  const or = tableCalls.find((c) => c.op === "or");
  assert.equal(
    or?.expr,
    "created_at.lt.2026-05-27T00:00:02Z,and(created_at.eq.2026-05-27T00:00:02Z,id.lt.m-9)",
    "PostgREST has no row-value comparison, so the keyset is an explicit OR",
  );
});

// ── *ForSync keyset ──────────────────────────────────────────────────────────
// All the sync readers share applySyncKeyset: forward through (updated_at, id),
// ascending, bounded. They were unbounded before.

test("sync readers order ascending on (updated_at, id) and bound the page", async () => {
  const readers: Array<[string, (repo: any) => Promise<unknown>]> = [
    ["actor_directory", (r) => r.listActorDirectoryForSync("team-1", null, { limit: 7 })],
    ["ideas", (r) => r.listIdeasForSync("team-1", null, { limit: 7 })],
    ["session_participants", (r) => r.listSessionParticipantsForSync("session-1", null, { limit: 7 })],
    ["sessions", (r) => r.listSessionsForTeamSince("team-1", null, { limit: 7 })],
    ["messages", (r) => r.listMessagesForSessionSince("session-1", null, { limit: 7 })],
  ];

  for (const [table, run] of readers) {
    const tableCalls: any[] = [];
    await run(createRepo(fakeSupabase({ tableCalls, tableData: { [table]: [] } })));

    const orders = tableCalls.filter((c) => c.op === "order");
    assert.deepEqual(
      orders.map((o) => [o.column, o.options.ascending]),
      [["updated_at", true], ["id", true]],
      `${table}: sync must walk forward, id-tiebroken`,
    );
    assert.ok(
      tableCalls.some((c) => c.op === "limit" && c.count === 7),
      `${table}: limit must reach the query`,
    );
  }
});

test("sync readers express the keyset as a PostgREST OR", async () => {
  const tableCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ tableCalls, tableData: { ideas: [] } }));

  await repo.listIdeasForSync("team-1", "2026-05-01T00:00:00Z", {
    limit: 50,
    cursor: { updatedAt: "2026-05-27T00:00:02Z", id: "row-7" },
  });

  const or = tableCalls.find((c) => c.op === "or");
  assert.equal(
    or?.expr,
    "updated_at.gt.2026-05-27T00:00:02Z,and(updated_at.eq.2026-05-27T00:00:02Z,id.gt.row-7)",
  );
  // `since` and the cursor are independent filters and must both survive.
  assert.ok(
    tableCalls.some((c) => c.op === "gt" && c.column === "updated_at"),
    "the `since` watermark must not be dropped when a cursor is present",
  );
});

test("createTeam routes to create_team with the caller's JWT org as fallback", async () => {
  const rpcCalls = [];
  const prev = process.env.DEFAULT_ORG_ID;
  process.env.DEFAULT_ORG_ID = "org-default";
  try {
    const ownerRoleId = "role-owner-1";
    const caller = fakeSupabase({
      rpcCalls,
      auth: {
        async getUser() {
          return { data: { user: { id: "u1", app_metadata: { org_id: "org-real" } } }, error: null };
        },
      },
      rpcData: {
        create_team: [{
          team_id: "team-9",
          team_name: "香蕉攀岩",
          team_slug: "banana",
          member_id: "actor-9",
          role: "member",
        }],
      },
    });
    const adminCalls: any[] = [];
    const admin = fakeSupabase({
      tableCalls: adminCalls,
      tableData: {
        teams: [{ id: "team-9", oid: "org-real" }],
        roles: [{ id: ownerRoleId, org_id: "org-real", code: "owner", is_system: true }],
        org_roles_users: [],
      },
    });
    const repo = createRepo(caller, { createServiceRoleClient: () => admin });

    const team = await repo.createTeam({ displayName: "梁江" });

    // Caller's real org wins as the fallback stamp; explicit creation never
    // silently joins an existing organization team.
    assert.deepEqual(rpcCalls, [{
      name: "create_team",
      args: {
        p_name: null,
        p_slug: null,
        p_display_name: "梁江",
        p_litellm_team_id: null,
        p_ai_gateway_endpoint: null,
        p_oid: "org-real",
      },
    }]);
    assert.equal(team.id, "team-9");
    assert.equal(team.name, "香蕉攀岩");
    assert.equal(team.slug, "banana");
    // Owner binding must go through service-role (not caller JWT / RLS).
    const insert = adminCalls.find((c) => c.table === "org_roles_users" && c.op === "insert");
    assert.ok(insert, "roles_users owner insert must use service-role client");
    assert.equal(insert.row.user_id, "u1");
    assert.equal(insert.row.role_id, ownerRoleId);
    assert.equal(insert.row.org_id, "org-real");
  } finally {
    if (prev === undefined) delete process.env.DEFAULT_ORG_ID;
    else process.env.DEFAULT_ORG_ID = prev;
  }
});

test("createTeam mints a personal org when the caller carries none — never DEFAULT_ORG_ID", async () => {
  const rpcCalls = [];
  const prev = process.env.DEFAULT_ORG_ID;
  // Set deliberately: the shared tenant must NOT be picked up here any more.
  // It serves phone-auth only.
  process.env.DEFAULT_ORG_ID = "org-default";
  try {
    const caller = fakeSupabase({
      rpcCalls,
      auth: {
        async getUser() {
          return { data: { user: { id: "u2", app_metadata: {} } }, error: null };
        },
      },
      rpcData: {
        ensure_personal_org: "org-mine",
        create_team: [{
          team_id: "team-solo",
          team_name: "Zesty Falcon",
          team_slug: "zesty-falcon",
          member_id: "actor-solo",
          role: "owner",
        }],
      },
    });
    const admin = fakeSupabase({
      tableData: {
        teams: [{ id: "team-solo", oid: "org-mine" }],
        roles: [{ id: "role-owner", org_id: "org-mine", code: "owner", is_system: true }],
        org_roles_users: [],
      },
    });
    const repo = createRepo(caller, { createServiceRoleClient: () => admin });

    await repo.createTeam({ name: "My Team", slug: "my-team" });

    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[0].name, "ensure_personal_org");
    assert.equal(rpcCalls[0].args.p_name, "My Team", "the team name names the new org too");
    assert.equal(rpcCalls[1].name, "create_team");
    assert.equal(rpcCalls[1].args.p_oid, "org-mine");
    assert.equal(rpcCalls[1].args.p_name, "My Team");
    assert.equal(rpcCalls[1].args.p_slug, "my-team");
  } finally {
    if (prev === undefined) delete process.env.DEFAULT_ORG_ID;
    else process.env.DEFAULT_ORG_ID = prev;
  }
});

test("joinPublicTeam assigns member roles_users via service-role", async () => {
  const rpcCalls = [];
  const prev = process.env.DEFAULT_ORG_ID;
  process.env.DEFAULT_ORG_ID = "org-default";
  try {
    const memberRoleId = "role-member-1";
    const caller = fakeSupabase({
      rpcCalls,
      auth: {
        async getUser() {
          return { data: { user: { id: "u-join" } }, error: null };
        },
      },
      rpcData: {
        join_public_team: [{
          team_id: "team-public",
          team_name: "Public",
          team_slug: "public",
        }],
      },
    });
    const adminCalls: any[] = [];
    const admin = fakeSupabase({
      tableCalls: adminCalls,
      tableData: {
        teams: [{ id: "team-public", oid: "org-real" }],
        roles: [{ id: memberRoleId, org_id: "org-real", code: "member", is_system: true }],
        org_roles_users: [],
      },
    });
    const repo = createRepo(caller, { createServiceRoleClient: () => admin });

    const team = await repo.joinPublicTeam("team-public");

    assert.equal(rpcCalls[0]?.name, "join_public_team");
    assert.equal(team.id, "team-public");
    const insert = adminCalls.find((c) => c.table === "org_roles_users" && c.op === "insert");
    assert.ok(insert, "roles_users member insert must use service-role client");
    assert.equal(insert.row.user_id, "u-join");
    assert.equal(insert.row.role_id, memberRoleId);
    assert.equal(insert.row.org_id, "org-real");
  } finally {
    if (prev === undefined) delete process.env.DEFAULT_ORG_ID;
    else process.env.DEFAULT_ORG_ID = prev;
  }
});

// A partner (Betly) session is issued by a separately hosted Supabase Auth, so
// it has no auth.sessions row here and local GoTrue would reject it. 9cf5db90
// replaced the `caller` injection these tests used to pass with in-repo
// verification gated on TRUSTED_EXTERNAL_JWT_SECRET — the tests kept injecting
// `caller`, which the repo no longer reads, so they fell through to GoTrue and
// have been failing since 2026-08-01. Same contract, current mechanism.
const TRUSTED_SECRET = "trusted-external-secret";

async function trustedExternalToken(claims: Record<string, unknown> = {}) {
  return new SignJWT({ app_metadata: { org_id: "betly-org-1" }, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject("betly-user-1")
    .setAudience("authenticated")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(TRUSTED_SECRET));
}

test("bootstrapTeam verifies a trusted external JWT without a local GoTrue lookup", async () => {
  const rpcCalls: any[] = [];
  const adminCalls: any[] = [];
  const caller = fakeSupabase({
    rpcCalls,
    auth: {
      async getUser() {
        throw new Error("TeamClu GoTrue must not be called for a trusted external JWT");
      },
    },
    rpcData: {
      bootstrap_login_team: [{ team_id: "team-bootstrap", team_name: "Betly", team_slug: "betly" }],
    },
  });
  const admin = fakeSupabase({
    tableCalls: adminCalls,
    tableData: {
      teams: [{ id: "team-bootstrap", oid: "betly-org-1" }],
      roles: [{ id: "role-owner", org_id: "betly-org-1", code: "owner", is_system: true }],
      org_roles_users: [],
    },
  });
  const repo = createRepo(caller, {
    accessToken: await trustedExternalToken(),
    trustedExternalJwtSecret: TRUSTED_SECRET,
    createServiceRoleClient: () => admin,
  });

  const team = await repo.bootstrapTeam({ displayName: "Betly User" });

  assert.deepEqual(rpcCalls, [{
    name: "bootstrap_login_team",
    args: {
      p_allow_new_org: true,
      p_shared_org: process.env.DEFAULT_ORG_ID || null,
      p_display_name: "Betly User",
      // No first-run name in this call — the server keeps its own derivation.
      p_team_name: null,
    },
  }]);
  assert.equal(team.id, "team-bootstrap");
  const insert = adminCalls.find((c) => c.table === "org_roles_users" && c.op === "insert");
  assert.ok(insert, "bootstrap must assign owner via service-role");
  assert.equal(insert.row.user_id, "betly-user-1");
});

test("bootstrapTeam passes the shared tenant so the partner org stays on the old path", async () => {
  const rpcCalls: any[] = [];
  const prev = process.env.DEFAULT_ORG_ID;
  process.env.DEFAULT_ORG_ID = "betly-org-1";
  try {
    const caller = fakeSupabase({
      rpcCalls,
      rpcData: {
        bootstrap_login_team: [{ team_id: "t", team_name: "Betly", team_slug: "betly" }],
      },
    });
    const admin = fakeSupabase({
      tableData: {
        teams: [{ id: "t", oid: "betly-org-1" }],
        roles: [{ id: "role-owner", org_id: "betly-org-1", code: "owner", is_system: true }],
        org_roles_users: [],
      },
    });
    const repo = createRepo(caller, {
      accessToken: await trustedExternalToken(),
      trustedExternalJwtSecret: TRUSTED_SECRET,
      createServiceRoleClient: () => admin,
    });

    await repo.bootstrapTeam({ displayName: "Betly User" });

    assert.equal(rpcCalls[0].args.p_shared_org, "betly-org-1");
  } finally {
    if (prev === undefined) delete process.env.DEFAULT_ORG_ID;
    else process.env.DEFAULT_ORG_ID = prev;
  }
});

test("bootstrapTeam turns the SQL registration refusal into a 403", async () => {
  const repo = createRepo(fakeSupabase({
    rpcErrors: {
      bootstrap_login_team: {
        code: "42501",
        message: "self-registration is disabled on this deployment",
      },
    },
  }), {
    accessToken: await trustedExternalToken(),
    trustedExternalJwtSecret: TRUSTED_SECRET,
  });

  await assert.rejects(
    () => repo.bootstrapTeam({ displayName: "Betly User" }),
    (err: any) => err?.statusCode === 403 && err?.code === "registration_disabled",
  );
});

test("bootstrapTeam rejects a token the trust secret does not verify", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    auth: {
      async getUser() {
        throw new Error("a forged external JWT must never fall back to local GoTrue");
      },
    },
  }), {
    accessToken: await new SignJWT({ app_metadata: { org_id: "attacker-org" } })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("attacker")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("wrong-secret")),
    trustedExternalJwtSecret: TRUSTED_SECRET,
  });

  await assert.rejects(
    () => repo.bootstrapTeam({ displayName: "Betly User" }),
    (err: any) => err?.statusCode === 401,
    "a signature the trust secret rejects must not bootstrap a team",
  );
  assert.deepEqual(rpcCalls, [], "no RPC may run for an unverified caller");
});

test("removeTeamActor calls amux.remove_team_actor explicitly", async () => {
  // Schema-qualified on purpose: an unqualified call could resolve a stale
  // public.remove_team_actor left behind by an older migration.
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: { remove_team_actor: null } }));

  await repo.removeTeamActor("team-12", "actor-12");

  const rpc = rpcCalls.find((c) => c.name === "remove_team_actor");
  assert.ok(rpc, "expected remove_team_actor RPC call");
  assert.equal(rpc.schema, "amux", "must call amux.remove_team_actor explicitly");
});

test("getWorkspaceConfig merges teams + team_workspace_config rows", async () => {
  const repo = createRepo(fakeSupabase({
    tableData: {
      teams: [{
        share_mode: "oss",
        git_remote_url: "https://example.com/repo.git",
        git_auth_kind: "https_token",
      }],
      team_workspace_config: [{
        sync_mode: "git",
        llm_enabled: true,
        llm_base_url: "https://gateway.example/v1",
        llm_models: [{ id: "pro", name: "Pro" }],
      }],
    },
  }));

  const result = await repo.getWorkspaceConfig("team-6");

  // `models` is the stored, authoritative per-team list.
  assert.deepEqual(result, {
    syncMode: "git",
    litellmTeamId: null,
    llm: {
      enabled: true,
      baseUrl: "https://gateway.example/v1",
      models: [{ id: "pro", name: "Pro" }],
    },
  });
});

test("getWorkspaceConfig returns nulls when both rows absent", async () => {
  const repo = createRepo(fakeSupabase({
    tableData: { teams: [], team_workspace_config: [] },
  }));
  const result = await repo.getWorkspaceConfig("team-7");
  assert.deepEqual(result, {
    syncMode: null,
    litellmTeamId: null,
    // Absent config means LLM disabled, not "unknown": the client renders the
    // off state from these defaults rather than special-casing a missing block.
    llm: {
      enabled: false,
      baseUrl: null,
      models: [],
    },
  });
});




// amuxc_blobs is the OSS-sync blob ledger, not a skills table: `authenticated`
// holds SELECT and nothing else, and every write belongs to service_role
// (20260527000002_oss_sync_schema.sql). The skills registry reuses it for
// package bookkeeping, so publishing through the caller's own token died with
// `403 permission denied for table amuxc_blobs` on self-host. Escalating beats
// granting the client INSERT/UPDATE — `verified` is the flag OSS sync trusts.
const BLOB_CALLER_AUTH = {
  auth: {
    async getUser() {
      return { data: { user: { id: "user-1" } }, error: null };
    },
  },
};

test("prepareTeamSkillBlob writes amuxc_blobs with the service-role client", async () => {
  const callerCalls: any[] = [];
  const adminCalls: any[] = [];
  const caller = fakeSupabase({
    ...BLOB_CALLER_AUTH,
    tableCalls: callerCalls,
    tableData: { actors: [{ id: "actor-1" }] },
  });
  const admin = fakeSupabase({ tableCalls: adminCalls });
  const repo = createRepo(caller, { createServiceRoleClient: () => admin });

  const hash = "a".repeat(64);
  const out = await repo.prepareTeamSkillBlob("team-1", { contentHash: hash, size: 42 });

  assert.equal(out.ossKey, `teams/team-1/blobs/sha256/aa/aa/${hash}`);
  assert.equal(out.verified, false);
  const write = adminCalls.find((c) => c.table === "amuxc_blobs" && c.op === "upsert");
  assert.ok(write, "the placeholder row must be upserted with the service-role client");
  assert.equal(write.row.verified, false);
  assert.equal(
    callerCalls.some((c) => c.table === "amuxc_blobs"),
    false,
    "a caller-token write to amuxc_blobs is 42501 permission denied",
  );
});

test("completeTeamSkillBlob checks as the caller and flips verified as service_role", async () => {
  const callerCalls: any[] = [];
  const adminCalls: any[] = [];
  const hash = "b".repeat(64);
  const caller = fakeSupabase({
    ...BLOB_CALLER_AUTH,
    tableCalls: callerCalls,
    tableData: {
      actors: [{ id: "actor-1" }],
      amuxc_blobs: [{ oss_key: `teams/team-1/blobs/sha256/bb/bb/${hash}`, size: 42 }],
    },
  });
  const admin = fakeSupabase({ tableCalls: adminCalls });
  const repo = createRepo(caller, { createServiceRoleClient: () => admin });

  const out = await repo.completeTeamSkillBlob("team-1", { contentHash: hash });

  assert.equal(out.size, 42);
  // The existence check stays on the caller's token so RLS keeps proving the
  // blob belongs to a team they are actually in.
  assert.ok(callerCalls.some((c) => c.table === "amuxc_blobs" && c.op === "select"));
  const update = adminCalls.find((c) => c.table === "amuxc_blobs" && c.op === "update");
  assert.ok(update, "verified must be flipped with the service-role client");
  assert.equal(update.row.verified, true);
  assert.equal(
    callerCalls.some((c) => c.table === "amuxc_blobs" && c.op === "update"),
    false,
  );
});

test("prepareTeamSkillBlob returns verified from the existing amuxc_blobs row", async () => {
  const hash = "c".repeat(64);
  const adminCalls = [];
  const caller = fakeSupabase({
    ...BLOB_CALLER_AUTH,
    tableData: { actors: [{ id: "actor-1" }] },
  });
  const admin = fakeSupabase({
    tableCalls: adminCalls,
    tableData: {
      amuxc_blobs: [{ oss_key: `teams/team-1/blobs/sha256/cc/cc/${hash}`, size: 42, verified: true }],
    },
  });
  const repo = createRepo(caller, { createServiceRoleClient: () => admin });
  const out = await repo.prepareTeamSkillBlob("team-1", { contentHash: hash, size: 42 });
  assert.equal(out.verified, true);
  assert.equal(out.ossKey, `teams/team-1/blobs/sha256/cc/cc/${hash}`);
  assert.ok(adminCalls.some((c) => c.table === "amuxc_blobs" && c.op === "select"));
});

function fakeSupabase({
  rpcCalls = [],
  tableCalls = [],
  rpcData = {},
  rpcErrors = {},
  tableData = {},
  tableErrors = {},
  auth = null,
  // Extended hooks for telemetry tests
  onRpc = null,
  onInsert = null,
  onUpsert = null,
  upsertData = null,
  upsertSelectData = undefined,
} = {}) {
  const client: any = {
    auth: auth ?? {
      async getUser() {
        return { data: { user: null }, error: null };
      },
    },
    async rpc(name, args, schema = null) {
      rpcCalls.push(schema ? { name, args, schema } : { name, args });
      if (onRpc) onRpc(name, args);
      return { data: rpcData[name] ?? [], error: rpcErrors[name] ?? null };
    },
    from(table) {
      return createTableQuery(table, tableCalls, tableData[table] ?? [], tableErrors[table] ?? null, {
        onInsert,
        onUpsert,
        upsertData,
        upsertSelectData,
      });
    },
    schema(name) {
      return {
        rpc(rpcName, args) {
          return client.rpc(rpcName, args, name);
        },
        from(table) {
          return client.from(table);
        },
      };
    },
  };
  return client;
}

function createTableQuery(table: any, calls: any, data: any, error: any, hooks: any = {}) {
  const { onInsert, onUpsert, upsertData, upsertSelectData } = hooks;
  return {
    select(columns) {
      calls.push({ table, op: "select", columns });
      if (table === "apps" && columns === APP_ENVIRONMENT_COLUMNS && !error) {
        return createSelectableQuery(table, calls, [], {
          code: "42703", message: "column apps.default_environment_id does not exist",
        });
      }
      return createSelectableQuery(table, calls, data, error);
    },
    insert(row) {
      calls.push({ table, op: "insert", row });
      if (onInsert) onInsert(table, row);
      return {
        select(columns) {
          calls.push({ table, op: "insert.select", columns });
          return {
            async single() {
              calls.push({ table, op: "insert.single" });
              return { data: data[0] ?? null, error };
            },
          };
        },
        // Allow bare insert() to resolve immediately
        then(resolve, reject) {
          return Promise.resolve({ data: null, error }).then(resolve, reject);
        },
      };
    },
    // Single upsert: captures options + call records (agent_runtimes tests) and
    // honors the onUpsert/upsertData hooks (telemetry tests). A prior auto-merge
    // left two same-named upsert methods; the later silently shadowed the former.
    upsert(row, options) {
      calls.push({ table, op: "upsert", row, options });
      if (onUpsert) onUpsert(table, row);
      const resolvedData = upsertData ?? data[0] ?? null;
      const selectData = upsertSelectData !== undefined
        ? upsertSelectData
        : (resolvedData == null ? [] : [resolvedData]);
      return {
        select(columns) {
          calls.push({ table, op: "upsert.select", columns });
          return {
            async single() {
              calls.push({ table, op: "upsert.single" });
              return { data: resolvedData, error };
            },
            then(resolve, reject) {
              return Promise.resolve({ data: selectData, error }).then(resolve, reject);
            },
          };
        },
        // A bare `await client.from(t).upsert(...)` has to surface the error the
        // same way insert() does. Without this the builder resolves to itself,
        // the destructured `error` is undefined, and a failing upsert reads as
        // a success in tests.
        then(resolve, reject) {
          return Promise.resolve({ data: resolvedData, error }).then(resolve, reject);
        },
      };
    },
    update(row) {
      calls.push({ table, op: "update", row });
      return createUpdatableQuery(table, calls, data, error);
    },
  };
}

function createUpdatableQuery(table, calls, data, error) {
  let eqValue = null;
  const query = {
    eq(column, value) {
      calls.push({ table, op: "update.eq", column, value });
      eqValue = value;
      return query;
    },
    // `in` / `is` / awaiting the builder are what a filtered bulk UPDATE needs
    // (archiveSessionsForWorkspace does `.in("id", chunk).is("archived_at", null)`
    // with no `.select()`). Without them that call resolved to undefined and the
    // path was untestable — which is how it kept reading a dropped table.
    in(column, values) {
      calls.push({ table, op: "update.in", column, values });
      return query;
    },
    is(column, value) {
      calls.push({ table, op: "update.is", column, value });
      return query;
    },
    select(columns) {
      calls.push({ table, op: "update.select", columns });
      return {
        async maybeSingle() {
          calls.push({ table, op: "update.maybeSingle" });
          return { data: eqValue ? { id: eqValue } : data[0] ?? null, error };
        },
        async single() {
          calls.push({ table, op: "update.single" });
          return { data: data[0] ?? (eqValue ? { id: eqValue } : null), error };
        },
      };
    },
    then(resolve, reject) {
      return Promise.resolve({ data: null, error }).then(resolve, reject);
    },
  };
  return query;
}

function createSelectableQuery(table, calls, data, error) {
  const query = {
    order(column, options) {
      calls.push({ table, op: "order", column, options });
      return query;
    },
    // Returns the builder, not a promise: `.limit(1).maybeSingle()` is how the
    // member-actor lookup reads, and a promise has no maybeSingle. Awaiting the
    // builder still resolves `{ data, error }` via then(), so direct-await
    // callers are unaffected.
    limit(count) {
      calls.push({ table, op: "limit", count });
      return query;
    },
    eq(column, value) {
      calls.push({ table, op: "eq", column, value });
      return query;
    },
    is(column, value) {
      calls.push({ table, op: "is", column, value });
      return query;
    },
    in(column, values) {
      calls.push({ table, op: "in", column, values });
      return query;
    },
    not(column, operator, value) {
      calls.push({ table, op: "not", column, operator, value });
      return query;
    },
    or(expr) {
      calls.push({ table, op: "or", expr });
      return query;
    },
    gt(column, value) {
      calls.push({ table, op: "gt", column, value });
      return query;
    },
    single() {
      calls.push({ table, op: "single" });
      return Promise.resolve({ data: data[0] ?? null, error });
    },
    maybeSingle() {
      calls.push({ table, op: "maybeSingle" });
      return Promise.resolve({ data: data[0] ?? null, error });
    },
    then(resolve, reject) {
      return Promise.resolve({ data, error }).then(resolve, reject);
    },
  };
  return query;
}

test("patchWorkspace archives linked sessions via session_participants, not the dropped agent_runtimes", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "Repo", path: "/repo", archived: true }],
      session_participants: [
        { session_id: "session-1" },
        { session_id: "session-2" },
        // Same agent re-attached: the id set must be deduped before the update.
        { session_id: "session-1" },
      ],
    },
  }));

  await repo.patchWorkspace("ws-1", { archived: true });

  const source = tableCalls.find((c) => c.op === "select" && c.table !== "workspaces");
  assert.equal(
    source?.table,
    "session_participants",
    "workspace_id moved to session_participants in 20260803000000; agent_runtimes was dropped by 20260803010000",
  );
  assert.ok(
    tableCalls.every((c) => c.table !== "agent_runtimes"),
    "must not touch the dropped agent_runtimes table",
  );
  assert.deepEqual(
    tableCalls.find((c) => c.table === "session_participants" && c.op === "eq"),
    { table: "session_participants", op: "eq", column: "workspace_id", value: "ws-1" },
  );

  const sessionUpdate = tableCalls.find((c) => c.table === "sessions" && c.op === "update.in");
  assert.deepEqual(sessionUpdate?.values, ["session-1", "session-2"], "deduped session ids");
  assert.ok(
    tableCalls.some((c) => c.table === "sessions" && c.op === "update.is" && c.column === "archived_at"),
    "archive must stay idempotent by skipping already-archived rows",
  );
});

test("patchWorkspace without archived:true never touches sessions", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: { workspaces: [{ id: "ws-1", team_id: "team-1", name: "Renamed", path: "/repo" }] },
  }));

  await repo.patchWorkspace("ws-1", { name: "Renamed" });

  assert.ok(
    tableCalls.every((c) => c.table !== "sessions" && c.table !== "session_participants"),
    "a rename must not cascade into session archival",
  );
});

test("patchWorkspace stamps archived sessions with the workspace row's own updated_at", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "Repo", path: "/repo", archived: true, updated_at: "2026-11-26T10:32:45.034123+00:00" }],
      session_participants: [{ session_id: "session-1" }],
    },
  }));

  await repo.patchWorkspace("ws-1", { archived: true });

  const update = tableCalls.find((c) => c.table === "sessions" && c.op === "update");
  assert.equal(update?.row.archived_at, "2026-11-26T10:32:45.034123+00:00");
});

test("patchWorkspace restoring a workspace brings back the sessions its archive took", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      // What the pre-UPDATE read sees: still archived, stamped at the archive.
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "Repo", path: "/repo", archived: true, updated_at: "2026-11-26T10:32:45.034123+00:00" }],
      session_participants: [{ session_id: "session-1" }, { session_id: "session-2" }],
    },
  }));

  await repo.patchWorkspace("ws-1", { archived: false });

  const update = tableCalls.find((c) => c.table === "sessions" && c.op === "update");
  assert.equal(update?.row.archived_at, null);
  assert.deepEqual(
    tableCalls.find((c) => c.table === "sessions" && c.op === "update.in")?.values,
    ["session-1", "session-2"],
  );
  assert.deepEqual(
    tableCalls.find((c) => c.table === "sessions" && c.op === "update.eq"),
    { table: "sessions", op: "update.eq", column: "archived_at", value: "2026-11-26T10:32:45.034123+00:00" },
    "only sessions archived at the workspace's archive instant come back",
  );
});

test("patchWorkspace archived:false on a live workspace never touches sessions", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "Repo", path: "/repo", archived: false, updated_at: "2026-11-26T10:00:00+00:00" }],
      session_participants: [{ session_id: "session-1" }],
    },
  }));

  await repo.patchWorkspace("ws-1", { archived: false });

  assert.ok(tableCalls.every((c) => c.table !== "sessions" && c.table !== "session_participants"));
});

test("patchWorkspace moves path_key with path so the unique index sees the new folder", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: { workspaces: [{ id: "ws-1", team_id: "team-1", name: "Repo", path: "C:/Users/a/TeamClu" }] },
  }));

  await repo.patchWorkspace("ws-1", { path: "C:\\Users\\a\\TeamClu\\" });

  const update = tableCalls.find((c) => c.table === "workspaces" && c.op === "update");
  assert.equal(update?.row.path, "C:/Users/a/TeamClu");
  assert.equal(update?.row.path_key, "C:/Users/a/TeamClu");
});

test("patchWorkspace without a path leaves path and path_key alone", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: { workspaces: [{ id: "ws-1", team_id: "team-1", name: "Renamed", path: "/repo" }] },
  }));

  await repo.patchWorkspace("ws-1", { name: "Renamed" });

  const update = tableCalls.find((c) => c.table === "workspaces" && c.op === "update");
  assert.ok(!("path" in update.row) && !("path_key" in update.row));
});

// --- Actor directory ---

test("listTeamActors selects actor_directory columns without removed agent_kind", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      actor_directory: [{
        id: "actor-1",
        team_id: "team-1",
        actor_type: "agent",
        user_id: null,
        invited_by_actor_id: null,
        display_name: "Bot",
        avatar_url: null,
        team_role: null,
        member_status: null,
        agent_status: "idle",
        agent_types: ["claude"],
        default_agent_type: "claude",
        default_workspace_id: null,
        agent_visibility: "team",
        last_active_at: null,
        created_at: "2026-05-27T01:00:00Z",
        updated_at: "2026-05-27T01:00:00Z",
      }],
    },
  }));

  const page = await repo.listTeamActors("team-1", { limit: 10 });
  const selectCall = tableCalls.find((c) => c.table === "actor_directory" && c.op === "select");
  assert.ok(selectCall, "expected actor_directory select");
  assert.ok(!selectCall.columns.includes("agent_kind"), "must not select removed agent_kind column");
  assert.ok(selectCall.columns.includes("owner_member_id"), "must select owner_member_id for delete gating");
  assert.equal(page.items[0].defaultAgentType, "claude");
  assert.equal(page.items[0].agentKind, null);
});

// An org admin whose legacy team_members.role still reads "member".
const ORG_ADMIN_DIRECTORY_ROW = {
  id: "actor-admin",
  team_id: "team-1",
  actor_type: "member",
  user_id: "user-admin",
  display_name: "Admin",
  team_role: "member",
  member_status: "active",
};
const ORG_ROLE_TABLES = {
  teams: [{ oid: "org-1" }],
  org_roles_users: [{ user_id: "user-admin", role_id: "role-admin" }],
  roles: [{ id: "role-admin", code: "admin", name: "管理员", status: "active" }],
};

test("getActor carries org roles like listTeamActors, not the legacy team_role", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      actor_directory: [ORG_ADMIN_DIRECTORY_ROW],
      actor_client_versions: [],
      ...ORG_ROLE_TABLES,
    },
  }));

  const actor = await repo.getActor("actor-admin");
  assert.deepEqual(actor.roles, [{ id: "role-admin", code: "admin", name: "管理员" }]);
  assert.equal(actor.teamRole, "admin");
  assert.deepEqual(
    tableCalls.find((c) => c.table === "teams" && c.op === "eq"),
    { table: "teams", op: "eq", column: "id", value: "team-1" },
    "roles must resolve through the actor's own team",
  );
});

test("listActorDirectoryByIds carries org roles per team and keeps row order", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      actor_directory: [
        { id: "agent-1", team_id: "team-2", actor_type: "agent", user_id: null, display_name: "Bot" },
        ORG_ADMIN_DIRECTORY_ROW,
      ],
      ...ORG_ROLE_TABLES,
    },
  }));

  const items = await repo.listActorDirectoryByIds(["agent-1", "actor-admin"], null);
  assert.deepEqual(items.map((a) => a.id), ["agent-1", "actor-admin"]);
  assert.deepEqual(items[0].roles, []);
  assert.equal(items[0].teamRole, null);
  assert.deepEqual(items[1].roles, [{ id: "role-admin", code: "admin", name: "管理员" }]);
  assert.equal(items[1].teamRole, "admin");
  assert.deepEqual(
    tableCalls.filter((c) => c.table === "teams" && c.op === "eq").map((c) => c.value).sort(),
    ["team-1", "team-2"],
  );
});

test("listActorDirectoryForSync carries avatar_url so the desktop cache keeps profile photos", async () => {
  const tableCalls = [];
  const row = {
    id: "actor-1",
    team_id: "team-1",
    actor_type: "member",
    display_name: "Alice",
    avatar_url: "https://cdn.example.test/avatars/actor-1/avatar-1.jpg",
    member_status: "active",
    agent_status: null,
    last_active_at: null,
    created_at: "2026-05-27T01:00:00Z",
    updated_at: "2026-05-27T01:00:00Z",
  };
  const repo = createRepo(fakeSupabase({ tableCalls, tableData: { actor_directory: [row] } }));

  const items = await repo.listActorDirectoryForSync("team-1", null, { limit: 10 });
  const selectCall = tableCalls.find((c) => c.table === "actor_directory" && c.op === "select");
  assert.ok(selectCall, "expected actor_directory select");
  assert.ok(
    selectCall.columns.split(",").map((c) => c.trim()).includes("avatar_url"),
    "sync must select avatar_url; the desktop cache writes whatever it is given",
  );
  assert.equal(items[0].avatar_url, row.avatar_url);
});

test("listTeamActors maps owner_member_id to agentOwnerMemberId", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      actor_directory: [{
        id: "agent-1",
        team_id: "team-1",
        actor_type: "agent",
        user_id: null,
        invited_by_actor_id: null,
        display_name: "Bot",
        avatar_url: null,
        team_role: null,
        member_status: null,
        agent_status: "active",
        agent_types: ["claude"],
        default_agent_type: "claude",
        default_workspace_id: null,
        agent_visibility: "personal",
        owner_member_id: "member-1",
        last_active_at: null,
        created_at: "2026-05-27T01:00:00Z",
        updated_at: "2026-05-27T01:00:00Z",
      }],
    },
  }));

  const page = await repo.listTeamActors("team-1", { limit: 10 });
  assert.equal(page.items[0].agentOwnerMemberId, "member-1");
  assert.equal(page.items[0].visibility, "personal");
});

test("ensureAgentTypes updates the caller's own agent actor, not an arbitrary team agent", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      actors: [{ id: "agent-self", user_id: "daemon-user-1", actor_type: "agent" }],
    },
    auth: {
      async getUser() {
        return { data: { user: { id: "daemon-user-1" } }, error: null };
      },
    },
  }));

  await repo.ensureAgentTypes({
    supportedTypes: ["claude", "opencode"],
    defaultAgentType: "opencode",
  });

  const actorUserEq = tableCalls.find(
    (c) => c.table === "actors" && c.op === "eq" && c.column === "user_id",
  );
  assert.equal(actorUserEq?.value, "daemon-user-1");
  assert.ok(
    !tableCalls.some((c) => c.table === "actors" && c.op === "limit"),
    "must not pick an arbitrary agent via limit(1)",
  );
  const updateEq = tableCalls.find((c) => c.table === "agents" && c.op === "update.eq");
  assert.equal(updateEq?.column, "id");
  assert.equal(updateEq?.value, "agent-self");
  const updateRow = tableCalls.find((c) => c.table === "agents" && c.op === "update");
  assert.deepEqual(updateRow?.row, {
    agent_types: ["claude", "opencode"],
    default_agent_type: "opencode",
  });
});

// --- Telemetry TDD tests ---

test("submitFeedback writes team_id, session_id, skill and no note column", async () => {
  let upsertRow = null;
  const repo = createRepo(fakeSupabase({
    onUpsert: (table, row) => { if (table === "actor_message_feedback") upsertRow = row; },
    upsertData: {
      message_id: "m1", actor_id: "a1", team_id: "t1", session_id: "s1",
      kind: "positive", star_rating: null, skill: null, created_at: "2026-05-29T00:00:00Z",
    },
  }));
  const out = await repo.submitFeedback({
    messageId: "m1", actorId: "a1", teamId: "t1", sessionId: "s1", kind: "positive", starRating: null, skill: null,
  });
  assert.equal(upsertRow.team_id, "t1");
  assert.equal(upsertRow.session_id, "s1");
  assert.equal(upsertRow.skill, null);
  assert.ok(!("note" in upsertRow), "must not write a non-existent note column");
  assert.equal(out.kind, "positive");
});

test("getTeamLeaderboard calls the team_leaderboard rpc with period and maps enriched rows", async () => {
  let rpcArgs = null;
  const repo = createRepo(fakeSupabase({
    // The contributions rpc runs alongside; capture the leaderboard call itself.
    onRpc: (fn, args) => { if (fn === "team_leaderboard") rpcArgs = { fn, args }; },
    rpcData: {
      team_leaderboard: [{
        team_id: "t1", actor_id: "a1", display_name: "Alice", period: "week",
        tokens_used: 1000, cost_usd: 0.25, positive_feedback: 3, negative_feedback: 1,
        session_count: 5, skill_usage: { "sentry-fix": 2 }, score: 1000,
      }],
    },
  }));
  const out = await repo.getTeamLeaderboard("t1", { period: "week" });
  assert.equal(rpcArgs.fn, "team_leaderboard");
  assert.deepEqual(rpcArgs.args, { p_team_id: "t1", p_period: "week" });
  assert.equal(out.items[0].tokensUsed, 1000);
  assert.equal(out.items[0].displayName, "Alice");
  assert.deepEqual(out.items[0].skillUsage, { "sentry-fix": 2 });
});

const LEADERBOARD_ROW = {
  team_id: "t1", period: "week", tokens_used: 0, cost_usd: 0, positive_feedback: 0,
  negative_feedback: 0, session_count: 0, skill_usage: {}, score: 0,
};

test("getTeamLeaderboard merges published skills and created apps per actor", async () => {
  const rpcCalls = [];
  const repo = createRepo(fakeSupabase({
    rpcCalls,
    rpcData: {
      team_leaderboard: [
        { ...LEADERBOARD_ROW, actor_id: "a1", display_name: "Alice" },
        { ...LEADERBOARD_ROW, actor_id: "a2", display_name: "Bob" },
      ],
      team_leaderboard_contributions: [{ actor_id: "a1", skills_published: 4, apps_created: 2 }],
    },
  }));

  const out = await repo.getTeamLeaderboard("t1", { period: "week" });

  assert.deepEqual(
    rpcCalls.find((c) => c.name === "team_leaderboard_contributions")?.args,
    { p_team_id: "t1" },
  );
  const byActor = Object.fromEntries(out.items.map((i) => [i.actorId, [i.skillsPublished, i.appsCreated]]));
  assert.deepEqual(byActor, { a1: [4, 2], a2: [0, 0] });
});

test("getTeamLeaderboard counts zero contributions when the database lacks the function", async () => {
  const repo = createRepo(fakeSupabase({
    rpcData: { team_leaderboard: [{ ...LEADERBOARD_ROW, actor_id: "a1", display_name: "Alice" }] },
    rpcErrors: {
      team_leaderboard_contributions: { code: "PGRST202", message: "Could not find the function" },
    },
  }));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const out = await repo.getTeamLeaderboard("t1", { period: "week" });
    assert.equal(out.items[0].skillsPublished, 0);
    assert.equal(out.items[0].appsCreated, 0);
  } finally {
    console.warn = warn;
  }
});

test("getTeamLeaderboard still fails on any other contributions error", async () => {
  const repo = createRepo(fakeSupabase({
    rpcData: { team_leaderboard: [{ ...LEADERBOARD_ROW, actor_id: "a1", display_name: "Alice" }] },
    rpcErrors: { team_leaderboard_contributions: { code: "42501", message: "permission denied" } },
  }));
  await assert.rejects(repo.getTeamLeaderboard("t1", { period: "week" }), { code: "42501" });
});

test("submitSessionReport inserts a report row and expands skillUsage into skill rows", async () => {
  const inserts = [];
  const repo = createRepo(fakeSupabase({
    onInsert: (table, rows) => inserts.push({ table, rows }),
  }));
  await repo.submitSessionReport({
    actorId: "a1", teamId: "t1", sessionId: "s1", tokensUsed: 10, costUsd: 0.1,
    model: "m", agentKind: "code", endedAt: "2026-05-29T00:00:00Z", skillUsage: { foo: 2, bar: 1 },
  });
  const report = inserts.find((i) => i.table === "actor_session_report");
  const skills = inserts.find((i) => i.table === "actor_skill_usage");
  assert.equal(report.rows.tokens_used, 10);
  assert.equal(report.rows.agent_kind, "code");
  assert.equal(skills.rows.length, 2);
  assert.deepEqual(skills.rows.map((r) => r.skill).sort(), ["bar", "foo"]);
});

// --- Gateway session contract (daemon round-trip) ---
//
// The amuxd daemon deserializes these two endpoints into structs with
// REQUIRED, camelCase fields:
//   POST /v1/sessions/gateway/ensure  → { sessionId, gatewaySessionId, created }
//       (apps/daemon/src/backend/cloud_api/mod.rs rpc_ensure_gateway_session,
//        gatewaySessionId is a required String)
//   GET  /v1/sessions/by-acp/:acpId   → { sessionId, gatewaySessionId? }
//       (get_gateway_session_by_acp_id; sessionId is a required String)
//
// The daemon uses ensure's `gatewaySessionId` as the logical ACP session id it
// later looks up via getSessionByAcp, which queries the `acp_session_id` column
// — so gatewaySessionId MUST equal the row's acp_session_id to round-trip. A
// WeCom inbound message hits ensure first; when this field was missing the
// daemon failed with "missing field gatewaySessionId" and dropped the message.

test("ensureGatewaySession returns gatewaySessionId (daemon-required field) = acp_session_id", async () => {
  const repo = createRepo(fakeSupabase({
    rpcData: {
      ensure_gateway_session: [{
        session_id: "sess-1",
        acp_session_id: "acp-hex-1",
        created: true,
      }],
    },
  }));

  const out = await repo.ensureGatewaySession({
    teamId: "team-1",
    binding: "wecom://bot/bot/single/u1",
    title: "WeCom chat",
    primaryAgentActorId: "actor-1",
    ownerMemberActorIds: [],
    participantActorIds: [],
  });

  assert.equal(out.sessionId, "sess-1");
  // The daemon deserializes this as a required String; it must round-trip to
  // acp_session_id so a later getSessionByAcp lookup finds the row.
  assert.equal(out.gatewaySessionId, "acp-hex-1");
  assert.equal(out.created, true);
  assert.equal("insertedActorIds" in out, false);
});

test("getSessionByAcp returns the {sessionId, gatewaySessionId} shape the daemon deserializes", async () => {
  const repo = createRepo(fakeSupabase({
    tableData: {
      sessions: [{
        id: "sess-1",
        team_id: "team-1",
        title: "WeCom chat",
        mode: "collab",
        idea_id: null,
        primary_agent_id: "actor-1",
        created_by_actor_id: "actor-1",
        summary: null,
        last_message_preview: null,
        last_message_at: null,
        acp_session_id: "acp-hex-1",
        binding: "wecom://bot/bot/single/u1",
        created_at: "2026-06-04T00:00:00Z",
        updated_at: "2026-06-04T00:00:00Z",
      }],
    },
  }));

  const out = await repo.getSessionByAcp("acp-hex-1");

  // Daemon requires sessionId (mapped from the row id).
  assert.equal(out.sessionId, "sess-1");
  // Daemon uses gatewaySessionId as the chat binding for the per-session MCP
  // config so `send` defaults to the originating chat.
  assert.equal(out.gatewaySessionId, "wecom://bot/bot/single/u1");
});

// --- Agent defaults (daemon reads these to route gateway sessions) ---

test("listAgentDefaults selects + maps default_workspace_id alongside default_agent_type", async () => {
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      agents: [{
        id: "agent-1",
        agent_types: ["claude", "opencode"],
        default_agent_type: "opencode",
        default_workspace_id: "11111111-1111-1111-1111-111111111111",
      }],
    },
  }));

  const rows = await repo.listAgentDefaults(["agent-1"]);

  const selectCall = tableCalls.find((c) => c.table === "agents" && c.op === "select");
  assert.ok(selectCall, "expected an agents select");
  assert.ok(
    selectCall.columns.includes("default_workspace_id"),
    "must select default_workspace_id so the daemon can resolve the gateway cwd",
  );
  assert.equal(rows[0].id, "agent-1");
  assert.equal(rows[0].defaultAgentType, "opencode");
  assert.equal(rows[0].defaultWorkspaceId, "11111111-1111-1111-1111-111111111111");
});

// --- Apps domain (production passthrough) -----------------------------------
//
// The shared fakeSupabase mock cannot exercise multi-insert + update-returning
// chains used by createApp, so these tests use a small purpose-built stateful
// supabase double. It records calls and serves per-table rows for select /
// insert.select.single / update.select.single|maybeSingle.

const APP_ROW = {
  app_code: "a-k7m2q9vx4n8p",
  id: "app-1",
  team_id: "team-1",
  created_by_actor_id: "actor-app-1",
  name: "My App",
  slug: "my-app",
  type: "fullstack_tanstack_postgres",
  visibility: "team",
  workspace_id: "ws-1",
  git_remote_url: null,
  git_commit_sha: null,
  runtime: "node",
  start_spec: { command: ["node"], args: ["server.js"], port: 3000 },
  auth_mode: "none",
  oauth_client_id: null,
  provision_status: "pending",
  fc_status: null,
  created_at: "2026-06-13T00:00:00Z",
  updated_at: "2026-06-13T00:00:00Z",
};

const GITEA_MANAGED_APP = {
  ...APP_ROW,
  created_by_actor_id: "actor-app-1",
  provision_status: "ready",
  git_remote_url: "git@gitea.example:teamclaw-apps/tc-app-app-1.git",
  git_auth_kind: "gitea_deploy_key",
};

test("session roster gives a seated agent a secret-free app workspace snapshot", async () => {
  const callerActor = {
    id: "agent-1",
    actor_type: "agent",
    display_name: "Builder",
  };
  const caller = appsSupabase({
    actorRow: callerActor,
    seed: {
      sessions: [{ id: "session-1", team_id: "team-1", title: "Build it", app_id: "app-1" }],
      session_participants: [{ session_id: "session-1", actor_id: "agent-1" }],
      actors: [callerActor],
      agents: [{ id: "agent-1", visibility: "team", owner_member_id: null }],
    },
  });
  const admin = appsSupabase({
    seed: {
      apps: [{
        ...APP_ROW,
        type: "data_app",
        fc_status: "live",
        deployed_type: "data_app",
        git_commit_sha: "abc1234",
        custom_domain: "app.example.test",
        custom_domain_verified_at: "2026-09-11T08:00:00.000Z",
        storage_bytes: 50,
        storage_quota_bytes: 100,
      }],
      app_env_vars: [
        { app_id: "app-1", key: "PUBLIC_FLAG", is_secret: false, value: "must-not-leak" },
        { app_id: "app-1", key: "STRIPE_KEY", is_secret: true, ciphertext: "must-not-leak" },
      ],
      app_cron_jobs: [{
        app_id: "app-1",
        name: "nightly",
        enabled: true,
        schedule_expr: "0 2 * * *",
        timezone: "Asia/Shanghai",
        method: "POST",
        path: "/api/nightly",
        headers: { "X-Job-Secret": "must-not-leak" },
        body: "must-not-leak",
        created_at: "2026-09-11T08:00:00.000Z",
      }],
    },
  });
  const repo = createRepo(caller, { createServiceRoleClient: () => admin });

  const roster = await repo.listSessionRoster("session-1");

  assert.equal(roster.appContext.id, "app-1");
  assert.equal(roster.appContext.canonicalUrl, "https://app.example.test");
  assert.deepEqual(roster.appContext.environment.keys, [
    { key: "PUBLIC_FLAG", isSecret: false },
    { key: "STRIPE_KEY", isSecret: true },
  ]);
  assert.deepEqual(roster.appContext.cronJobs[0].headerNames, ["X-Job-Secret"]);
  const serialized = JSON.stringify(roster.appContext);
  assert.ok(!serialized.includes("must-not-leak"));
  assert.equal(roster.appContext.runtime, undefined, "detailed runtime facts belong behind runtime_info");
});

test("session roster does not expose app workspace context to a human participant", async () => {
  const humanActor = {
    id: "member-1",
    actor_type: "member",
    display_name: "Alice",
  };
  const caller = appsSupabase({
    actorRow: humanActor,
    seed: {
      sessions: [{ id: "session-1", team_id: "team-1", title: "Build it", app_id: "app-1" }],
      session_participants: [{ session_id: "session-1", actor_id: "member-1" }],
      actors: [humanActor],
    },
  });
  let serviceRoleCalls = 0;
  const repo = createRepo(caller, {
    createServiceRoleClient: () => {
      serviceRoleCalls += 1;
      return appsSupabase({ seed: { apps: [APP_ROW] } });
    },
  });

  const roster = await repo.listSessionRoster("session-1");

  assert.equal(roster.appContext, null);
  // createRepo resolves its test admin once during setup; the roster call must
  // not ask for it again for a human caller.
  assert.equal(serviceRoleCalls, 1);
});

// session_participants has no DELETE policy, so a delete on the caller's token
// matched nothing and still answered 204 — the swiped-away agent came straight
// back. These pin the delete to the service role, behind the checks.
function removeParticipantFixture({
  callerId = "member-1",
  createdBy = "member-creator",
  agentOwner = "member-owner",
  grants = [] as any[],
  seats = [
    { session_id: "session-1", actor_id: "agent-1" },
    { session_id: "session-1", actor_id: "member-2" },
  ],
  sessionVisible = true,
  actors = [] as any[],
  callerActors = [] as any[],
  publish = null as null | ((topic: string, body: string) => Promise<void>),
  judgedLevel = null as string | null,
} = {}) {
  const callerCalls: any[] = [];
  const adminCalls: any[] = [];
  const caller = appsSupabase({
    actorRow: { id: callerId, actor_type: "member" },
    calls: callerCalls,
    seed: {
      sessions: sessionVisible
        ? [{ id: "session-1", team_id: "team-1", created_by_actor_id: createdBy }]
        : [],
      session_participants: seats,
      actors: callerActors,
    },
  });
  const admin = appsSupabase({
    calls: adminCalls,
    seed: {
      agents: [{ id: "agent-1", owner_member_id: agentOwner }],
      agent_member_access: grants,
      session_participants: seats,
      actors,
    },
  });
  const rpc = admin.rpc.bind(admin);
  admin.rpc = async (name: string, args: any) =>
    name === "check_agent_permission" ? { data: judgedLevel, error: null } : rpc(name, args);
  const repo = createRepo(caller, {
    createServiceRoleClient: () => admin,
    ...(publish ? { publishSessionParticipantInbox: publish } : {}),
  });
  const deletes = (calls: any[]) =>
    calls.filter((c) => c.table === "session_participants" && c.op === "delete");
  return { repo, callerCalls, adminCalls, deletes };
}

test("removeSessionParticipant deletes through the service role when the session's creator removes an agent", async () => {
  const f = removeParticipantFixture({ callerId: "member-creator" });

  await f.repo.removeSessionParticipant("session-1", "agent-1");

  assert.equal(f.deletes(f.callerCalls).length, 0, "the caller's token cannot delete: no DELETE policy");
  assert.equal(f.deletes(f.adminCalls).length, 1);
  const filters = f.adminCalls
    .filter((c) => c.table === "session_participants" && c.op === "delete.eq")
    .map((c) => [c.column, c.value]);
  assert.deepEqual(filters, [["session_id", "session-1"], ["actor_id", "agent-1"]]);
});

test("removeSessionParticipant lets the agent's owner or an admin remove it", async () => {
  const owner = removeParticipantFixture({ callerId: "member-owner" });
  await owner.repo.removeSessionParticipant("session-1", "agent-1");
  assert.equal(owner.deletes(owner.adminCalls).length, 1);

  const admin = removeParticipantFixture({
    callerId: "member-9",
    grants: [{ agent_id: "agent-1", member_id: "member-9", permission_level: "admin" }],
  });
  await admin.repo.removeSessionParticipant("session-1", "agent-1");
  assert.equal(admin.deletes(admin.adminCalls).length, 1);
});

test("removeSessionParticipant lets a member holding admin through an org role remove the agent", async () => {
  const f = removeParticipantFixture({
    callerId: "member-9",
    actors: [{ id: "member-9", actor_type: "member" }],
    judgedLevel: "admin",
  });
  await f.repo.removeSessionParticipant("session-1", "agent-1");
  assert.equal(f.deletes(f.adminCalls).length, 1);
});

test("removeSessionParticipant does not let an agent act for another through its owner's level", async () => {
  // Under D7 the judgment rates an agent at its owner's level; that is for
  // using the other agent, not for speaking as it.
  const f = removeParticipantFixture({
    callerId: "agent-9",
    actors: [{ id: "agent-9", actor_type: "agent" }],
    judgedLevel: "admin",
  });
  await assert.rejects(
    () => f.repo.removeSessionParticipant("session-1", "agent-1"),
    (err: any) => err.statusCode === 403,
  );
  assert.equal(f.deletes(f.adminCalls).length, 0);
});

test("removeSessionParticipant refuses a member who neither created the session nor speaks for the agent", async () => {
  const f = removeParticipantFixture({
    callerId: "member-1",
    grants: [{ agent_id: "agent-1", member_id: "member-1", permission_level: "use" }],
  });

  await assert.rejects(
    () => f.repo.removeSessionParticipant("session-1", "agent-1"),
    (err: any) => err.statusCode === 403,
  );
  assert.equal(f.deletes(f.adminCalls).length, 0);
});

test("removeSessionParticipant lets any member who sees the session remove a human", async () => {
  const f = removeParticipantFixture({ callerId: "member-1" });

  await f.repo.removeSessionParticipant("session-1", "member-2");

  assert.equal(f.deletes(f.adminCalls).length, 1);
});

test("removeSessionParticipant answers 404 for a session the caller cannot see", async () => {
  const f = removeParticipantFixture({ callerId: "member-creator", sessionVisible: false });

  await assert.rejects(
    () => f.repo.removeSessionParticipant("session-1", "agent-1"),
    (err: any) => err.statusCode === 404,
  );
  assert.equal(f.deletes(f.adminCalls).length, 0);
});

test("removeSessionParticipant answers 404 when nothing was deleted", async () => {
  const f = removeParticipantFixture({ callerId: "member-creator", seats: [] });

  await assert.rejects(
    () => f.repo.removeSessionParticipant("session-1", "agent-1"),
    (err: any) => err.statusCode === 404,
  );
});

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("patchSession invalidates each member's list on archive and restore without exposing the session", async () => {
  const sent: { topic: string; body: string }[] = [];
  const tableCalls = [];
  const repo = createRepo(fakeSupabase({
    tableCalls,
    tableData: {
      sessions: [{ id: "session-1", team_id: "team-1" }],
      session_participants: [{ actor_id: "member-1" }, { actor_id: "member-2" }],
      actors: [{ user_id: "u1" }, { user_id: "u2" }, { user_id: "u1" }],
    },
    rpcData: { apply_generated_session_title: [{ title: "generated", applied: true }] },
  }), {
    publishSessionParticipantInbox: async (topic: string, body: string) => { sent.push({ topic, body }); },
  });
  await repo.patchSession("session-1", { knowledgeMode: "off" });
  await flushMicrotasks();
  assert.equal(sent.length, 0);

  const archivedAt = "2026-12-26T10:00:00Z";
  for (const patch of [{ archivedAt }, { archivedAt: null, title: "manual", titleLocked: true },
    { archivedAt, title: "generated" }]) {
    await repo.patchSession("session-1", patch);
    await flushMicrotasks();
    assert.deepEqual(sent.map((item) => item.topic).sort(), ["inbox/u1", "inbox/u2"]);
    const { ts, ...payload } = JSON.parse(sent[0].body);
    assert.equal(typeof ts, "number");
    assert.deepEqual(payload, { v: 2, type: "session.list", team_id: "team-1" });
    sent.length = 0;
  }
  assert.ok(tableCalls.some((c) => c.table === "actors" && c.column === "actor_type" && c.value === "member"));
});

test("patchSession only notifies after success and tolerates a failed inbox publish", async () => {
  let attempts = 0;
  const deps = { publishSessionParticipantInbox: async () => { attempts++; throw new Error("offline"); } };
  const failed = createRepo(fakeSupabase({ tableErrors: { sessions: new Error("write failed") } }), deps);
  await assert.rejects(() => failed.patchSession("session-1", { archivedAt: null }), /write failed/);
  await flushMicrotasks();
  assert.equal(attempts, 0);

  const repo = createRepo(fakeSupabase({ tableData: {
    sessions: [{ id: "session-1", team_id: "team-1" }],
    session_participants: [{ actor_id: "member-1" }],
    actors: [{ user_id: "u1" }],
  } }), deps);
  assert.equal((await repo.patchSession("session-1", { archivedAt: null }))?.id, "session-1");
  await flushMicrotasks();
  assert.equal(attempts, 1);
});

test("upsertSessionParticipant notifies human members only when this call inserts a row", async () => {
  const published: { topic: string; body: string }[] = [];
  const repo = createRepo(fakeSupabase({
    upsertSelectData: [{ session_id: "session-1", actor_id: "member-2" }],
    tableData: {
      session_participants: [{ session_id: "session-1", actor_id: "member-2", role: "member", joined_at: null }],
      sessions: [{ id: "session-1", team_id: "team-1" }],
      actors: [{ user_id: "user-2" }],
    },
  }), {
    publishSessionParticipantInbox: async (topic: string, body: string) => {
      published.push({ topic, body });
    },
  });

  const out = await repo.upsertSessionParticipant("session-1", { actorId: "member-2", role: "member" });
  await flushMicrotasks();

  assert.equal(out.actorId, "member-2");
  assert.equal(published.length, 1);
  assert.equal(published[0].topic, "inbox/user-2");
  const payload = JSON.parse(published[0].body);
  assert.equal(payload.type, "session.participants");
  assert.equal(payload.team_id, "team-1");
  assert.equal(payload.session_id, "session-1");
  assert.equal(payload.v, 2);
  assert.equal("message_id" in payload, false);
});

test("upsertSessionParticipant does not notify when the seat already exists", async () => {
  const published: string[] = [];
  const repo = createRepo(fakeSupabase({
    upsertSelectData: [],
    tableData: {
      session_participants: [{ session_id: "session-1", actor_id: "member-2", role: "member", joined_at: null }],
    },
  }), {
    publishSessionParticipantInbox: async (topic: string) => { published.push(topic); },
  });

  const out = await repo.upsertSessionParticipant("session-1", { actorId: "member-2", role: "member" });
  await flushMicrotasks();

  assert.equal(out.actorId, "member-2");
  assert.deepEqual(published, []);
});

test("upsertSessionParticipant returns before a failing inbox publish settles", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  const repo = createRepo(fakeSupabase({
    upsertSelectData: [{ session_id: "session-1", actor_id: "member-2" }],
    tableData: {
      session_participants: [{ session_id: "session-1", actor_id: "member-2", role: "member", joined_at: null }],
      sessions: [{ id: "session-1", team_id: "team-1" }],
      actors: [{ user_id: "user-2" }],
    },
  }), {
    publishSessionParticipantInbox: async () => {
      started = true;
      await gate;
      throw new Error("mqtt down");
    },
  });
  const logged: unknown[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { logged.push(args[0]); };

  try {
    const out = await repo.upsertSessionParticipant("session-1", { actorId: "member-2" });
    await flushMicrotasks();
    assert.equal(out.actorId, "member-2");
    assert.equal(started, true);
    assert.equal(logged.length, 0);
    release();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(logged.some((line) => String(line).includes("notify failed")), true);
  } finally {
    console.error = orig;
  }
});

test("joinSession notifies on the first insert and not on a repeat", async () => {
  const published: string[] = [];
  const make = (inserted: boolean) => createRepo(fakeSupabase({
    rpcData: { join_session: inserted },
    tableData: {
      sessions: [{ id: "session-1", team_id: "team-1" }],
      session_participants: [{ actor_id: "member-1" }],
      actors: [{ user_id: "user-1" }],
    },
  }), {
    publishSessionParticipantInbox: async (topic: string) => { published.push(topic); },
  });

  const first = await make(true).joinSession("session-1");
  await flushMicrotasks();
  assert.equal(first.id, "session-1");
  assert.deepEqual(published, ["inbox/user-1"]);

  await make(false).joinSession("session-1");
  await flushMicrotasks();
  assert.deepEqual(published, ["inbox/user-1"]);
});

test("ensureGatewaySession notifies when seats were inserted, including a new session", async () => {
  const published: string[] = [];
  const notifyRepo = (insertedActorIds: string[], created: boolean) => createRepo(fakeSupabase({
    rpcData: {
      ensure_gateway_session: [{
        session_id: "sess-1",
        acp_session_id: "acp-1",
        created,
        inserted_actor_ids: insertedActorIds,
      }],
    },
    tableData: {
      sessions: [{ id: "sess-1", team_id: "team-9" }],
      session_participants: [{ actor_id: "member-1" }],
      actors: [{ user_id: "user-9" }],
    },
  }), {
    publishSessionParticipantInbox: async (topic: string) => { published.push(topic); },
  });

  const created = await notifyRepo(["member-1"], true).ensureGatewaySession({
    teamId: "team-9",
    binding: "wecom://room",
    title: "Room",
    primaryAgentActorId: "agent-1",
  });
  await flushMicrotasks();
  assert.equal(created.created, true);
  assert.equal(created.gatewaySessionId, "acp-1");
  assert.equal("insertedActorIds" in created, false);
  assert.deepEqual(published, ["inbox/user-9"]);

  const repeat = await notifyRepo([], false).ensureGatewaySession({
    teamId: "team-9",
    binding: "wecom://room",
    title: "Room",
    primaryAgentActorId: "agent-1",
  });
  await flushMicrotasks();
  assert.equal(repeat.created, false);
  assert.deepEqual(published, ["inbox/user-9"]);

  // created is not the publish switch. An existing session that seated
  // someone still notifies; a brand-new session that inserted nobody does not.
  const seatedExisting = await notifyRepo(["member-1"], false).ensureGatewaySession({
    teamId: "team-9",
    binding: "wecom://room",
    title: "Room",
    primaryAgentActorId: "agent-1",
  });
  await flushMicrotasks();
  assert.equal(seatedExisting.created, false);
  assert.deepEqual(published, ["inbox/user-9", "inbox/user-9"]);

  const createdEmpty = await notifyRepo([], true).ensureGatewaySession({
    teamId: "team-9",
    binding: "wecom://room",
    title: "Room",
    primaryAgentActorId: "agent-1",
  });
  await flushMicrotasks();
  assert.equal(createdEmpty.created, true);
  assert.equal("insertedActorIds" in createdEmpty, false);
  assert.deepEqual(published, ["inbox/user-9", "inbox/user-9"]);
});

test("removeSessionParticipant notifies remaining humans and the removed human", async () => {
  const published: string[] = [];
  const f = removeParticipantFixture({
    seats: [
      { session_id: "session-1", actor_id: "member-1" },
      { session_id: "session-1", actor_id: "member-2" },
    ],
    actors: [{ id: "member-2", actor_type: "member", user_id: "user-removed" }],
    callerActors: [{ id: "member-1", actor_type: "member", user_id: "user-remaining" }],
    publish: async (topic: string) => { published.push(topic); },
  });

  await f.repo.removeSessionParticipant("session-1", "member-2");
  await flushMicrotasks();

  assert.deepEqual(published.sort(), ["inbox/user-remaining", "inbox/user-removed"]);
});

test("removeSessionParticipant does not notify an agent's user id", async () => {
  const published: string[] = [];
  const f = removeParticipantFixture({
    callerId: "member-creator",
    seats: [
      { session_id: "session-1", actor_id: "agent-1" },
      { session_id: "session-1", actor_id: "member-1" },
    ],
    actors: [{ id: "agent-1", actor_type: "agent", user_id: "user-agent" }],
    callerActors: [{ id: "member-1", actor_type: "member", user_id: "user-remaining" }],
    publish: async (topic: string) => { published.push(topic); },
  });

  await f.repo.removeSessionParticipant("session-1", "agent-1");
  await flushMicrotasks();

  assert.deepEqual(published, ["inbox/user-remaining"]);
});

test("apps: mapApp exposes exactly the canonical keys", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }));
  const items = await repo.listApps({ teamId: "team-1", limit: 100 });
  assert.equal(items.length, 1);
  assert.deepEqual(Object.keys(items[0]).sort(), [
    "appCode", "appCodeUrl", "usesAppCodeDomain",
    "authMode", "authAudience", "authScope", "authRules", "authModePendingRedeploy",
    "environmentCapabilities", "environmentMode", "envPendingRedeploy", "typePendingRedeploy", "artifactVerification", "deployProgress",
    "createdAt", "createdByActorId",
    "fcStatus", "fcEndpoint", "fcFunctionName", "fcRegion",
    "gitAccountAuth", "gitAuthKind", "gitCommitSha", "gitHttpUrl", "gitRemoteUrl", "id", "invitedByActorId", "name", "oauthClientId",
    "provisionStatus", "publicUrl", "relationship",
    "runtime", "slug", "startSpec", "teamId", "type", "updatedAt", "visibility", "workspaceId",
  ].sort());
  assert.equal(items[0].authMode, "none");
  // A row with no auth columns reads as the STRICT values, never the open ones.
  assert.equal(items[0].authAudience, "org");
  assert.equal(items[0].authScope, "all");
  assert.deepEqual(items[0].authRules, []);
  assert.equal(items[0].runtime, "node");
  assert.deepEqual(items[0].startSpec, APP_ROW.start_spec);
  assert.equal(items[0].gitCommitSha, null);
  assert.equal(items[0].oauthClientId, null);
  // Null unless the deployment sets an apps domain — this suite sets none.
  assert.equal(items[0].publicUrl, null);
  assert.equal(items[0].teamId, "team-1");
  assert.equal(items[0].workspaceId, "ws-1");
  assert.equal(items[0].provisionStatus, "pending");
  // The apps list names who made each app; without this it can only show ids.
  assert.equal(items[0].createdByActorId, "actor-app-1");
});

test("apps: envPendingRedeploy compares the two env timestamps", async () => {
  // The environment is baked into the function at finalize, so an env edit does
  // nothing to the running app until the next deploy. An operator who just
  // pasted an API key would otherwise believe it is already in effect.
  const live = { ...APP_ROW, fc_status: "live" };
  const older = "2026-09-10T09:00:00.000Z";
  const newer = "2026-09-10T10:00:00.000Z";

  const pending = appsRepo(
    appsSupabase({ seed: { apps: [{ ...live, env_updated_at: newer, env_deployed_at: older }] } }),
  );
  assert.equal((await pending.listApps({ teamId: "team-1" }))[0].envPendingRedeploy, true);

  const settled = appsRepo(
    appsSupabase({ seed: { apps: [{ ...live, env_updated_at: older, env_deployed_at: newer }] } }),
  );
  assert.equal((await settled.listApps({ teamId: "team-1" }))[0].envPendingRedeploy, false);

  // Env set on an app that has never deployed: pending would be true forever,
  // and there is nothing live for it to be out of date with.
  const neverDeployed = appsRepo(
    appsSupabase({ seed: { apps: [{ ...live, env_updated_at: newer, env_deployed_at: null }] } }),
  );
  assert.equal((await neverDeployed.listApps({ teamId: "team-1" }))[0].envPendingRedeploy, true);

  const notLive = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, env_updated_at: newer, env_deployed_at: null }] } }),
  );
  assert.equal((await notLive.listApps({ teamId: "team-1" }))[0].envPendingRedeploy, false);

  // No env at all is the ordinary case and must never read as pending.
  const noEnv = appsRepo(appsSupabase({ seed: { apps: [live] } }));
  assert.equal((await noEnv.listApps({ teamId: "team-1" }))[0].envPendingRedeploy, false);
});

test("apps: authModePendingRedeploy is derived from the deployed mode", async () => {
  // Changing authMode does nothing to the running function until the next
  // deploy (the OAuth env is injected at finalize), so the row has to say so —
  // design §7.4 treats a silent one as a security expectation failure.
  const live = { ...APP_ROW, fc_status: "live", auth_mode: "platform" };

  const pending = appsRepo(appsSupabase({ seed: { apps: [{ ...live, deployed_auth_mode: "none" }] } }));
  assert.equal((await pending.listApps({ teamId: "team-1" }))[0].authModePendingRedeploy, true);

  const settled = appsRepo(appsSupabase({ seed: { apps: [{ ...live, deployed_auth_mode: "platform" }] } }));
  assert.equal((await settled.listApps({ teamId: "team-1" }))[0].authModePendingRedeploy, false);

  // Never deployed → nothing is live to be out of date with.
  const notLive = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, auth_mode: "platform" }] } }));
  assert.equal((await notLive.listApps({ teamId: "team-1" }))[0].authModePendingRedeploy, false);

  // A live row from before the column exists must not light the warning up.
  const legacy = appsRepo(appsSupabase({ seed: { apps: [{ ...live, deployed_auth_mode: null }] } }));
  assert.equal((await legacy.listApps({ teamId: "team-1" }))[0].authModePendingRedeploy, false);
});

test("apps: typePendingRedeploy is derived from the deployed type", async () => {
  // Whether the function has a database is decided at finalize, so a type
  // change does nothing to the running app until the next deploy.
  const live = { ...APP_ROW, fc_status: "live", type: "data_app" };
  const pendingOf = async (row: any) =>
    (await appsRepo(appsSupabase({ seed: { apps: [row] } })).listApps({ teamId: "team-1" }))[0]
      .typePendingRedeploy;

  assert.equal(await pendingOf({ ...live, deployed_type: "static_web" }), true, "live, deployed as something else");
  assert.equal(await pendingOf({ ...live, deployed_type: "data_app" }), false, "live, deployed as what it is");

  // Never deployed → nothing is live to be out of date with. Covers both a
  // row with no deploy at all and one whose last deploy failed.
  assert.equal(await pendingOf({ ...APP_ROW, type: "data_app", deployed_type: "static_web" }), false);
  assert.equal(
    await pendingOf({ ...live, fc_status: "deploy_error", deployed_type: "static_web" }),
    false,
  );

  // A live row from before the column exists must not light the warning up.
  assert.equal(await pendingOf({ ...live, deployed_type: null }), false);
  assert.equal(await pendingOf({ ...live, deployed_type: undefined }), false);

  // Among the types without a database a deploy builds the same function, so
  // there is nothing to redeploy for.
  const staticLive = { ...APP_ROW, fc_status: "live" };
  assert.equal(await pendingOf({ ...staticLive, type: "slides", deployed_type: "static_web" }), false);
  assert.equal(await pendingOf({ ...staticLive, type: "imported", deployed_type: "slides" }), false);
  assert.equal(await pendingOf({ ...staticLive, type: "static_web", deployed_type: "data_app" }), true);

  // The legacy id IS data_app. A pre-split app re-saved as data_app would
  // otherwise be told to redeploy for a change no deploy can see.
  assert.equal(await pendingOf({ ...live, deployed_type: "fullstack_tanstack_postgres" }), false);
  assert.equal(
    await pendingOf({ ...live, type: "fullstack_tanstack_postgres", deployed_type: "data_app" }),
    false,
  );
  assert.equal(
    await pendingOf({ ...live, type: "static_web", deployed_type: "fullstack_tanstack_postgres" }),
    true,
  );
});

test("apps: listApps filters by team through app_links, not apps.team_id (P3.1)", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] }, calls }));
  await repo.listApps({ teamId: "team-7", limit: 25 });
  const select = calls.find((c) => c.table === "apps" && c.op === "select");
  assert.match(select?.columns ?? "", /app_links!inner\(team_id\)/);
  assert.doesNotMatch(select?.columns ?? "", /\bteam_id\b(?!\))/, "apps.team_id is not selected");
  const teamEq = calls.find((c) => c.table === "apps" && c.column === "app_links.team_id");
  assert.equal(teamEq?.value, "team-7");
  assert.equal(calls.some((c) => c.table === "apps" && c.column === "team_id"), false);
});

test("apps: listApps says how the caller is related to each app, owner before invited before team", async () => {
  const me = "actor-app-1";
  const apps = [
    { ...APP_ROW, id: "mine-team", created_by_actor_id: me, visibility: "team" },
    { ...APP_ROW, id: "mine-granted", created_by_actor_id: me, visibility: "personal" },
    { ...APP_ROW, id: "team-granted", created_by_actor_id: "actor-lin", visibility: "team" },
    { ...APP_ROW, id: "personal-granted", created_by_actor_id: "actor-lin", visibility: "personal" },
    { ...APP_ROW, id: "team-only", created_by_actor_id: "actor-lin", visibility: "team" },
  ];
  const calls: any[] = [];
  // The caller's grants are read by account (app_grants, P3.1), with their own
  // token; the grantor's account is named as their actor in the app's team.
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      apps,
      actors: [{ id: "actor-lin", team_id: "team-1", user_id: "user-lin" }, { id: "actor-x", team_id: "team-1", user_id: "user-x" }],
      app_member_access: [
        { app_id: "mine-granted", member_id: me, permission_level: "admin", granted_by_member_id: "actor-x" },
        { app_id: "team-granted", member_id: me, permission_level: "prompt", granted_by_member_id: "actor-lin" },
        { app_id: "personal-granted", member_id: me, permission_level: "view", granted_by_member_id: null },
        { app_id: "team-only", member_id: "actor-someone-else", permission_level: "admin", granted_by_member_id: "actor-lin" },
      ],
    },
  }));

  const items = await repo.listApps({ teamId: "team-1", limit: 100 });
  const byId = Object.fromEntries(items.map((a: any) => [a.id, [a.relationship, a.invitedByActorId]]));

  assert.deepEqual(byId, {
    "mine-team": ["owner", null],
    "mine-granted": ["owner", null],
    "team-granted": ["invited", "actor-lin"],
    "personal-granted": ["invited", null],
    "team-only": ["team", null],
  });
  const mine = calls.find((c) => c.table === "app_grants" && c.column === "principal_user_id");
  assert.equal(mine?.value, "user-app-1");
  assert.equal(calls.some((c) => c.table === "app_member_access"), false, "the legacy grant table is not read");
});

test("apps: listApps needs no service role — every TeamClu field is read with the caller's token", async () => {
  const apps = [
    { ...APP_ROW, id: "mine", created_by_actor_id: "actor-app-1", visibility: "personal" },
    { ...APP_ROW, id: "team", created_by_actor_id: "actor-lin", visibility: "team" },
    // Visible, not mine, not team: RLS only lets a grant through, so it is one.
    { ...APP_ROW, id: "shared", created_by_actor_id: "actor-lin", visibility: "personal" },
  ];
  const repo = appsRepo(appsSupabase({ seed: { apps } }), {
    createServiceRoleClient: () => {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured");
    },
  });

  const items = await repo.listApps({ teamId: "team-1", limit: 100 });

  assert.deepEqual(
    items.map((a: any) => [a.id, a.relationship, a.invitedByActorId]),
    [["mine", "owner", null], ["team", "team", null], ["shared", "invited", null]],
  );
});

test("apps: getApp carries the caller's relationship too", async () => {
  const repo = appsRepo(appsSupabase({
    seed: {
      apps: [{ ...APP_ROW, created_by_actor_id: "actor-lin" }],
      actors: [{ id: "actor-lin", team_id: APP_ROW.team_id, user_id: "user-lin" }],
      app_member_access: [
        { app_id: "app-1", member_id: "actor-app-1", permission_level: "prompt", granted_by_member_id: "actor-lin" },
      ],
    },
  }));

  const app = await repo.getApp("app-1");

  assert.equal(app?.relationship, "invited");
  assert.equal(app?.invitedByActorId, "actor-lin");
});

test("apps: list and get read the custom domain back, never its token", async () => {
  const bound = {
    ...APP_ROW,
    custom_domain: "shop.example.org",
    custom_domain_token: "secret-token",
    custom_domain_verified_at: "2026-11-01T00:00:00Z",
  };
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ seed: { apps: [bound] }, calls }));

  const [listed] = await repo.listApps({ teamId: "team-1", limit: 25 });
  const got = await repo.getApp("app-1");
  for (const app of [listed, got]) {
    assert.equal(app?.customDomain, "shop.example.org");
    assert.equal(app?.customDomainVerifiedAt, "2026-11-01T00:00:00.000Z");
    assert.ok(!JSON.stringify(app).includes("secret-token"));
  }
  // The columns have to be asked for; a fake that returns the whole row would
  // otherwise pass this without the select ever naming them.
  for (const call of calls.filter((c) => c.columns !== APP_ENVIRONMENT_COLUMNS && c.table === "apps" && c.op === "select" && c.columns !== "*")) {
    assert.ok(call.columns.includes("custom_domain"), call.columns);
    assert.ok(call.columns.includes("custom_domain_verified_at"), call.columns);
    assert.ok(!call.columns.includes("custom_domain_token"), call.columns);
  }
});

test("apps: an unbound app reads back as no domain, not a missing field", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, custom_domain: null, custom_domain_verified_at: null }] } }));
  const app = await repo.getApp("app-1");
  assert.equal(app?.customDomain, null);
  assert.equal(app?.customDomainVerifiedAt, null);
});

test("apps: getAppCustomDomain hands an admin the DNS records again", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  try {
    const repo = appsRepo(appsSupabase({
      seed: { apps: [{ ...APP_ROW, custom_domain: "shop.example.org", custom_domain_token: "tok-1", custom_domain_verified_at: null }] },
    }));
    const out = await repo.getAppCustomDomain("app-1");
    assert.equal(out?.domain, "shop.example.org");
    assert.equal(out?.verified, false);
    assert.ok(out?.dns.length > 0);
    assert.ok(out?.dns.some((r: any) => String(r.value).includes("tok-1")), "the TXT proof carries the stored token");
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  }
});

test("apps: getAppCustomDomain is null for a member without admin", async () => {
  const row = { ...APP_ROW, custom_domain: "shop.example.org", custom_domain_token: "tok-1" };
  const admin = appsSupabase({ seed: { apps: [row] } });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [row] }, actorRow: { id: "actor-other" } }),
    { createServiceRoleClient: () => admin },
  );
  assert.equal(await repo.getAppCustomDomain("app-1"), null);
});

test("apps: getApp returns null when RLS hides the row", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }));
  assert.equal(await repo.getApp("missing"), null);
});

test("apps: getAppMembership returns member true for team member", async () => {
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }), {
    createServiceRoleClient: () => admin,
  });
  assert.deepEqual(await repo.getAppMembership("app-1"), { member: true });
});

test("apps: getAppMembership returns member false for authenticated outsider", async () => {
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [] }, actorRow: null }), {
    createServiceRoleClient: () => admin,
  });
  assert.deepEqual(await repo.getAppMembership("app-1"), { member: false });
});

test("apps: getAppMembership returns null when app is missing", async () => {
  const admin = appsSupabase({ seed: { apps: [] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }), {
    createServiceRoleClient: () => admin,
  });
  assert.equal(await repo.getAppMembership("missing"), null);
});

const MEMBER_2_ACTOR = { id: "member-2", team_id: "team-1", actor_type: "member", user_id: "user-2" };

test("apps: listAppAccess returns rows for creator", async () => {
  const accessRows: any[] = [{
    app_id: "app-1",
    member_id: "member-2",
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  // A legacy grant to an agent that never got an account: a grant is to an
  // account (app_grants, P2.1/P3.1), so it was never projected and is not
  // listed. New ones are refused (agent_not_connected); it could never act.
  const unclaimedAgent = { id: "agent-3", team_id: "team-1", actor_type: "agent", user_id: null };
  accessRows.push({
    app_id: "app-1",
    member_id: "agent-3",
    permission_level: "read",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-28T00:00:00.000Z",
  });
  const creator = { id: "actor-app-1", team_id: "team-1", actor_type: "member", user_id: "user-app-1" };
  const admin = appsSupabase({
    seed: { apps: [APP_ROW], app_member_access: accessRows, actors: [creator, MEMBER_2_ACTOR, unclaimedAgent] },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), {
    createServiceRoleClient: () => admin,
  });
  const items = await repo.listAppAccess("app-1");
  // A row written before the rename still reads back under the new name.
  assert.deepEqual(items, [{
    memberId: "member-2",
    permissionLevel: "write",
    grantedByMemberId: "actor-app-1",
    createdAt: "2026-08-27T00:00:00.000Z",
    actorType: "member",
    connected: true,
    displayName: null,
    inherited: false,
    inheritedFrom: null,
  }]);
});

test("apps: listAppAccess returns null for non-creator without admin", async () => {
  const otherActor = { id: "actor-other" };
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [APP_ROW] }, actorRow: otherActor }),
    { createServiceRoleClient: () => admin },
  );
  assert.equal(await repo.listAppAccess("app-1"), null);
});

test("apps: listAppAccess returns null when app is not visible", async () => {
  const admin = appsSupabase({ seed: { apps: [] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }), {
    createServiceRoleClient: () => admin,
  });
  assert.equal(await repo.listAppAccess("missing"), null);
});

test("apps: setAppAccess upserts for creator", async () => {
  const calls: any[] = [];
  const admin = appsSupabase({ seed: { apps: [APP_ROW], actors: [MEMBER_2_ACTOR] }, calls });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] }, calls }), {
    createServiceRoleClient: () => admin,
  });
  const row = await repo.setAppAccess("app-1", "member-2", "admin");
  assert.equal(row?.memberId, "member-2");
  assert.equal(row?.permissionLevel, "admin");
  assert.equal(row?.grantedByMemberId, "actor-app-1");
  const upsert = calls.find((c) => c.table === "app_member_access" && c.op === "upsert");
  assert.equal(upsert?.row.app_id, "app-1");
  assert.equal(upsert?.row.member_id, "member-2");
  assert.equal(upsert?.row.permission_level, "admin");
  assert.equal(upsert?.row.granted_by_member_id, "actor-app-1");
});

test("apps: setAppAccess returns null for non-creator without admin", async () => {
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [APP_ROW] }, actorRow: { id: "actor-other" } }),
    { createServiceRoleClient: () => admin },
  );
  assert.equal(await repo.setAppAccess("app-1", "member-2", "write"), null);
});

test("apps: setAppAccess allows admin member who is not creator", async () => {
  const adminMember = { id: "admin-member" };
  const accessRows = [{
    app_id: "app-1",
    member_id: "admin-member",
    permission_level: "admin",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  const admin = appsSupabase({ seed: { apps: [APP_ROW], app_member_access: accessRows, actors: [MEMBER_2_ACTOR] } });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [APP_ROW], app_member_access: accessRows }, actorRow: adminMember }),
    { createServiceRoleClient: () => admin },
  );
  // An old client still sends "view"; it is stored and returned as "read".
  const row = await repo.setAppAccess("app-1", "member-2", "view");
  assert.equal(row?.permissionLevel, "read");
  assert.equal(row?.grantedByMemberId, "admin-member");
});

test("apps: setAppAccess grants an agent in the app's team", async () => {
  const agentActor = { id: "agent-2", team_id: "team-1", actor_type: "agent", user_id: "daemon-user-2" };
  const calls: any[] = [];
  const admin = appsSupabase({ seed: { apps: [APP_ROW], actors: [agentActor] }, calls });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), { createServiceRoleClient: () => admin });
  const row = await repo.setAppAccess("app-1", "agent-2", "write");
  assert.equal(row?.memberId, "agent-2");
  assert.equal(row?.permissionLevel, "write");
});

test("apps: setAppAccess refuses an agent with no account yet", async () => {
  const unclaimed = { id: "agent-3", team_id: "team-1", actor_type: "agent", user_id: null };
  const admin = appsSupabase({ seed: { apps: [APP_ROW], actors: [unclaimed] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), { createServiceRoleClient: () => admin });
  await assert.rejects(
    () => repo.setAppAccess("app-1", "agent-3", "write"),
    (e: any) => e?.statusCode === 422 && e?.code === "agent_not_connected",
  );
});

test("apps: setAppAccess refuses an actor from another team", async () => {
  const outsider = { id: "member-x", team_id: "team-2", actor_type: "member", user_id: "user-x" };
  const admin = appsSupabase({ seed: { apps: [APP_ROW], actors: [outsider] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), { createServiceRoleClient: () => admin });
  await assert.rejects(
    () => repo.setAppAccess("app-1", "member-x", "read"),
    (e: any) => e?.statusCode === 422 && e?.code === "grantee_not_in_team",
  );
});

test("apps: an agent that administers an app is recorded as the grantor", async () => {
  const agentCreated = { ...APP_ROW, created_by_actor_id: "agent-actor-9" };
  const calls: any[] = [];
  const admin = appsSupabase({ seed: { apps: [agentCreated], actors: [MEMBER_2_ACTOR] }, calls });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [agentCreated] }, actorRow: { id: "agent-actor-9", actor_type: "agent" } }),
    { createServiceRoleClient: () => admin },
  );
  const row = await repo.setAppAccess("app-1", "member-2", "write");
  assert.equal(row?.grantedByMemberId, "agent-actor-9");
});

test("apps: setAppAccess rejects invalid permissionLevel", async () => {
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), {
    createServiceRoleClient: () => admin,
  });
  await assert.rejects(
    () => repo.setAppAccess("app-1", "member-2", "superuser"),
    (e: any) => e?.statusCode === 400,
  );
});

test("apps: removeAppAccess deletes row for creator", async () => {
  const accessRows = [{
    id: "access-1",
    app_id: "app-1",
    member_id: "member-2",
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  const calls: any[] = [];
  const admin = appsSupabase({ seed: { apps: [APP_ROW], app_member_access: [...accessRows] }, calls });
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }), {
    createServiceRoleClient: () => admin,
  });
  assert.equal(await repo.removeAppAccess("app-1", "member-2"), true);
  const del = calls.find((c) => c.table === "app_member_access" && c.op === "delete");
  assert.ok(del);
});

test("apps: removeAppAccess returns null for non-creator without admin", async () => {
  const admin = appsSupabase({ seed: { apps: [APP_ROW] } });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [APP_ROW] }, actorRow: { id: "actor-other" } }),
    { createServiceRoleClient: () => admin },
  );
  assert.equal(await repo.removeAppAccess("app-1", "member-2"), null);
});

test("apps: removeAppAccess revokes Gitea deploy keys for the member", async () => {
  const now = 1_700_000_000_000;
  const memberId = "member-2";
  const accessRows = [{
    id: "access-1",
    app_id: "app-1",
    member_id: memberId,
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  const deleted: number[] = [];
  const gitea = fakeGitea({
    listDeployKeys: async () => [
      { id: 10, title: `jit-${memberId}-${now}-aaaa` },
      { id: 11, title: `jit-other-${now}-bbbb` },
    ],
    deleteDeployKey: async (_appId: string, id: number) => { deleted.push(id); },
  });
  const admin = appsSupabase({ seed: { apps: [GITEA_MANAGED_APP], app_member_access: [...accessRows] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] } }), {
    createServiceRoleClient: () => admin,
    gitea,
  });
  assert.equal(await repo.removeAppAccess("app-1", memberId), true);
  assert.deepEqual(deleted, [10]);
});

test("apps: setAppAccess downgrade to read revokes Gitea deploy keys", async () => {
  const now = 1_700_000_000_000;
  const memberId = "member-2";
  const accessRows = [{
    app_id: "app-1",
    member_id: memberId,
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  const deleted: number[] = [];
  const gitea = fakeGitea({
    listDeployKeys: async () => [
      { id: 20, title: `jit-${memberId}-${now}-aaaa` },
      { id: 21, title: `jit-${memberId}-${now + 1}-bbbb` },
    ],
    deleteDeployKey: async (_appId: string, id: number) => { deleted.push(id); },
  });
  const admin = appsSupabase({ seed: { apps: [GITEA_MANAGED_APP], app_member_access: accessRows, actors: [MEMBER_2_ACTOR] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] } }), {
    createServiceRoleClient: () => admin,
    gitea,
  });
  const row = await repo.setAppAccess("app-1", memberId, "read");
  assert.equal(row?.permissionLevel, "read");
  assert.deepEqual(deleted.sort(), [20, 21]);
});

test("apps: setAppAccess write to admin does not revoke deploy keys", async () => {
  const memberId = "member-2";
  const accessRows = [{
    app_id: "app-1",
    member_id: memberId,
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  let listCalled = false;
  const gitea = fakeGitea({
    listDeployKeys: async () => { listCalled = true; return []; },
  });
  const admin = appsSupabase({ seed: { apps: [GITEA_MANAGED_APP], app_member_access: accessRows, actors: [MEMBER_2_ACTOR] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] } }), {
    createServiceRoleClient: () => admin,
    gitea,
  });
  await repo.setAppAccess("app-1", memberId, "admin");
  assert.equal(listCalled, false);
});

test("apps: deauth skips deploy key revoke for non-Gitea apps", async () => {
  const memberId = "member-2";
  const imported = {
    ...APP_ROW,
    git_remote_url: "https://github.com/owner/repo.git",
    git_auth_kind: null,
  };
  let listCalled = false;
  const gitea = fakeGitea({
    listDeployKeys: async () => { listCalled = true; return []; },
  });
  const admin = appsSupabase({ seed: { apps: [imported] } });
  const repo = appsRepo(appsSupabase({ seed: { apps: [imported] } }), {
    createServiceRoleClient: () => admin,
    gitea,
  });
  await repo.removeAppAccess("app-1", memberId);
  assert.equal(listCalled, false);
});

test("apps: createApp inserts workspace + app and resolves caller actor", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls, actorRow: { id: "actor-app-1" } }));
  const app = await repo.createApp({
    teamId: "team-1",
    name: "My App",
    type: "fullstack_tanstack_postgres",
    visibility: "team",
  });
  // workspace insert carries the resolved actor as created_by_member_id
  const wsInsert = calls.find((c) => c.table === "workspaces" && c.op === "insert");
  assert.equal(wsInsert?.row.created_by_member_id, "actor-app-1");
  assert.equal(wsInsert?.row.team_id, "team-1");
  // app insert carries created_by_actor_id = resolved actor + provision pending
  const appInsert = calls.find((c) => c.table === "apps" && c.op === "insert");
  assert.equal(appInsert?.row.created_by_actor_id, "actor-app-1");
  assert.equal(appInsert?.row.provision_status, "pending");
  assert.equal(appInsert?.row.slug, "my-app");
  assert.equal(appInsert?.row.visibility, "team");
  // Gitea provisioning updates the row after insert
  assert.equal(app.provisionStatus, "repo_created");
  assert.match(app.gitRemoteUrl ?? "", /tc-app-/);
  assert.equal(app.teamId, "team-1");
  const appUpdate = calls.find((c) => c.table === "apps" && c.op === "update");
  assert.equal(appUpdate?.row.git_auth_kind, "gitea_deploy_key");
  assert.equal(appUpdate?.row.provision_status, "repo_created");
});

test("apps: a daemon's agent creates an app it then owns", async () => {
  // `amuxd app create` runs on the daemon's own agent account. The apps insert
  // policy takes any actor of the team; the workspace's creator column
  // references `amux.members`, so an agent leaves it null.
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({ calls, actorRow: { id: "agent-actor-1", actor_type: "agent" } }),
  );
  await repo.createApp({ teamId: "team-1", name: "Bot App", type: "static_web" });
  const wsInsert = calls.find((c) => c.table === "workspaces" && c.op === "insert");
  assert.equal(wsInsert?.row.created_by_member_id, null);
  const appInsert = calls.find((c) => c.table === "apps" && c.op === "insert");
  assert.equal(appInsert?.row.created_by_actor_id, "agent-actor-1");
});

test("apps: an agent administers the apps it created, and no others", async () => {
  const own = { ...GITEA_MANAGED_APP, created_by_actor_id: "agent-actor-1" };
  const agent = { id: "agent-actor-1", actor_type: "agent" };
  const repo = appsRepo(appsSupabase({ seed: { apps: [own] }, actorRow: agent }));
  assert.deepEqual(await repo.resolveAppCallerPermissionForApp(own), {
    level: "admin",
    inherited: false,
    callerUserId: "user-app-1",
  });
  assert.equal(await repo.isAppCreator(own), true);

  // On an app it did not make, an agent has exactly what it was granted
  // (grants are keyed on actors since 20261117000000) ...
  const granted = appsRepo(
    appsSupabase({
      seed: {
        apps: [GITEA_MANAGED_APP],
        app_member_access: [{ app_id: "app-1", member_id: "agent-actor-1", permission_level: "write" }],
      },
      actorRow: agent,
    }),
  );
  assert.deepEqual(await granted.resolveAppCallerPermissionForApp(GITEA_MANAGED_APP), {
    level: "write",
    inherited: false,
    callerUserId: "user-app-1",
  });
  // Org visibility gives this ungranted agent a read, with no deploy role.
  const ungranted = appsRepo(appsSupabase({
    seed: { apps: [{ ...GITEA_MANAGED_APP, visibility: "team" }] }, actorRow: agent,
  }));
  assert.equal(await ungranted.resolveAppCallerPermissionForApp(GITEA_MANAGED_APP), null);
  await assert.rejects(() => ungranted.cancelAppDeployPreflight("app-1", { deployToken: "t" }), {
    statusCode: 403, code: "app_admin_required",
  });
});

test("apps: an agent's own app is minted a key in the agent's name", async () => {
  let title = "";
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, t: string) => { title = t; return { id: 7 }; },
  });
  const own = { ...GITEA_MANAGED_APP, visibility: "personal", created_by_actor_id: "agent-actor-1" };
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [own] }, actorRow: { id: "agent-actor-1", actor_type: "agent" } }),
    { gitea },
  );
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.readOnly, false);
  assert.ok(title.startsWith("jit-agent-actor-1-"), `titled for the agent, got ${title}`);
});

test("apps: createApp without Gitea configured throws gitea_unavailable before insert", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls }), {
    gitea: undefined,
    giteaUnavailableReason: "GITEA_URL is empty",
  });
  await assert.rejects(
    () => repo.createApp({ teamId: "team-1", name: "NoGitea", type: "static_web" }),
    (err: any) => err?.code === "gitea_unavailable" && err?.statusCode === 503,
  );
  const appInsert = calls.find((c) => c.table === "apps" && c.op === "insert");
  assert.equal(appInsert, undefined, "no orphan app row when Gitea is unavailable");
});

test("apps: createApp marks the row error when Gitea provisioning fails", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls }), {
    gitea: fakeGitea({
      createAppRepo: async () => {
        throw new Error("gitea down");
      },
    }),
  });
  await assert.rejects(
    () => repo.createApp({ teamId: "team-1", name: "Fail", type: "static_web" }),
    (err: any) => err?.code === "gitea_provision_failed" && err?.statusCode === 502,
  );
  const errUpdate = calls.find(
    (c) => c.table === "apps" && c.op === "update" && c.row.provision_status === "error",
  );
  assert.ok(errUpdate, "expected error update");
  assert.match(errUpdate.row.provision_error, /gitea down/);
});

test("apps: an org reader's authMode change destroys nothing before the 403", async () => {
  // apps_select_if_visible lets any teammate READ a team-visible app, while
  // apps_update_if_creator gates the write. Running applyAuthModeChange first
  // meant a teammate's PATCH deleted the live app's GoTrue client (a hard
  // DELETE) and its sealed secret with a service-role client, and only then
  // matched zero rows and answered 404.
  const disabled: string[] = [];
  const admin = appsSupabase({ seed: { apps: [] } });
  const repo = appsRepo(
    appsSupabase({
      seed: {
        apps: [
          {
            ...APP_ROW,
            auth_mode: "platform",
            oauth_client_id: "cid",
            created_by_actor_id: "someone-else",
            visibility: "team",
          },
        ],
      },
      // The caller has an actor in the team — just not the app's creator.
      actorRow: { id: "actor-app-1" },
    }),
    {
      createServiceRoleClient: () => admin,
      gotrue: {
        createOAuthClient: async () => { throw new Error("must not be called"); },
        updateOAuthClient: async () => { throw new Error("must not be called"); },
        disableOAuthClient: async (id: string) => { disabled.push(id); },
      },
    },
  );

  await assert.rejects(() => repo.updateApp("app-1", { authMode: "none" }), {
    statusCode: 403, code: "app_admin_required",
  });
  assert.deepEqual(disabled, [], "the OAuth client must survive a denied PATCH");
});

test("apps: deleteApp requires completed uninstall, archives workspace, and removes the row", async () => {
  const deletedKeys: number[] = [];
  const fcDeleted: string[] = [];
  const ossDeleted: string[] = [];
  const oauthDisabled: string[] = [];
  let archivedRepo = false;
  const giteaOrder: string[] = [];
  const calls: any[] = [];
  const admin = appsSupabase({
    calls,
    seed: {
      apps: [{
        ...GITEA_MANAGED_APP,
        type: "static_web",
        workspace_id: "ws-1",
        fc_function_name: "tc-app-app-1",
        fc_status: "uninstalled",
        undeploy_operation: { status: "succeeded", id: "cleanup-1" },
        auth_mode: "platform",
        oauth_client_id: "oauth-cid",
      }],
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "app-ws", path: null, archived: false }],
    },
  });
  const repo = appsRepo(admin, {
    createServiceRoleClient: () => admin,
    gitea: fakeGitea({
      listDeployKeys: async () => [{ id: 9, title: "jit-x" }],
      deleteDeployKey: async (_appId: string, id: number) => { deletedKeys.push(id); },
      removeAllAppAccess: async () => {
        giteaOrder.push("removeAllAppAccess");
        return { collaborators: 2, teams: 1 };
      },
      archiveAndRenameAppRepo: async () => {
        archivedRepo = true;
        giteaOrder.push("archive");
        return { sshUrl: "git@gitea.example:teamclaw-apps/deleted-tc-app-app-1.git" };
      },
    }),
    gotrue: {
      disableOAuthClient: async (id: string) => { oauthDisabled.push(id); },
    },
    teardownDeps: {
      fcOps: {
        deleteHttpTrigger: async (name: string) => { fcDeleted.push(`trigger:${name}`); },
        deleteFunction: async (name: string) => { fcDeleted.push(`fn:${name}`); },
      },
      deleteOssObject: async (key: string) => { ossDeleted.push(key); },
    },
  });
  assert.equal(await repo.deleteApp("app-1"), true);
  assert.deepEqual(deletedKeys, [9]);
  assert.ok(archivedRepo);
  // Archiving only stops pushes: whoever could clone the app must lose that
  // too, and before the rename, while the repo still answers to its app name.
  assert.deepEqual(giteaOrder, ["removeAllAppAccess", "archive"]);
  assert.deepEqual(oauthDisabled, []);
  assert.deepEqual(fcDeleted, []);
  assert.deepEqual(ossDeleted, []);
  const wsUpdate = calls.find((c) => c.table === "workspaces" && c.op === "update");
  assert.equal(wsUpdate?.row.archived, true);
  assert.equal(wsUpdate?.row.path, "git@gitea.example:teamclaw-apps/deleted-tc-app-app-1.git");
  const appDelete = calls.find((c) => c.table === "apps" && c.op === "delete");
  assert.ok(appDelete);
});

test("apps: deleteApp returns false for view permission", async () => {
  const repo = appAccessRepo("view");
  assert.equal(await repo.deleteApp("app-1"), false);
});

test("apps: git-credential and git-head are null for an imported app", async () => {
  // An imported app has no tc-app-<id> repo on Gitea; asking for one 404s, and
  // routing deploy through Gitea unconditionally made these apps undeployable.
  const gitea = fakeGitea({
    createDeployKey: async () => { throw new Error("must not be called"); },
    getRepoHead: async () => { throw new Error("must not be called"); },
  });
  const imported = {
    ...APP_ROW,
    created_by_actor_id: "actor-app-1",
    git_remote_url: "https://github.com/owner/repo.git",
    git_auth_kind: null,
  };
  const repo = appsRepo(appsSupabase({ seed: { apps: [imported] } }), { gitea });
  assert.equal(await repo.getAppGitCredential("app-1"), null);
  assert.equal(await repo.getAppGitHead("app-1"), null);
});

test("apps: a Gitea-managed app gets an OpenSSH credential and its repo head", async () => {
  const managed = {
    ...APP_ROW,
    created_by_actor_id: "actor-app-1",
    git_remote_url: "git@gitea.example:teamclaw-apps/tc-app-app-1.git",
    git_auth_kind: "gitea_deploy_key",
  };
  const repo = appsRepo(appsSupabase({ seed: { apps: [managed] } }));
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.remoteUrl, managed.git_remote_url);
  assert.match(cred!.privateKeyPem, /BEGIN OPENSSH PRIVATE KEY/);
  // Without `compare`, the head comes back with no distance measured — the
  // deploy path calls this on every deploy and reads only `sha`.
  assert.deepEqual(await repo.getAppGitHead("app-1"), {
    sha: "abc123",
    branch: "main",
    deployedSha: null,
    undeployedCommits: null,
  });
});

test("apps: git head compares against the deployed commit only when asked", async () => {
  const managed = {
    ...APP_ROW,
    created_by_actor_id: "actor-app-1",
    git_remote_url: "git@gitea.example:teamclaw-apps/tc-app-app-1.git",
    git_auth_kind: "gitea_deploy_key",
    git_commit_sha: "deadbee",
  };
  let compares = 0;
  const gitea = fakeGitea({
    getRepoHead: async () => ({ sha: "abc123", branch: "main" }),
    compareCommits: async () => {
      compares += 1;
      return 4;
    },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [managed] } }), { gitea });

  const plain = await repo.getAppGitHead("app-1");
  assert.equal(plain.undeployedCommits, null);
  assert.equal(compares, 0, "no comparison without compare:true");

  const compared = await repo.getAppGitHead("app-1", { compare: true });
  assert.equal(compared.deployedSha, "deadbee");
  assert.equal(compared.undeployedCommits, 4);
  assert.equal(compares, 1);
});

test("apps: a deployed commit that IS the head needs no forge round trip", async () => {
  // Asking the forge to compare a commit with itself would be a request whose
  // answer is already known.
  const managed = {
    ...APP_ROW,
    created_by_actor_id: "actor-app-1",
    git_remote_url: "git@gitea.example:teamclaw-apps/tc-app-app-1.git",
    git_auth_kind: "gitea_deploy_key",
    git_commit_sha: "abc123",
  };
  const gitea = fakeGitea({
    getRepoHead: async () => ({ sha: "abc123", branch: "main" }),
    compareCommits: async () => {
      throw new Error("must not be called");
    },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [managed] } }), { gitea });
  const out = await repo.getAppGitHead("app-1", { compare: true });
  assert.equal(out.undeployedCommits, 0);
});

test("apps: an app that never deployed reports an unknown distance, not zero", async () => {
  // Zero would read as "up to date" on an app that has never been live.
  const managed = {
    ...APP_ROW,
    created_by_actor_id: "actor-app-1",
    git_remote_url: "git@gitea.example:teamclaw-apps/tc-app-app-1.git",
    git_auth_kind: "gitea_deploy_key",
    git_commit_sha: null,
  };
  const gitea = fakeGitea({
    getRepoHead: async () => ({ sha: "abc123", branch: "main" }),
    compareCommits: async () => {
      throw new Error("must not be called");
    },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [managed] } }), { gitea });
  const out = await repo.getAppGitHead("app-1", { compare: true });
  assert.equal(out.deployedSha, null);
  assert.equal(out.undeployedCommits, null);
});

function appAccessRepo(permissionLevel: string, actorId = "member-other", extra: Record<string, unknown> = {}) {
  const accessRows = [{
    app_id: "app-1",
    member_id: actorId,
    permission_level: permissionLevel,
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  return appsRepo(
    appsSupabase({ seed: { apps: [{ ...GITEA_MANAGED_APP, start_spec: null, deploy_token: APP_GIT_TOKEN }], app_member_access: accessRows }, actorRow: { id: actorId } }),
    extra,
  );
}

test("apps: a view grant downloads with a key that cannot push", async () => {
  const issued: unknown[] = [];
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, _title: string, _key: string, opts: unknown) => {
      issued.push(opts);
      return { id: 3 };
    },
  });
  const repo = appAccessRepo("view", "member-other", { gitea });
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.readOnly, true);
  assert.deepEqual(issued, [{ readOnly: true }]);
});

test("apps: a teammate with no grant on a team app downloads read-only", async () => {
  // The app list shows every team-visible app to every teammate, with a
  // download button. Refusing the repo made that button a dead end.
  const issued: unknown[] = [];
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, _title: string, _key: string, opts: unknown) => {
      issued.push(opts);
      return { id: 4 };
    },
  });
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [GITEA_MANAGED_APP] },
      actorRow: { id: "member-other", actor_type: "member" },
    }),
    { gitea },
  );
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.remoteUrl, GITEA_MANAGED_APP.git_remote_url);
  assert.equal(cred?.readOnly, true);
  assert.deepEqual(issued, [{ readOnly: true }]);
});

test("apps: a teammate with no grant on a personal app gets nothing", async () => {
  const gitea = fakeGitea({
    createDeployKey: async () => { throw new Error("must not be called"); },
  });
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [{ ...GITEA_MANAGED_APP, visibility: "personal" }] },
      actorRow: { id: "member-other", actor_type: "member" },
    }),
    { gitea },
  );
  assert.equal(await repo.getAppGitCredential("app-1"), null);
});

test("apps: getAppGitCredential mints a write deploy key for prompt permission", async () => {
  let deployKeyCalled = false;
  const gitea = fakeGitea({
    createDeployKey: async () => { deployKeyCalled = true; return { id: 1 }; },
  });
  const accessRows = [{
    app_id: "app-1",
    member_id: "member-other",
    permission_level: "prompt",
    granted_by_member_id: "actor-app-1",
    created_at: "2026-08-27T00:00:00.000Z",
  }];
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [GITEA_MANAGED_APP], app_member_access: accessRows }, actorRow: { id: "member-other" } }),
    { gitea },
  );
  const cred = await repo.getAppGitCredential("app-1");
  assert.ok(deployKeyCalled, "prompt grant must register a write deploy key");
  assert.equal(cred?.remoteUrl, GITEA_MANAGED_APP.git_remote_url);
  assert.match(cred!.privateKeyPem, /BEGIN OPENSSH PRIVATE KEY/);
});

test("apps: getAppGitCredential mints a deploy key for admin permission", async () => {
  let deployKeyCalled = false;
  const gitea = fakeGitea({
    createDeployKey: async () => { deployKeyCalled = true; return { id: 2 }; },
  });
  const repo = appAccessRepo("admin", "member-other", { gitea });
  const cred = await repo.getAppGitCredential("app-1");
  assert.ok(deployKeyCalled, "admin grant must register a deploy key");
  assert.equal(cred?.remoteUrl, GITEA_MANAGED_APP.git_remote_url);
  assert.match(cred!.privateKeyPem, /BEGIN OPENSSH PRIVATE KEY/);
});

// ── agent-actor git credential (方案 A) ───────────────────────────────────
//
// The daemon holds its own cloud account and so never resolves to a member
// actor. Without this path the shim behind `core.sshCommand` gets a 404 and
// the agent's `git push` fails — which is the bug these tests exist for.

test("apps: an agent actor in the app's team gets a deploy key", async () => {
  let title = "";
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, t: string) => { title = t; return { id: 7 }; },
  });
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [GITEA_MANAGED_APP] },
      actorRow: { id: "agent-actor-1", actor_type: "agent" },
    }),
    { gitea },
  );
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.remoteUrl, GITEA_MANAGED_APP.git_remote_url);
  assert.match(cred!.privateKeyPem, /BEGIN OPENSSH PRIVATE KEY/);
  assert.ok(
    title.startsWith("jit-agent-actor-1-"),
    `key title must name the agent actor, got ${title}`,
  );
});

test("apps: the agent path reads past RLS for a personal app", async () => {
  // `apps.visibility` defaults to `personal`, which `apps_select_if_visible`
  // hides from every actor but the creator — including the daemon on the very
  // machine the app is checked out on. Without the service-role re-read the
  // agent path 404s on exactly the apps it is needed for.
  const personal = { ...GITEA_MANAGED_APP, visibility: "personal" };
  const invisible = appsSupabase({
    seed: { apps: [] },
    actorRow: { id: "agent-actor-1", actor_type: "agent" },
  });
  const admin = appsSupabase({ seed: { apps: [personal] } });
  const repo = appsRepo(invisible, { createServiceRoleClient: () => admin });
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.remoteUrl, personal.git_remote_url);
});

test("apps: a view-only member is answered read-only, not handed the agent path", async () => {
  // The agent path issues write keys. A member's own grant decides for them.
  const issued: Array<{ title: string; opts: unknown }> = [];
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, title: string, _key: string, opts: unknown) => {
      issued.push({ title, opts });
      return { id: 6 };
    },
  });
  const repo = appAccessRepo("view", "member-other", { gitea });
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.readOnly, true);
  assert.equal(issued.length, 1);
  assert.deepEqual(issued[0].opts, { readOnly: true });
  assert.ok(issued[0].title.startsWith("jit-member-other-"), `titled for the member, got ${issued[0].title}`);
});

test("apps: a read grant does not leave an agent with less than an ungranted agent", async () => {
  // The team-scoped agent path below still issues write keys (phase 1 leaves it
  // alone). Narrowing a granted agent to read-only would invert the two.
  const issued: unknown[] = [];
  const gitea = fakeGitea({
    createDeployKey: async (_appId: string, _title: string, _key: string, opts: unknown) => {
      issued.push(opts);
      return { id: 9 };
    },
  });
  const repo = appsRepo(
    appsSupabase({
      seed: {
        apps: [GITEA_MANAGED_APP],
        app_member_access: [{
          app_id: "app-1",
          member_id: "agent-actor-1",
          permission_level: "read",
          granted_by_member_id: "actor-app-1",
          created_at: "2026-11-16T00:00:00.000Z",
        }],
      },
      actorRow: { id: "agent-actor-1", actor_type: "agent" },
    }),
    { gitea },
  );
  const cred = await repo.getAppGitCredential("app-1");
  assert.equal(cred?.readOnly, false);
  assert.equal(issued.length, 1);
  assert.notDeepEqual(issued[0], { readOnly: true });
});

test("apps: an agent actor from another team gets nothing", async () => {
  const gitea = fakeGitea({
    createDeployKey: async () => { throw new Error("must not be called"); },
  });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] }, actorRow: null }),
    { gitea },
  );
  assert.equal(await repo.getAppGitCredential("app-1"), null);
});

test("apps: the agent path still refuses an imported app", async () => {
  const gitea = fakeGitea({
    createDeployKey: async () => { throw new Error("must not be called"); },
  });
  const imported = { ...GITEA_MANAGED_APP, git_auth_kind: null };
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [imported] },
      actorRow: { id: "agent-actor-1", actor_type: "agent" },
    }),
    { gitea },
  );
  assert.equal(await repo.getAppGitCredential("app-1"), null);
});

test("apps: revoking returns the key when it belongs to the caller", async () => {
  const now = Date.now();
  const deleted: number[] = [];
  const gitea = fakeGitea({
    listDeployKeys: async () => [{ id: 7, title: `jit-actor-app-1-${now}-aaaa` }],
    deleteDeployKey: async (_appId: string, id: number) => { deleted.push(id); },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] } }), { gitea });
  assert.deepEqual(await repo.revokeAppGitCredential("app-1", 7), { revoked: true });
  assert.deepEqual(deleted, [7]);
});

test("apps: an agent actor can return the key it was issued", async () => {
  const now = Date.now();
  const deleted: number[] = [];
  const gitea = fakeGitea({
    listDeployKeys: async () => [{ id: 8, title: `jit-agent-actor-1-${now}-bbbb` }],
    deleteDeployKey: async (_appId: string, id: number) => { deleted.push(id); },
  });
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [GITEA_MANAGED_APP] },
      actorRow: { id: "agent-actor-1", actor_type: "agent" },
    }),
    { gitea },
  );
  assert.deepEqual(await repo.revokeAppGitCredential("app-1", 8), { revoked: true });
  assert.deepEqual(deleted, [8]);
});

test("apps: revoking is refused to a caller with no access", async () => {
  const gitea = fakeGitea({
    deleteDeployKey: async () => { throw new Error("must not be called"); },
  });
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] }, actorRow: null }),
    { gitea },
  );
  assert.equal(await repo.revokeAppGitCredential("app-1", 7), null);
});

test("apps: revoking never touches another actor's key", async () => {
  const now = Date.now();
  const deleted: number[] = [];
  const gitea = fakeGitea({
    listDeployKeys: async () => [{ id: 9, title: `jit-someone-else-${now}-cccc` }],
    deleteDeployKey: async (_appId: string, id: number) => { deleted.push(id); },
  });
  const repo = appsRepo(appsSupabase({ seed: { apps: [GITEA_MANAGED_APP] } }), { gitea });
  assert.deepEqual(await repo.revokeAppGitCredential("app-1", 9), { revoked: false });
  assert.deepEqual(deleted, [], "a live key of another actor's is left alone");
});

test("apps: a local checkout creates no repo and lands ready", async () => {
  // Option 1 of the create flow: the user pointed us at a git directory that
  // already exists. Provisioning anything would be wrong twice over — there is
  // no repo of ours to make, and `pending` would send the desktop down the seed
  // path, which writes the starter template over their files.
  const gitea = fakeGitea({
    createAppRepo: async () => { throw new Error("must not be called"); },
  });
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls }), { gitea });
  const app = await repo.createApp({
    teamId: "team-1",
    name: "My Repo",
    type: "imported",
    visibility: "team",
    localOnly: true,
  });
  const insert = calls.find((c) => c.table === "apps" && c.op === "insert");
  assert.equal(insert?.row.provision_status, "ready");
  assert.equal(insert?.row.git_remote_url, null);
  assert.equal(app.type, "imported");
});

test("apps: a local checkout does not need Gitea configured at all", async () => {
  const repo = appsRepo(appsSupabase(), { gitea: null, giteaUnavailableReason: "GITEA_URL is empty" });
  const app = await repo.createApp({
    teamId: "team-1",
    name: "My Repo",
    type: "imported",
    localOnly: true,
  });
  assert.ok(app.id);
});

test("apps: createApp inserts a pending app when importing an external repo", async () => {
  // External import skips Gitea — the desktop seeds from the supplied remote.
  const repo = appsRepo(appsSupabase({}));
  const app = await repo.createApp({
    teamId: "team-1",
    name: "My App",
    type: "slides",
    visibility: "personal",
    gitRemoteUrl: "https://github.com/owner/repo.git",
  });
  assert.equal(app.provisionStatus, "pending");
});

test("apps: createApp grants write to the agents the caller picked", async () => {
  const calls: any[] = [];
  const agentActor = { id: "agent-7", team_id: "team-1", actor_type: "agent", user_id: "daemon-7" };
  const unclaimed = { id: "agent-8", team_id: "team-1", actor_type: "agent", user_id: null };
  const supabase = appsSupabase({ calls, seed: { actors: [agentActor, unclaimed] } });
  const repo = appsRepo(supabase, { createServiceRoleClient: () => supabase.serviceRole() });
  const app = await repo.createApp({
    teamId: "team-1",
    name: "Granted App",
    type: "slides",
    visibility: "personal",
    gitRemoteUrl: "https://github.com/owner/repo.git",
    grantActorIds: ["agent-7", "agent-8"],
  });
  assert.equal(app.provisionStatus, "pending");
  const upserts = calls.filter((c) => c.table === "app_member_access" && c.op === "upsert");
  // The connected agent is granted; the one with no account is skipped, and
  // its refusal does not undo the app.
  assert.deepEqual(upserts.map((c) => [c.row.member_id, c.row.permission_level]), [["agent-7", "write"]]);
});

test("apps: an app an agent creates is granted admin to the agent's owner", async () => {
  // `amuxd app create` runs as the daemon's agent account; delegation only
  // runs owner → agent, so without this grant the owner could not see it (#1885).
  const calls: any[] = [];
  const agentActor = { id: "agent-7", team_id: "team-1", actor_type: "agent", user_id: "daemon-7" };
  const owner = { id: "member-1", team_id: "team-1", actor_type: "member", user_id: "owner-1" };
  const supabase = appsSupabase({
    calls,
    actorRow: agentActor,
    seed: {
      actors: [agentActor, owner],
      agents: [{ id: "agent-7", owner_member_id: "member-1", status: "active" }],
    },
  });
  const repo = appsRepo(supabase, { createServiceRoleClient: () => supabase.serviceRole() });
  await repo.createApp({
    teamId: "team-1",
    name: "Agent App",
    type: "slides",
    gitRemoteUrl: "https://github.com/owner/repo.git",
  });
  const upserts = calls.filter((c) => c.table === "app_member_access" && c.op === "upsert");
  assert.deepEqual(upserts.map((c) => [c.row.member_id, c.row.permission_level]), [["member-1", "admin"]]);
});

test("apps: an app a member creates grants nobody else", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    calls,
    seed: { agents: [{ id: "agent-7", owner_member_id: "actor-app-1", status: "active" }] },
  });
  const repo = appsRepo(supabase, { createServiceRoleClient: () => supabase.serviceRole() });
  await repo.createApp({
    teamId: "team-1",
    name: "Member App",
    type: "slides",
    gitRemoteUrl: "https://github.com/owner/repo.git",
  });
  assert.deepEqual(calls.filter((c) => c.table === "app_member_access" && c.op === "upsert"), []);
});

test("apps: updateApp returns null when no row updated (RLS non-creator)", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }));
  const result = await repo.updateApp("app-1", { name: "New" });
  assert.equal(result, null);
});

test("apps: updateApp maps the updated row", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] } }));
  const result = await repo.updateApp("app-1", { name: "Renamed", visibility: "personal" });
  assert.equal(result?.name, "Renamed");
  assert.equal(result?.visibility, "personal");
});

test("apps: updateApp advances provisionStatus through a legal transition", async () => {
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "repo_created" }] },
  }));
  const result = await repo.updateApp("app-1", { provisionStatus: "seeding" });
  assert.equal(result?.provisionStatus, "seeding");
});

test("apps: updateApp stores the client's reason with provisionStatus error", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "repo_created" }] },
    calls,
  }));
  await repo.updateApp("app-1", { provisionStatus: "error", provisionError: "  git: command not found  " });
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal(upd.at(-1).row.provision_status, "error");
  assert.equal(upd.at(-1).row.provision_error, "git: command not found");
});

test("apps: a client error with no reason still says something", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "pending" }] },
    calls,
  }));
  await repo.updateApp("app-1", { provisionStatus: "error" });
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal(upd.at(-1).row.provision_error, CLIENT_PROVISION_ERROR_FALLBACK);
});

test("apps: a reseed that reaches ready clears the old seed failure", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "error", provision_error: "git: command not found" }] },
    calls,
  }));
  await repo.updateApp("app-1", { provisionStatus: "ready" });
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal(upd.at(-1).row.provision_error, null);
});

test("apps: provisionError is ignored unless the status is error", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "pending" }] },
    calls,
  }));
  await repo.updateApp("app-1", { provisionStatus: "ready", provisionError: "stale" });
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal("provision_error" in upd.at(-1).row, false);
});

test("apps: updateApp rejects an illegal provisionStatus jump", async () => {
  const repo = appsRepo(appsSupabase({
    seed: { apps: [{ ...APP_ROW, provision_status: "pending" }] },
  }));
  // pending -> ready is the normal seed writeback; putting a row BACK into a
  // provisioning state is what clients may never do.
  await assert.rejects(
    () => repo.updateApp("app-1", { provisionStatus: "repo_created" }),
    (err: any) => err?.code === "invalid_status_transition" && err?.statusCode === 400,
  );
});

test("apps: updateApp writes a new type and persists it", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, type: "data_app" }] }, calls }));

  const result = await repo.updateApp("app-1", { type: "static_web" });
  assert.equal(result?.type, "static_web");
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].row.type, "static_web");
  // Nothing about the deploy moves on a PATCH — that is finalize's job.
  assert.equal("deployed_type" in upd[0].row, false);
  assert.equal((await repo.getApp("app-1"))?.type, "static_web");
});

test("apps: a type change on a live app is pending until the next deploy", async () => {
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [{ ...APP_ROW, type: "static_web", fc_status: "live", deployed_type: "static_web" }] },
    }),
  );
  assert.equal((await repo.getApp("app-1"))?.typePendingRedeploy, false);

  const switched = await repo.updateApp("app-1", { type: "data_app" });
  assert.equal(switched?.type, "data_app");
  assert.equal(switched?.typePendingRedeploy, true);

  // Switching back to what is running clears it without a deploy.
  const back = await repo.updateApp("app-1", { type: "static_web" });
  assert.equal(back?.typePendingRedeploy, false);
});

test("apps: updateApp refuses a type outside the four it may be set to", async () => {
  // `fullstack_tanstack_postgres` is still READ on old rows, but nobody may
  // write it again — `data_app` is the same thing.
  for (const bad of ["fullstack_tanstack_postgres", "tanstack", "", " data_app", "DATA_APP", null, 3, ["slides"]]) {
    const calls: any[] = [];
    const repo = appsRepo(appsSupabase({ seed: { apps: [APP_ROW] }, calls }));
    await assert.rejects(
      () => repo.updateApp("app-1", { type: bad as any }),
      (err: any) =>
        err?.statusCode === 400 &&
        err?.code === "validation_failed" &&
        /static_web, slides, data_app, imported/.test(err?.message ?? ""),
      `type ${JSON.stringify(bad)} must be refused`,
    );
    assert.deepEqual(
      calls.filter((c) => c.table === "apps" && c.op === "update"),
      [],
      `a refused type ${JSON.stringify(bad)} writes nothing`,
    );
  }
});

test("apps: a refused type is caught before the auth-mode change runs", async () => {
  // applyAuthModeChange writes and deletes secrets with a service-role client.
  // A PATCH that is going to be a 400 must not have done that first.
  let serviceRoleUsed = false;
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, auth_mode: "none" }] } }),
    {
      createServiceRoleClient: () => {
        serviceRoleUsed = true;
        return appsSupabase({ seed: { apps: [APP_ROW] } });
      },
    },
  );
  await assert.rejects(
    () => repo.updateApp("app-1", { authMode: "platform", type: "bogus" }),
    (err: any) => err?.code === "validation_failed" && err?.statusCode === 400,
  );
  assert.equal(serviceRoleUsed, false);
});

test("apps: a visible app's non-admin type change is a 403 and writes nothing", async () => {
  const cases: Array<[string, any]> = [
    // Grantees below admin can see the app — the gate, not RLS, stops them.
    ["view grantee", { level: "view" }],
    ["prompt grantee", { level: "prompt" }],
    // A teammate with no grant at all on a team-visible app.
    ["teammate without a grant", { level: null }],
  ];
  for (const [label, { level }] of cases) {
    const calls: any[] = [];
    const adminCalls: any[] = [];
    const app = { ...GITEA_MANAGED_APP, type: "data_app", visibility: "team" };
    const access = level
      ? [{ app_id: "app-1", member_id: "member-other", permission_level: level, granted_by_member_id: "actor-app-1" }]
      : [];
    const repo = appsRepo(
      appsSupabase({ seed: { apps: [app], app_member_access: access }, actorRow: { id: "member-other" }, calls }),
      { createServiceRoleClient: () => appsSupabase({ seed: { apps: [app] }, calls: adminCalls }) },
    );
    for (const type of ["static_web", "bogus"]) {
      await assert.rejects(() => repo.updateApp("app-1", { type }), {
        statusCode: 403, code: "app_admin_required",
      }, label);
    }
    assert.deepEqual(calls.filter((c) => c.table === "apps" && c.op === "update"), [], `${label}: no write`);
    assert.deepEqual(adminCalls, [], `${label}: service role never touched`);
    assert.equal((await repo.getApp("app-1"))?.type, "data_app", `${label}: row unchanged`);
  }
});

test("apps: an admin grantee who is not the creator can change the type", async () => {
  const app = { ...GITEA_MANAGED_APP, type: "static_web" };
  const access = [{ app_id: "app-1", member_id: "admin-member", permission_level: "admin", granted_by_member_id: "actor-app-1" }];
  const adminCalls: any[] = [];
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [app], app_member_access: access }, actorRow: { id: "admin-member" } }),
    // apps_update_if_creator is creator-only, so the write has to go through
    // the service role or it matches zero rows and 404s despite being allowed.
    { createServiceRoleClient: () => appsSupabase({ seed: { apps: [app] }, calls: adminCalls }) },
  );
  const result = await repo.updateApp("app-1", { type: "slides" });
  assert.equal(result?.type, "slides");
  const upd = adminCalls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].row.type, "slides");
});

test("apps: a type-only PATCH tolerates a stale provisionStatus riding along", async () => {
  // Same allowance name and visibility already had: a settings edit that
  // echoes back an old provisionStatus is still a settings edit. Refusing it
  // would fail the type change over a field the caller did not mean to move.
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, type: "data_app", provision_status: "ready" }] }, calls }),
  );
  const result = await repo.updateApp("app-1", { type: "slides", provisionStatus: "pending" });
  assert.equal(result?.type, "slides");
  assert.equal(result?.provisionStatus, "ready", "the illegal transition is still not applied");
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update");
  assert.equal("provision_status" in upd[0].row, false);

  // And a legal one alongside is applied as before.
  const legal = await repo.updateApp("app-1", { type: "static_web", provisionStatus: "error" });
  assert.equal(legal?.type, "static_web");
  assert.equal(legal?.provisionStatus, "error");
});

const APP_SHA = "abc1234";
const APP_DECLARATION = {
  build: { kind: "node", output: ".output" },
  start: {
    fcRuntime: "custom.debian10",
    command: ["/opt/nodejs20/bin/node"],
    args: ["server/index.mjs"],
    port: 9000,
    layers: ["Nodejs20:3"],
  },
};
const APP_REVISION = `sha256:${"a".repeat(64)}`;
const APP_PREFLIGHT_TOKEN = preflightAppDeploy("app-1", APP_REVISION, APP_DECLARATION, null,
  { region: "cn-hangzhou", capabilities: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" } as any], catalogComplete: true }).token;
const APP_DEPLOY = { gitCommitSha: APP_SHA, revision: APP_REVISION, declaration: APP_DECLARATION, preflightToken: APP_PREFLIGHT_TOKEN };
const APP_GIT_SHA = "b".repeat(40);
const APP_GIT_TOKEN = preflightAppDeploy("app-1", APP_GIT_SHA, APP_DECLARATION, null,
  { region: "cn-hangzhou", capabilities: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" } as any], catalogComplete: true }).token;
const APP_GIT_DEPLOY = { gitCommitSha: APP_GIT_SHA, revision: APP_GIT_SHA, declaration: APP_DECLARATION, preflightToken: APP_GIT_TOKEN };
Object.assign(APP_ROW, { start_spec: null, deploy_token: APP_PREFLIGHT_TOKEN });
test("copied app requires explicit admin confirmation before provider work", async () => {
  const calls: any[] = [];
  const db = appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready", copy_deployment_pending: true }] } });
  let escalations = 0;
  let stillAuthorized = true;
  const admin = db.serviceRole();
  const rpc = admin.rpc;
  admin.rpc = async (name: string, args: any) => {
    if (name !== "confirm_app_copy_deployment") return rpc(name, args);
    assert.deepEqual(args, { p_app: "app-1", p_user: "user-app-1" });
    if (!stillAuthorized) return { data: false, error: null };
    await admin.from("apps").update({ copy_deployment_pending: false }).eq("id", "app-1");
    return { data: true, error: null };
  };
  const repo = appsRepo(db, { createServiceRoleClient: () => { escalations++; return admin; } });
  const blocked = (e: any) => e.statusCode === 409 && e.code === "app_copy_setup_required";
  assert.equal((await repo.getApp("app-1"))?.copyDeploymentPending, true);
  assert.equal(escalations, 1); // The restricted setup preview.
  escalations = 0;
  await assert.rejects(() => repo.preflightAppDeploy("app-1", APP_DEPLOY), blocked);
  await assert.rejects(() => repo.deployApp("app-1", APP_DEPLOY), blocked);
  assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
  assert.equal(escalations, 0);
  assert.equal((await repo.updateApp("app-1", { copyDeploymentConfirmed: true }))?.copyDeploymentPending, undefined);
  assert.equal(escalations, 1);
  // A grant can be revoked between the caller-scoped check and the privileged RPC.
  stillAuthorized = false;
  assert.equal(await repo.updateApp("app-1", { copyDeploymentConfirmed: true }), null);
  assert.equal((await repo.getApp("app-1"))?.copyDeploymentPending, undefined);
});

test("copy deployment confirmation keeps ordinary edits and unauthorized users from clearing the guard", async () => {
  const app = { ...APP_ROW, copy_deployment_pending: true };
  const db = appsSupabase({ seed: { apps: [app] } });
  const repo = appsRepo(db);
  await assert.rejects(() => repo.updateApp("app-1", { copyDeploymentConfirmed: true, name: "Other" }),
    (error: any) => error.code === "validation_failed");
  await assert.rejects(() => repo.updateApp("app-1", { copyDeploymentConfirmed: false }),
    (error: any) => error.code === "validation_failed");
  assert.equal((await repo.getApp("app-1"))?.copyDeploymentPending, true);
  let escalations = 0;
  const outsider = appsRepo(appsSupabase({ seed: { apps: [] }, actorRow: { id: "member-other" } }), {
    createServiceRoleClient: () => { escalations++; return db.serviceRole(); },
  });
  assert.equal(await outsider.updateApp("app-1", { copyDeploymentConfirmed: true }), null);
  const viewer = appsRepo(appsSupabase({
    seed: { apps: [app], app_member_access: [{ app_id: "app-1", member_id: "viewer", permission_level: "view" }] },
    actorRow: { id: "viewer" },
  }), { createServiceRoleClient: () => { escalations++; return db.serviceRole(); } });
  const denied = { statusCode: 403, code: "app_admin_required" };
  await assert.rejects(() => viewer.updateApp("app-1", { copyDeploymentConfirmed: true }), denied);
  await assert.rejects(() => viewer.preflightAppDeploy("app-1", APP_DEPLOY), denied);
  await assert.rejects(() => viewer.deployApp("app-1", APP_DEPLOY), denied);
  assert.equal(escalations, 0);
});

test("preflight cannot overwrite an active deploy token", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready", fc_status: "awaiting_build", deploy_started_at: new Date().toISOString(), deploy_token: "active-token" }] } }));
  await assert.rejects(() => repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION }), (e: any) => e.code === "deploy_in_progress");
  assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
});

test("repeated preflight preserves an approved token and rejects a different proposal", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready", deploy_token: APP_PREFLIGHT_TOKEN }] } }), {
    readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
  });
  const same = await repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION });
  assert.equal(same?.token, APP_PREFLIGHT_TOKEN);
  await assert.rejects(() => repo.preflightAppDeploy("app-1", { revision: `sha256:${"b".repeat(64)}`, declaration: APP_DECLARATION }),
    (e: any) => e.code === "preflight_in_progress");
  assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
});

test("deploy_error write is conditional on the attempt token, status and start time", async () => {
  const calls: any[] = [];
  const db = appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, fc_status: "awaiting_build", deploy_token: APP_PREFLIGHT_TOKEN, deploy_started_at: "2026-10-18T00:00:00Z" }] } });
  await appsRepo(db).updateApp("app-1", { fcStatus: "deploy_error", deployToken: APP_PREFLIGHT_TOKEN, deployError: "build failed" });
  const filters = calls.filter(c => c.table === "apps" && c.op === "update.eq");
  assert.ok(filters.some(c => c.column === "deploy_token" && c.value === APP_PREFLIGHT_TOKEN));
  assert.ok(filters.some(c => c.column === "fc_status" && c.value === "awaiting_build"));
  assert.ok(filters.some(c => c.column === "deploy_started_at" && c.value === "2026-10-18T00:00:00Z"));
});

test("deploy_error rejects a stale or missing attempt token", async () => {
  for (const token of ["stale-token", undefined]) {
    const db = appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_status: "awaiting_build", deploy_token: APP_PREFLIGHT_TOKEN }] } });
    await assert.rejects(() => appsRepo(db).updateApp("app-1", { fcStatus: "deploy_error", deployToken: token }), (e: any) => e.code === "deploy_token_mismatch");
    assert.equal((await db.from("apps").select("*").eq("id", "app-1").maybeSingle()).data.deploy_token, APP_PREFLIGHT_TOKEN);
  }
});

test("a late build failure cannot overwrite a concurrent finalize or newer token", async () => {
  for (const change of [{ fc_status: "deploying" }, { deploy_token: "new-attempt" }]) {
    const app = { ...APP_ROW, fc_status: "awaiting_build", deploy_token: APP_PREFLIGHT_TOKEN };
    const db = appsSupabase({ seed: { apps: [app] } });
    const from = db.from.bind(db);
    db.from = (table: string) => {
      const builder = from(table);
      if (table === "apps") {
        const update = builder.update.bind(builder);
        builder.update = (row: unknown) => {
          update(row);
          const maybeSingle = builder.maybeSingle.bind(builder);
          builder.maybeSingle = () => { Object.assign(app, change); return maybeSingle(); };
          return builder;
        };
      }
      return builder;
    };
    await assert.rejects(() => appsRepo(db).updateApp("app-1", { fcStatus: "deploy_error", deployToken: APP_PREFLIGHT_TOKEN }), (e: any) => e.code === "deploy_token_mismatch");
    assert.equal(app.fc_status, change.fc_status ?? "awaiting_build");
    assert.equal(app.deploy_token, change.deploy_token ?? APP_PREFLIGHT_TOKEN);
  }
});

// Reversed from #1726 ("stale age alone cannot release them") after Belayo
// 2026-11-25, where a finalize hung for hours and only hand-written SQL could
// free the app. A deploy's unknown outcome is resolved by deploying again;
// undeploy keeps its fence. See app-deploy-reclaim.ts.
test("a provider deployment abandoned in deploying is reclaimed by a new preflight", async () => {
  const app = { ...APP_ROW, provision_status: "ready", fc_status: "deploying", deploy_token: APP_PREFLIGHT_TOKEN, deploy_started_at: "2020-01-01T00:00:00Z" };
  const db = appsSupabase({ seed: { apps: [app] } });
  const { data: operation } = await db.rpc("begin_app_lifecycle", { p_app_id: "app-1", p_kind: "deploy", p_token: APP_PREFLIGHT_TOKEN });
  operation.in_flight = true;
  operation.updated_at = "2020-01-01T00:05:00Z";
  // Past the reclaim, preflight goes on to runtime checks this fixture does
  // not model; what matters is that it is no longer refused as in progress.
  await appsRepo(db).preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION })
    .catch((e: any) => assert.ok(!["lifecycle_conflict", "deploy_in_progress"].includes(e.code), e.code));
  // The fixture replaces rows on update, so read them back.
  const op = (await db.from("app_lifecycle_operations").select("*").eq("id", operation.id).maybeSingle()).data;
  assert.equal(op.status, "succeeded");
  assert.equal(op.in_flight, false);
  assert.match(op.error, /^reclaimed:/);
  const row = (await db.from("apps").select("*").eq("id", "app-1").maybeSingle()).data;
  assert.equal(row.fc_status, "deploy_error");
  assert.match(row.provision_error, /stopped responding while finalizing/);
});

test("a finalize that took over recently is not reclaimed, however old the deploy", async () => {
  const calls: any[] = [];
  const app = { ...APP_ROW, provision_status: "ready", fc_status: "deploying", deploy_token: APP_PREFLIGHT_TOKEN, deploy_started_at: "2020-01-01T00:00:00Z" };
  const db = appsSupabase({ calls, seed: { apps: [app] } });
  const { data: operation } = await db.rpc("begin_app_lifecycle", { p_app_id: "app-1", p_kind: "deploy", p_token: APP_PREFLIGHT_TOKEN });
  operation.in_flight = true;
  operation.updated_at = new Date().toISOString();
  await assert.rejects(() => appsRepo(db).preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION }), (e: any) => e.code === "deploy_in_progress");
  assert.equal(operation.status, "pending");
  assert.equal(app.fc_status, "deploying");
  assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
});

test("deploy_error preserves a provider timeout lifecycle fence", async () => {
  const db = appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_status: "awaiting_build", deploy_token: APP_PREFLIGHT_TOKEN, deploy_started_at: null }] } });
  const { data: operation } = await db.rpc("begin_app_lifecycle", { p_app_id: "app-1", p_kind: "deploy", p_token: APP_PREFLIGHT_TOKEN });
  operation.in_flight = true;
  await assert.rejects(() => appsRepo(db).updateApp("app-1", { fcStatus: "deploy_error", deployToken: APP_PREFLIGHT_TOKEN }), (e: any) => e.code === "lifecycle_conflict");
  assert.equal(operation.status, "pending");
});

test("preflight cancellation delegates the matching token to the atomic database operation", async () => {
  const db = appsSupabase({ seed: { apps: [APP_ROW] } });
  let seen: unknown;
  const realRpc = db.rpc.bind(db);
  db.rpc = async (name, args) => {
    if (name === "caller_app_access") return realRpc(name, args);
    seen = { name, args };
    return { data: true, error: null };
  };
  assert.deepEqual(await appsRepo(db).cancelAppDeployPreflight("app-1", { deployToken: APP_PREFLIGHT_TOKEN }), { cancelled: true });
  assert.deepEqual(seen, { name: "cancel_app_deploy_preflight", args: { p_app_id: "app-1", p_token: APP_PREFLIGHT_TOKEN } });
});

test("preflight cancellation and deploy_error require admin", async () => {
  const calls: any[] = [];
  const db = appsSupabase({ calls, actorRow: { id: "viewer" }, seed: { apps: [{ ...APP_ROW, deploy_token: APP_PREFLIGHT_TOKEN }], app_member_access: [{ app_id: "app-1", member_id: "viewer", permission_level: "view" }] } });
  const repo = appsRepo(db);
  const denial = { statusCode: 403, code: "app_admin_required" };
  await assert.rejects(() => repo.cancelAppDeployPreflight("app-1", { deployToken: APP_PREFLIGHT_TOKEN }), denial);
  await assert.rejects(() => repo.updateApp("app-1", { fcStatus: "deploy_error", deployToken: APP_PREFLIGHT_TOKEN }), denial);
  assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
});

test("a tampered preflight token cannot mint an upload handle", async () => {
  let minted = 0;
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
    startDeploy: async () => { minted++; throw new Error("must not mint"); },
  });
  await assert.rejects(() => repo.deployApp("app-1", { ...APP_DEPLOY, preflightToken: APP_PREFLIGHT_TOKEN + "x" }),
    (e: any) => e.code === "preflight_mismatch");
  assert.equal(minted, 0);
});

test("rejected preflight preserves the live app and never mints a handle", async () => {
  for (const [name, declaration, migrationIntent, providerArgs, expected] of [
    ["migration", { ...APP_DECLARATION, start: { ...APP_DECLARATION.start, fcRuntime: "custom.debian11" } }, false, APP_DECLARATION.start.args, "runtime_migration_required"],
    ["unsupported layer", { ...APP_DECLARATION, start: { ...APP_DECLARATION.start, layers: ["Unknown99:1"] } }, true, APP_DECLARATION.start.args, "unsupported_layer"],
    ["provider drift", APP_DECLARATION, false, ["different.js"], "live_state_drift"],
  ] as const) {
    let minted = 0;
    const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready", fc_status: "live",
      fc_endpoint: "https://still-live.example", fc_function_name: "live-fn", start_spec: APP_DECLARATION.start }] } }), {
      startDeploy: async () => { minted++; throw new Error("must not mint"); },
      readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { officialLayers: { complete: true } } }),
      readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: {
        command: APP_DECLARATION.start.command, args: providerArgs, port: APP_DECLARATION.start.port },
        layers: ["acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3"] }),
    });
    await assert.rejects(() => repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration, migrationIntent }),
      (e: any) => e.code === expected, name);
    assert.equal((await repo.getApp("app-1"))?.fcStatus, "live", name);
    assert.equal(minted, 0, name);
  }
});
const appFinalize = (deployToken: string) => ({
  gitCommitSha: APP_SHA,
  revision: APP_REVISION,
  deployToken,
  declaration: APP_DECLARATION,
});

test("apps: deployApp method is present", async () => {
  const repo = appsRepo(appsSupabase({}));
  assert.equal(typeof repo.deployApp, "function");
});

test("apps: deployApp returns null when RLS hides the app", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }), {
    startDeploy: async () => { throw new Error("should not be called"); },
  });
  assert.equal(await repo.deployApp("app-1", APP_DEPLOY), null);
});

test("apps: deployApp rejects 409 when app not ready", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "seeding" }] } }),
    { startDeploy: async () => { throw new Error("should not be called"); } },
  );
  await assert.rejects(
    () => repo.deployApp("app-1", APP_DEPLOY),
    (err: any) => err?.code === "app_not_ready" && err?.statusCode === 409,
  );
});

test("apps: deployApp rejects 503 when startDeploy dep missing", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }),
  );
  await assert.rejects(
    () => repo.deployApp("app-1", APP_DEPLOY),
    (err: any) => err?.code === "deploy_unavailable" && err?.statusCode === 503,
  );
});

test("apps: the 503 names the missing configuration when one is given", async () => {
  // Without this the user's toast — and apps.provision_error — read only
  // "deploy provisioning not configured", which named none of the five
  // variables that can cause it and took an SSH session to decode.
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }),
    { deployUnavailableReason: "APPS_ACCESS_KEY_ID is set but APPS_OSS_BUCKET is empty" },
  );
  await assert.rejects(
    () => repo.deployApp("app-1", APP_DEPLOY),
    (err: any) =>
      err?.code === "deploy_unavailable" &&
      err?.statusCode === 503 &&
      /APPS_OSS_BUCKET/.test(err?.message ?? ""),
  );
});

test("apps: deployment mutations explain missing admin only on a visible app", async () => {
  const calls = (repo: ReturnType<typeof appsRepo>) => [
    ["preflight", () => repo.preflightAppDeploy("app-1", APP_DEPLOY)],
    ["cancel", () => repo.cancelAppDeployPreflight("app-1", { deployToken: APP_PREFLIGHT_TOKEN })],
    ["deploy", () => repo.deployApp("app-1", APP_DEPLOY)],
    ["finalize", () => repo.finalizeDeploy("app-1", appFinalize(APP_PREFLIGHT_TOKEN))],
  ] as const;
  const reader = appAccessRepo("prompt", "prompt-member", {
    createServiceRoleClient: () => { throw new Error("denied calls must not take a service-role client"); },
  });
  const hidden = appsRepo(appsSupabase({ seed: { apps: [] } }));
  for (const [phase, call] of calls(reader)) {
    await assert.rejects(call, {
      statusCode: 403,
      code: "app_admin_required",
      message: /ask an app admin/i,
    }, phase);
  }
  for (const [phase, call] of calls(hidden)) {
    assert.equal(await call(), null, phase);
  }
});

test("apps: deployApp succeeds for admin member who is not creator", async () => {
  const repo = appAccessRepo("admin", "admin-member", {
    gitea: fakeGitea({ getRepoHead: async () => ({ sha: APP_GIT_SHA, branch: "main" }) }),
    startDeploy: async ({ appId }: any) => {
      assert.equal(appId, "app-1");
      return {
        fcFunctionName: "app-my-app",
        fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/build.zip",
        presignedPut: "https://oss/put?sig=x",
      };
    },
  });
  const result = await repo.deployApp("app-1", APP_GIT_DEPLOY);
  assert.equal(result?.fcStatus, "awaiting_build");
  assert.equal(result?.ossObjectName, "apps/app-1/build.zip");
});

test("apps: deployApp on ready app returns awaiting_build + ossObjectName", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }),
    {
      // startDeploy only mints the upload handle now — the schema (and hence
      // the slug) is provisioned at finalize, once the code object exists.
      startDeploy: async ({ appId }: any) => {
        assert.equal(appId, "app-1");
        return {
          fcFunctionName: "app-my-app",
          fcRegion: "cn-hangzhou",
          ossObjectName: "apps/app-1/build.zip",
          presignedPut: "https://oss/put?sig=x",
        };
      },
    },
  );
  const result = await repo.deployApp("app-1", APP_DEPLOY);
  assert.equal(result.fcStatus, "awaiting_build");
  assert.equal(result.fcFunctionName, "app-my-app");
  assert.equal(result.fcRegion, "cn-hangzhou");
  assert.equal(result.ossObjectName, "apps/app-1/build.zip");
  assert.equal(result.presignedPut, "https://oss/put?sig=x");
  assert.equal(result.gitCommitSha, APP_SHA);
  assert.equal(result.deployToken, APP_PREFLIGHT_TOKEN);
});

test("deploy handle and runtime discovery use APPS_REGION instead of generic REGION", async () => {
  const previous = { apps: process.env.APPS_REGION, generic: process.env.REGION };
  process.env.APPS_REGION = "cn-shenzhen";
  process.env.REGION = "cn-hangzhou";
  try {
    const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
      startDeploy: async (input: any) => ({
        fcFunctionName: "app-my-app", fcRegion: input.region,
        ossObjectName: "apps/app-1/build.zip", presignedPut: "https://oss/put",
      }),
    });
    const started = await repo.deployApp("app-1", APP_DEPLOY);
    assert.equal(started.fcRegion, "cn-shenzhen");
    assert.equal((await repo.getAppRuntimeInfo("app-1"))?.deploymentContract.region, "cn-shenzhen");
  } finally {
    if (previous.apps === undefined) delete process.env.APPS_REGION; else process.env.APPS_REGION = previous.apps;
    if (previous.generic === undefined) delete process.env.REGION; else process.env.REGION = previous.generic;
  }
});

test("redeploy retains the legacy function name from preflight through finalize", async () => {
  const provider = { runtime: "custom.debian10", command: APP_DECLARATION.start.command,
    args: APP_DECLARATION.start.args, port: APP_DECLARATION.start.port,
    healthCheckPath: null, layers: ["acs:fc:cn-shenzhen:official:layers/Nodejs20/versions/3"], status: null };
  const token = preflightAppDeploy("app-1", APP_REVISION, APP_DECLARATION,
    { runtime: "node", startSpec: APP_DECLARATION.start, provider, drift: false },
    { region: "cn-shenzhen", capabilities: [] }).token;
  let preflightName: string | null = null;
  let finalizedName: string | null = null;
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready", fc_status: "live",
    fc_endpoint: "https://old.fcapp.run", fc_region: "cn-shenzhen", fc_function_name: "legacy-fn",
    start_spec: APP_DECLARATION.start, deploy_token: token }] } }), {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { officialLayers: { complete: true } } }),
    readAppFunction: async (name: string) => { preflightName = name; return { runtime: provider.runtime,
      customRuntimeConfig: { command: provider.command, args: provider.args, port: provider.port }, layers: provider.layers }; },
    startDeploy: async (input: any) => ({ fcFunctionName: input.fcFunctionName ?? "new-slug-name", fcRegion: input.region,
      ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put" }),
    finalizeDeploy: async (input: any) => { finalizedName = input.fcFunctionName; return { fcEndpoint: "https://new.fcapp.run" }; },
  });
  const started = await repo.deployApp("app-1", { ...APP_DEPLOY, preflightToken: token });
  assert.equal(preflightName, "legacy-fn");
  assert.equal(started.fcFunctionName, "legacy-fn");
  await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
  assert.equal(finalizedName, "legacy-fn");
});

test("finalize records the deployed revision in deployed_revision and, until P3.4, git_commit_sha", async () => {
  // P3.3: the platform's own column, written alongside the one an older FC reads.
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
    startDeploy: async (input: any) => ({ fcFunctionName: "fn", fcRegion: input.region,
      ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put" }),
    finalizeDeploy: async () => ({ fcEndpoint: "https://new.fcapp.run" }),
  });
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  const app: any = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
  const live = calls.find((c) => c.table === "apps" && c.op === "update" && c.row.fc_status === "live");
  assert.equal(live?.row.deployed_revision, APP_SHA);
  assert.equal(live?.row.git_commit_sha, APP_SHA);
  assert.equal(app.gitCommitSha, APP_SHA, "the response field reads deployed_revision");
});

test("apps: deployApp wraps startDeploy failure as 502", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }),
    { startDeploy: async () => { throw new Error("fc boom"); } },
  );
  await assert.rejects(
    () => repo.deployApp("app-1", APP_DEPLOY),
    (err: any) => err?.code === "deploy_failed" && err?.statusCode === 502,
  );
});

test("apps: second deploy while awaiting_build returns 409", async () => {
  const sb = appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } });
  const repo = appsRepo(sb, {
    startDeploy: async () => ({
      fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
      ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
    }),
  });
  await repo.deployApp("app-1", APP_DEPLOY);
  await assert.rejects(
    () => repo.deployApp("app-1", APP_DEPLOY),
    (err: any) => err?.code === "deploy_in_progress" && err?.statusCode === 409,
  );
});

test("apps: finalizeDeploy method is present", async () => {
  const repo = appsRepo(appsSupabase({}));
  assert.equal(typeof repo.finalizeDeploy, "function");
});

test("apps: finalizeDeploy returns null when RLS hides the app", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [] } }), {
    finalizeDeploy: async () => { throw new Error("should not be called"); },
  });
  assert.equal(await repo.finalizeDeploy("app-1", appFinalize("tok")), null);
});

test("apps: finalizeDeploy rejects 409 when app has no function", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_function_name: null, fc_status: null, deploy_token: "tok" }] } }),
    { finalizeDeploy: async () => { throw new Error("should not be called"); } },
  );
  await assert.rejects(
    () => repo.finalizeDeploy("app-1", appFinalize("tok")),
    (err: any) => err?.code === "not_deploying" && err?.statusCode === 409,
  );
});

test("apps: finalizeDeploy rejects 409 on illegal fc_status transition", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_function_name: "tc-app-1", fc_status: "live", deploy_token: "tok" }] } }),
    { finalizeDeploy: async () => { throw new Error("should not be called"); } },
  );
  await assert.rejects(
    () => repo.finalizeDeploy("app-1", appFinalize("tok")),
    (err: any) => err?.code === "invalid_deploy_state" && err?.statusCode === 409,
  );
});

test("apps: finalizeDeploy rejects 409 when deployToken mismatches", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_function_name: "tc-app-1", fc_status: "awaiting_build", deploy_token: "good" }] } }),
    { finalizeDeploy: async () => { throw new Error("should not be called"); } },
  );
  await assert.rejects(
    () => repo.finalizeDeploy("app-1", appFinalize("bad")),
    (err: any) => err?.code === "deploy_token_mismatch" && err?.statusCode === 409,
  );
});

test("apps: finalizeDeploy rejects 503 when finalizeDeploy dep missing", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, fc_function_name: "tc-app-1", fc_status: "awaiting_build", deploy_token: "tok" }] } }),
  );
  await assert.rejects(
    () => repo.finalizeDeploy("app-1", appFinalize("tok")),
    (err: any) => err?.code === "deploy_unavailable" && err?.statusCode === 503,
  );
});

test("apps: finalizeDeploy on awaiting_build app returns live + fcEndpoint", async () => {
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] }, calls }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async ({ fcFunctionName, ossObjectName }: any) => {
        assert.equal(fcFunctionName, "tc-app-1");
        assert.equal(ossObjectName, "apps/app-1/code.zip");
        return { fcEndpoint: "https://x.fcapp.run" };
      },
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  const result = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
  assert.equal(result.fcStatus, "live");
  assert.equal(result.fcEndpoint, "https://x.fcapp.run");
  assert.equal(result.gitCommitSha, APP_SHA);
  const liveUpdate = calls.find((c) => c.table === "apps" && c.op === "update" && c.row?.fc_status === "live");
  assert.equal(liveUpdate?.row.runtime, APP_DECLARATION.build.kind);
  assert.deepEqual(liveUpdate?.row.start_spec, APP_DECLARATION.start);
});

test("duplicate finalize claims the token and awaiting_build state only once", async () => {
  const calls: any[] = [];
  let fcWrites = 0;
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] }, calls }), {
    startDeploy: async () => ({ fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put" }),
    finalizeDeploy: async () => { fcWrites++; return { fcEndpoint: "https://x.fcapp.run" }; },
  });
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  const results = await Promise.allSettled([
    repo.finalizeDeploy("app-1", appFinalize(started.deployToken)),
    repo.finalizeDeploy("app-1", appFinalize(started.deployToken)),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(fcWrites, 1);
  assert.ok(calls.some(c => c.table === "apps" && c.op === "update.eq" && c.column === "deploy_token" && c.value === started.deployToken));
});

test("apps: finalizeDeploy deploys to the app's own org and keeps it on the row", async () => {
  // P2.4b: the org is the app's (`apps.org_id`, NOT NULL since
  // 20260924100000), never derived from a team at finalize.
  const calls: any[] = [];
  const seen: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [{ ...APP_ROW, org_id: "org-old", provision_status: "ready" }], teams: [{ id: "team-1", oid: "org-team" }] },
      calls,
    }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async (input: any) => {
        seen.push(input);
        return { fcEndpoint: "https://x.fcapp.run" };
      },
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));

  assert.equal(seen[0].orgId, "org-old", "the app's org, not the team's");
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update" && c.row?.fc_status === "live");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].row.org_id, "org-old", "the org stays stamped on the row");
});

test("apps: finalizeDeploy deploys to the stored org even after teams.oid changes", async () => {
  // The whole point of the column. Re-deriving here would provision a fresh
  // empty schema in tc_org_<new> and take the app live with no data, while the
  // real data sits untouched in tc_org_<old>.
  const seen: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      seed: {
        apps: [{ ...APP_ROW, provision_status: "ready", org_id: "org-old" }],
        teams: [{ id: "team-1", oid: "org-new" }],
      },
    }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async (input: any) => {
        seen.push(input);
        return { fcEndpoint: "https://x.fcapp.run" };
      },
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));

  assert.equal(seen.length, 1);
  assert.equal(seen[0].orgId, "org-old", "provision must target the database the data is already in");
});

test("apps: finalizeDeploy stamps org_id on a static app too", async () => {
  // This used to assert the opposite, and the reason it flipped matters.
  //
  // `org_id` then meant "the org database this app's schema lives in", and
  // static_web has a schema nowhere — claiming one would have been a lie the
  // data browser acted on. It now also carries the app's TENANT, which a
  // static app has like any other: it sits behind the same login wall, and
  // the login page narrows its account picker by exactly this column.
  //
  // Nothing is misled by the stamp, because every data-plane reader gates on
  // the app TYPE before it reads org_id — `appDataTarget` throws
  // `app_has_no_database` above the read, and app-deploy only provisions when
  // `needsDatabase`. The test below this one pins the half that must NOT move.
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      seed: {
        apps: [{ ...APP_ROW, org_id: "org-old", type: "static_web", provision_status: "ready" }],
        teams: [{ id: "team-1", oid: "org-team" }],
      },
      calls,
    }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async () => ({ fcEndpoint: "https://x.fcapp.run" }),
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));

  const upd = calls.filter((c) => c.table === "apps" && c.op === "update" && c.row?.fc_status === "live");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].row.org_id, "org-old", "the tenant is stamped, database or not");
});

test("apps: createApp refuses a team with no org rather than writing a tenantless app", async () => {
  // `apps.org_id` is NOT NULL, so without this the insert would fail on the
  // constraint — a 500 at the moment someone is creating an app, naming
  // neither the cause nor anything they could act on.
  const repo = appsRepo(appsSupabase({ seed: { teams: [] }, actorRow: { id: "actor-app-1" } }));
  await assert.rejects(
    () =>
      repo.createApp({
        teamId: "team-1",
        name: "My App",
        type: "fullstack_tanstack_postgres",
        visibility: "team",
      }),
    (e: any) => e.statusCode === 409 && e.code === "team_has_no_org",
  );
});

test("apps: finalizeDeploy stamps deployed_type with the type it deployed", async () => {
  const calls: any[] = [];
  const seen: any[] = [];
  const provider = { runtime: "custom.debian10", command: APP_DECLARATION.start.command,
    args: APP_DECLARATION.start.args, port: APP_DECLARATION.start.port,
    healthCheckPath: null, layers: ["acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3"], status: null };
  const token = preflightAppDeploy("app-1", APP_REVISION, APP_DECLARATION,
    { runtime: "node", startSpec: APP_DECLARATION.start, provider, drift: false },
    { region: "cn-hangzhou", capabilities: [] }).token;
  const repo = appsRepo(
    appsSupabase({
      // Live as data_app, since switched to slides: pending until this deploy
      // takes the database away.
      seed: {
        apps: [{ ...APP_ROW, type: "slides", provision_status: "ready", fc_status: "live", deployed_type: "data_app",
          fc_function_name: "tc-app-1", start_spec: APP_DECLARATION.start, deploy_token: token }],
      },
      calls,
    }),
    {
      readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { officialLayers: { complete: true } } }),
      readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: {
        command: APP_DECLARATION.start.command, args: APP_DECLARATION.start.args,
        port: APP_DECLARATION.start.port }, layers: provider.layers }),
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async (input: any) => {
        seen.push(input);
        return { fcEndpoint: "https://x.fcapp.run" };
      },
    },
  );
  assert.equal((await repo.getApp("app-1"))?.typePendingRedeploy, true);

  const started = await repo.deployApp("app-1", { ...APP_DEPLOY, preflightToken: token });
  const result = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));

  assert.equal(seen[0].appType, "slides");
  const upd = calls.filter((c) => c.table === "apps" && c.op === "update" && c.row?.fc_status === "live");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].row.deployed_type, "slides", "stamped in the same update as deployed_auth_mode");
  assert.equal(upd[0].row.deployed_auth_mode, "none");
  assert.equal(result.typePendingRedeploy, false);
});

test("apps: a type change that lands mid-finalize stays pending", async () => {
  // Finalize decides the database from the type it read at the start. A PATCH
  // that arrives while the function is being written did not reach it, so the
  // stamp must be the value finalize used — not whatever the row says by the
  // time it is done.
  const repo: any = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, type: "static_web", provision_status: "ready" }] } }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async (input: any) => {
        assert.equal(input.appType, "static_web");
        await repo.updateApp("app-1", { type: "data_app" });
        return { fcEndpoint: "https://x.fcapp.run" };
      },
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  const result = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));

  assert.equal(result.type, "data_app");
  assert.equal(result.fcStatus, "live");
  assert.equal(result.typePendingRedeploy, true);
});

test("apps: finalizeDeploy wraps finalize failure as 502", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }),
    {
      startDeploy: async () => ({
        fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
        ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x",
      }),
      finalizeDeploy: async () => { throw new Error("fc boom"); },
    },
  );
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  await assert.rejects(
    () => repo.finalizeDeploy("app-1", appFinalize(started.deployToken)),
    (err: any) => err?.code === "finalize_failed" && err?.statusCode === 502,
  );
});

test("apps: an unresolved FC write timeout keeps the lifecycle fence", async () => {
  const db = appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } });
  const repo = appsRepo(db, {
    readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
    startDeploy: async () => ({ fcFunctionName: "tc-app-1", fcRegion: "cn-hangzhou",
      ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put?sig=x" }),
    finalizeDeploy: async () => { throw Object.assign(new Error("FC write timed out"), { code: "ConnectTimeout" }); },
  });
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(started.deployToken)),
    (error: any) => error.code === "finalize_failed" && error.statusCode === 502);
  assert.equal((await repo.getApp("app-1"))?.fcStatus, "deploy_error");
  const next = await repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION });
  await assert.rejects(() => repo.deployApp("app-1", { ...APP_DEPLOY, preflightToken: next.token }),
    (error: any) => error.code === "lifecycle_conflict");
});

test("apps: listAppSessions returns the session-summary shape", async () => {
  const repo = appsRepo(appsSupabase({
    seed: {
      sessions: [{
        id: "sess-1", team_id: "team-1", app_id: "app-1", title: "Chat", mode: "collab",
        last_message_at: "2026-06-13T01:00:00Z",
        created_at: "2026-06-13T00:00:00Z", updated_at: "2026-06-13T00:30:00Z",
      }],
    },
  }));
  const rows = await repo.listAppSessions("app-1");
  assert.deepEqual(rows, [{
    id: "sess-1",
    teamId: "team-1",
    title: "Chat",
    mode: "collab",
    lastMessageAt: "2026-06-13T01:00:00.000Z",
    createdAt: "2026-06-13T00:00:00.000Z",
    updatedAt: "2026-06-13T00:30:00.000Z",
    archivedAt: null,
  }]);
});

test("apps: listAppSessions keeps an archived session and reports archivedAt", async () => {
  const repo = appsRepo(appsSupabase({
    seed: {
      sessions: [{
        id: "sess-archived", team_id: "team-1", app_id: "app-1", title: "Old chat", mode: "collab",
        last_message_at: "2026-06-12T01:00:00Z",
        created_at: "2026-06-12T00:00:00Z", updated_at: "2026-06-12T02:00:00Z",
        archived_at: "2026-06-12T03:00:00Z",
      }],
    },
  }));
  const rows = await repo.listAppSessions("app-1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "sess-archived");
  assert.equal(rows[0].archivedAt, "2026-06-12T03:00:00.000Z");
});

test("apps: createSession forwards app_id when input has appId", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    seed: {
      sessions: [{
        id: "sess-app-1", team_id: "team-1", title: "App chat", mode: "collab",
        idea_id: null, primary_agent_id: null, created_by_actor_id: "actor-app-1",
        summary: null, last_message_preview: null, last_message_at: null,
        acp_session_id: null, binding: null,
        created_at: "2026-06-13T00:00:00Z", updated_at: "2026-06-13T00:00:00Z",
      }],
    },
    calls,
  });
  const repo = appsRepo(supabase);
  await repo.createSession({
    id: "sess-app-1",
    teamId: "team-1",
    title: "App chat",
    createdByActorId: "actor-app-1",
    appId: "app-1",
  });
  const insert = calls.find((c) => c.table === "sessions" && c.op === "insert");
  assert.equal(insert?.row.app_id, "app-1");
});

for (const [label, field] of [
  ["contract primaryAgentActorId", "primaryAgentActorId"],
  ["legacy primaryAgentId", "primaryAgentId"],
] as const) {
  test(`createSession sets primary_agent_id from ${label}`, async () => {
    const calls: any[] = [];
    const supabase = appsSupabase({
      seed: {
        sessions: [{
          id: "sess-primary", team_id: "team-1", title: "Primary", mode: "collab",
          idea_id: null, primary_agent_id: "agent-1", created_by_actor_id: "actor-app-1",
          summary: null, last_message_preview: null, last_message_at: null,
          acp_session_id: null, binding: null,
          created_at: "2026-06-13T00:00:00Z", updated_at: "2026-06-13T00:00:00Z",
        }],
      },
      calls,
    });
    const repo = appsRepo(supabase);
    await repo.createSession({
      id: "sess-primary",
      teamId: "team-1",
      title: "Primary",
      createdByActorId: "actor-app-1",
      [field]: "agent-1",
    });
    const insert = calls.find((c) => c.table === "sessions" && c.op === "insert");
    assert.equal(insert?.row.primary_agent_id, "agent-1");
  });
}

test("apps: createSession omits app_id when no appId given", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    seed: {
      sessions: [{
        id: "sess-plain", team_id: "team-1", title: "Plain", mode: "collab",
        idea_id: null, primary_agent_id: null, created_by_actor_id: "actor-app-1",
        summary: null, last_message_preview: null, last_message_at: null,
        acp_session_id: null, binding: null,
        created_at: "2026-06-13T00:00:00Z", updated_at: "2026-06-13T00:00:00Z",
      }],
    },
    calls,
  });
  const repo = appsRepo(supabase);
  await repo.createSession({
    id: "sess-plain",
    teamId: "team-1",
    title: "Plain",
    createdByActorId: "actor-app-1",
  });
  const insert = calls.find((c) => c.table === "sessions" && c.op === "insert");
  assert.ok(!("app_id" in (insert?.row ?? {})), "app_id must be absent for plain sessions");
});

// The row upsertWorkspace wrote: an upsert for a new row, an UPDATE (by id)
// for an existing one. For the UPDATE, the targeted id is folded back in so
// assertions read the same either way.
function workspaceWrite(calls: any[]): { row: any } | undefined {
  const upsert = calls.find((c) => c.table === "workspaces" && c.op === "upsert");
  if (upsert) return upsert;
  const update = calls.find((c) => c.table === "workspaces" && c.op === "update");
  if (!update) return undefined;
  const target = calls.find((c) => c.table === "workspaces" && c.op === "update.eq" && c.column === "id");
  return { row: { ...update.row, id: target?.value } };
}

test("upsertWorkspace resolves createdByMemberId server-side (ignores client spoof)", async () => {
  // Same multi-team bug as createSession: client may send another team's member
  // id; workspaces INSERT RLS requires the team-scoped actor.
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({ actorRow: { id: "actor-team-b" }, calls }));
  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha",
    path: "/tmp/alpha",
    agentId: "agent-1",
    createdByMemberId: "actor-SPOOFED-team-a",
  });
  const upsert = workspaceWrite(calls);
  assert.equal(
    upsert?.row.created_by_member_id,
    "actor-team-b",
    "created_by must be the server-resolved team actor, not the client value",
  );
  assert.equal(upsert?.row.team_id, "team-b");
  assert.equal(out.teamId, "team-b");
  assert.equal(out.name, "Alpha");
});

test("upsertWorkspace returns 403 when the caller is not a member of the team", async () => {
  const repo = appsRepo(appsSupabase({ actorRow: null }));
  await assert.rejects(
    () => repo.upsertWorkspace({ teamId: "team-b", name: "Nope", path: "/tmp/x" }),
    (err: any) => err?.statusCode === 403,
  );
});

test("upsertWorkspace lets an agent daemon register its own workspace", async () => {
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      calls,
      actorRow: { id: "agent-1", actor_type: "agent" },
    }),
  );
  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Headless",
    path: "/tmp/headless",
    agentId: "agent-1",
  });
  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.created_by_member_id, null);
  assert.equal(upsert?.row.agent_id, "agent-1");
  assert.equal(upsert?.row.team_id, "team-b");
  assert.equal(out.teamId, "team-b");
  assert.equal(out.name, "Headless");
});

test("upsertWorkspace rejects agent callers registering another agent's workspace", async () => {
  const repo = appsRepo(
    appsSupabase({ actorRow: { id: "agent-1", actor_type: "agent" } }),
  );
  await assert.rejects(
    () =>
      repo.upsertWorkspace({
        teamId: "team-b",
        name: "Nope",
        path: "/tmp/x",
        agentId: "agent-other",
      }),
    (err: any) => err?.statusCode === 403,
  );
});

test("upsertWorkspace agent re-register preserves member created_by on existing path", async () => {
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      calls,
      actorRow: { id: "agent-1", actor_type: "agent" },
      seed: {
        workspaces: [{
          id: "ws-existing",
          team_id: "team-b",
          name: "Alpha",
          path: "/tmp/alpha",
          agent_id: "agent-1",
          created_by_member_id: "member-1",
          archived: false,
        }],
      },
    }),
  );
  await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha",
    path: "/tmp/alpha",
    agentId: "agent-1",
  });
  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.created_by_member_id, "member-1");
});

test("upsertWorkspace by another member keeps the existing row's created_by", async () => {
  // Two accounts on one computer pick the same folder. The workspaces UPDATE
  // policy forbids changing created_by_member_id, so overwriting it with the
  // second member's id was rejected by RLS.
  const calls: any[] = [];
  const repo = appsRepo(
    appsSupabase({
      calls,
      actorRow: { id: "member-2" },
      seed: {
        workspaces: [{
          id: "ws-existing",
          team_id: "team-b",
          name: "Alpha",
          path: "/tmp/alpha",
          agent_id: "agent-1",
          created_by_member_id: "member-1",
          archived: false,
        }],
      },
    }),
  );
  await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha",
    path: "/tmp/alpha",
    agentId: "agent-1",
  });
  // Not an upsert: Postgres applies the INSERT policy's WITH CHECK to the
  // proposed row of INSERT ... ON CONFLICT DO UPDATE, and that policy only
  // admits the caller as creator, so the upsert failed RLS even with
  // member-1 kept. An existing row must be a plain UPDATE.
  assert.equal(calls.find((c) => c.table === "workspaces" && c.op === "upsert"), undefined);
  const update = calls.find((c) => c.table === "workspaces" && c.op === "update");
  assert.equal(update?.row.created_by_member_id, "member-1");
  assert.ok(!("id" in (update?.row ?? {})), "the update must not rewrite the primary key");
  assert.ok(
    calls.some((c) => c.table === "workspaces" && c.op === "update.eq" && c.column === "id" && c.value === "ws-existing"),
    "the update targets the existing row",
  );
});

test("upsertWorkspace without id reuses existing row by (teamId, path)", async () => {
  // Regression: re-adding an already-synced workspace used to hit
  // workspaces_team_id_agent_id_name_key because upsert only deduped on id.
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      workspaces: [{
        id: "ws-existing",
        team_id: "team-b",
        name: "Alpha",
        path: "/tmp/alpha",
        agent_id: "agent-1",
        archived: false,
      }],
    },
  }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha Renamed",
    path: "/tmp/alpha/",
    agentId: "agent-1",
  });

  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.id, "ws-existing");
  assert.equal(upsert?.row.path, "/tmp/alpha", "trailing slash is normalized");
  assert.equal(upsert?.row.name, "Alpha Renamed");
  assert.equal(out.id, "ws-existing");
});

// In-memory tables for the name-conflict tests below, which read the rows
// afterwards. The double does not enforce the database's unique indexes, so
// `assertWorkspacesUnique` checks them.
function workspaceState(workspaces: any[], extra: any = {}): any {
  return {
    apps: [], actors: [], app_member_access: [], app_env_vars: [], app_secrets: [], app_cron_jobs: [],
    teams: [{ id: "team-1", oid: "org-1" }], agents: [], agent_member_access: [], session_read_markers: [],
    session_participants: [], sessions: [],
    workspaces: workspaces.map((w) => ({
      team_id: "team-b", agent_id: "agent-1", archived: false,
      updated_at: "2026-12-01T00:00:00+00:00", path_key: w.path, ...w,
    })),
    ...extra,
  };
}

function assertWorkspacesUnique(state: any) {
  const names = state.workspaces.map((w: any) => `${w.team_id}|${w.agent_id}|${w.name}`);
  assert.equal(new Set(names).size, names.length, `workspaces_team_id_agent_id_name_key: ${names.join(", ")}`);
  const live = state.workspaces.filter((w: any) => !w.archived && w.path_key).map((w: any) => `${w.team_id}|${w.path_key}`);
  assert.equal(new Set(live).size, live.length, `workspaces_team_path_unique: ${live.join(", ")}`);
}

// It used to take the archived row over: `/a/app`'s chats came back and ran in
// `/b/app`.
test("upsertWorkspace leaves an archived workspace of the same name at another path alone", async () => {
  const archivedAt = "2026-12-01T00:00:00+00:00";
  const state = workspaceState(
    [{ id: "ws-archived", name: "app", path: "/a/app", archived: true, updated_at: archivedAt }],
    {
      session_participants: [{ session_id: "s-old", workspace_id: "ws-archived" }],
      sessions: [{ id: "s-old", archived_at: archivedAt }],
    },
  );
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b", name: "app", path: "/b/app", agentId: "agent-1", archived: false,
  });

  assert.notEqual(out.id, "ws-archived");
  assert.equal(out.name, "app (2)", "the archived row still holds the name");
  assert.equal(out.path, "/b/app");
  const old = state.workspaces.find((w: any) => w.id === "ws-archived");
  assert.equal(old.path, "/a/app");
  assert.equal(old.archived, true);
  assert.equal(state.sessions[0].archived_at, archivedAt, "its sessions stay archived");
  assertWorkspacesUnique(state);
});

test("upsertWorkspace revives an archived workspace by name when neither has a folder", async () => {
  const state = workspaceState([{ id: "ws-archived", name: "legacy", path: null, archived: true }]);
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  const out = await repo.upsertWorkspace({ teamId: "team-b", name: "legacy", agentId: "agent-1" });

  assert.equal(out.id, "ws-archived");
  assert.equal(state.workspaces.length, 1);
  assert.equal(state.workspaces[0].archived, false);
});

// Clients send the folder's name, so re-adding `/b/app` asks for `app` again.
for (const archived of [false, true]) {
  test(`upsertWorkspace re-adding a disambiguated folder keeps its name (archived: ${archived})`, async () => {
    const state = workspaceState([
      { id: "ws-1", name: "app", path: "/a/app" },
      { id: "ws-2", name: "app (2)", path: "/b/app", archived },
    ]);
    const repo = appsRepo(appsSupabase({ sharedState: state }));

    const out = await repo.upsertWorkspace({
      teamId: "team-b", name: "app", path: "/b/app", agentId: "agent-1",
    });

    assert.equal(out.id, "ws-2");
    assert.equal(out.name, "app (2)");
    assert.equal(state.workspaces.find((w: any) => w.id === "ws-2").archived, false);
    assertWorkspacesUnique(state);
  });
}

// The name must be free for the agent that owns the row, not for the caller.
test("upsertWorkspace checks the name against the row's own agent", async () => {
  const state = workspaceState([
    { id: "ws-1", name: "app", path: "/a/app" },
    { id: "ws-2", name: "app (2)", path: "/b/app" },
  ]);
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b", name: "app", path: "/b/app", agentId: "agent-2",
  });

  assert.equal(out.id, "ws-2");
  assert.equal(out.name, "app (2)");
  assertWorkspacesUnique(state);
});

test("upsertWorkspace picks a folder's live row over its archived duplicates", async () => {
  const state = workspaceState([
    { id: "ws-dup", name: "app old", path: "/a/app", archived: true, updated_at: "2026-12-20T00:00:00+00:00" },
    // Stored before path_key existed, so only its path matches.
    { id: "ws-live", name: "app", path: "/a/app", path_key: null },
  ]);
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b", name: "app", path: "/a/app", agentId: "agent-1",
  });

  assert.equal(out.id, "ws-live");
  assert.equal(state.workspaces.find((w: any) => w.id === "ws-dup").archived, true);

  // Now both rows carry the path_key, the archived one still listed first.
  assert.equal(state.workspaces.find((w: any) => w.id === "ws-live").path_key, "/a/app");
  const again = await repo.upsertWorkspace({
    teamId: "team-b", name: "app", path: "/a/app", agentId: "agent-1",
  });
  assert.equal(again.id, "ws-live");
  assertWorkspacesUnique(state);
});

test("upsertWorkspace revives the most recently archived row of a folder", async () => {
  const state = workspaceState([
    { id: "ws-older", name: "app old", path: "/a/app", archived: true, updated_at: "2026-11-01T00:00:00+00:00" },
    { id: "ws-newer", name: "app", path: "/a/app", archived: true, updated_at: "2026-12-20T00:00:00+00:00" },
  ]);
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b", name: "app", path: "/a/app", agentId: "agent-1",
  });

  assert.equal(out.id, "ws-newer");
  assert.equal(state.workspaces.find((w: any) => w.id === "ws-older").archived, true);
  assertWorkspacesUnique(state);
});

// Re-adding a folder (or a daemon registering its default) revives the
// archived row. That brought the folder back but left the chats archived — on a
// customer's PC it read as lost history (2026-11-27).
test("upsertWorkspace reviving an archived row brings back the sessions its archive took", async () => {
  const archivedAt = "2026-11-26T10:32:45.034123+00:00";
  const state: any = {
    apps: [], actors: [], app_member_access: [], app_env_vars: [], app_secrets: [], app_cron_jobs: [],
    teams: [{ id: "team-1", oid: "org-1" }], agents: [], agent_member_access: [], session_read_markers: [],
    workspaces: [{
      id: "ws-archived", team_id: "team-b", name: "TeamClu", path: "C:/Users/a/TeamClu",
      path_key: "C:/Users/a/TeamClu", agent_id: "agent-1", archived: true, updated_at: archivedAt,
    }],
    session_participants: [
      { session_id: "s-took", workspace_id: "ws-archived" },
      { session_id: "s-by-hand", workspace_id: "ws-archived" },
    ],
    sessions: [
      { id: "s-took", archived_at: archivedAt },
      { id: "s-by-hand", archived_at: "2026-11-26T08:20:44.957+00:00" },
    ],
  };
  const repo = appsRepo(appsSupabase({ sharedState: state }));

  await repo.upsertWorkspace({
    teamId: "team-b",
    name: "TeamClu",
    path: "C:/Users/a/TeamClu",
    agentId: "agent-1",
    archived: false,
  });

  const byId = Object.fromEntries(state.sessions.map((r: any) => [r.id, r.archived_at]));
  assert.equal(byId["s-took"], null, "the session archived with the workspace comes back");
  assert.equal(byId["s-by-hand"], "2026-11-26T08:20:44.957+00:00", "one archived by hand stays archived");
});

test("upsertWorkspace disambiguates name when same agent already has that name at another path", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      workspaces: [{
        id: "ws-active",
        team_id: "team-b",
        name: "teamclu",
        path: "/Users/me/code/teamclu",
        agent_id: "agent-1",
        archived: false,
      }],
    },
  }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "teamclu",
    path: "/Users/me/other/teamclu",
    agentId: "agent-1",
  });

  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.name, "teamclu (2)");
  assert.notEqual(upsert?.row.id, "ws-active");
  assert.equal(out.name, "teamclu (2)");
});

test("createSession notifies only seated humans before the first message, including the creator", async () => {
  const creator = { id: "creator", actor_type: "member", user_id: "u1" };
  const db = appsSupabase({
    actorRow: creator,
    seed: { actors: [
      creator,
      { id: "peer", actor_type: "member", user_id: "u2" },
      { id: "agent", actor_type: "agent", user_id: "bot" },
      { id: "other", actor_type: "member", user_id: "other" },
    ] },
  });
  const sent: { topic: string; body: string }[] = [];
  const repo = appsRepo(db, {
    publishSessionParticipantInbox: async (topic: string, body: string) => { sent.push({ topic, body }); },
  });
  const created = await repo.createSession({
    id: "empty", teamId: "team-1", title: "Empty session",
    additionalActorIds: ["peer", "agent"], participantActorIds: ["peer"],
  });
  assert.equal(created.sessionId, "empty");
  await flushMicrotasks();
  assert.deepEqual(sent.map((item) => item.topic).sort(), ["inbox/u1", "inbox/u2"]);
  for (const { body } of sent) {
    const { ts, ...payload } = JSON.parse(body);
    assert.equal(typeof ts, "number");
    assert.deepEqual(payload, { v: 2, type: "session.list", team_id: "team-1" });
  }
});

test("createSession still succeeds if the creator's inbox is unavailable", async () => {
  const creator = { id: "creator", actor_type: "member", user_id: "u1" };
  const db = appsSupabase({ actorRow: creator, seed: { actors: [creator] } });
  let attempts = 0;
  const repo = appsRepo(db, {
    publishSessionParticipantInbox: async () => {
      attempts++;
      throw new Error("offline");
    },
  });
  const created = await repo.createSession({ id: "empty", teamId: "team-1", title: "Empty session" });
  await flushMicrotasks();
  assert.equal(created.sessionId, "empty");
  assert.equal(attempts, 1);
});

test("createSession does not schedule an inbox lookup when participant seeding fails", async () => {
  const calls: any[] = [];
  const db = appsSupabase({ calls });
  const from = db.from.bind(db);
  db.from = (table: string) => {
    const query = from(table);
    if (table === "session_participants") {
      query.upsert = async () => ({ error: new Error("seat write failed") });
    }
    return query;
  };
  const repo = appsRepo(db, { publishSessionParticipantInbox: async () => {} });
  await assert.rejects(
    () => repo.createSession({ id: "empty", teamId: "team-1", title: "Empty session" }),
    /seat write failed/,
  );
  await flushMicrotasks();
  assert.ok(!calls.some((c) => c.table === "sessions" && c.op === "select" && c.columns === "team_id"));
});

test("createSession is server-authoritative for created_by (ignores client createdByActorId)", async () => {
  const calls: any[] = [];
  // The authenticated caller resolves to actor-app-1 for this team; the client
  // sends a DIFFERENT (stale/other-team) actor id, which must be ignored.
  const supabase = appsSupabase({ actorRow: { id: "actor-app-1" }, calls });
  const repo = appsRepo(supabase);
  await repo.createSession({
    id: "sess-auth-1",
    teamId: "team-1",
    title: "Authoritative",
    createdByActorId: "actor-SPOOFED-other-team",
  });
  const insert = calls.find((c) => c.table === "sessions" && c.op === "insert");
  assert.equal(
    insert?.row.created_by_actor_id,
    "actor-app-1",
    "created_by must be the server-resolved team actor, not the client value",
  );
});

test("createSession lets an agent account open a session as its agent actor", async () => {
  // A daemon (`amuxd session create`) is a bot user with only an agent actor in
  // the team. The INSERT policy checks current_actor_id_for_team, which is that
  // actor, so the session is created by it rather than refused as non-member.
  const calls: any[] = [];
  const supabase = appsSupabase({ actorRow: { id: "agent-actor-1", actor_type: "agent" }, calls });
  const repo = appsRepo(supabase);
  await repo.createSession({ id: "sess-agent-1", teamId: "team-1", title: "Delegated" });
  const insert = calls.find((c) => c.table === "sessions" && c.op === "insert");
  assert.equal(insert?.row.created_by_actor_id, "agent-actor-1");
});

test("createSession returns 403 when the caller is not a member of the team", async () => {
  const supabase = appsSupabase({ actorRow: null });
  const repo = appsRepo(supabase);
  await assert.rejects(
    () => repo.createSession({ id: "sess-x", teamId: "team-1", title: "Nope" }),
    (err: any) => err?.statusCode === 403,
  );
});

function participantUpsertRows(calls: any[]) {
  return calls
    .filter((c) => c.table === "session_participants" && c.op === "upsert")
    .flatMap((c) => (Array.isArray(c.row) ? c.row : [c.row]));
}

test("createSession stamps the agent's default_workspace_id on the agent seat, not the member", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    calls,
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-default" }],
    },
  });
  const repo = appsRepo(supabase);
  await repo.createSession({
    id: "sess-ws-1",
    teamId: "team-1",
    title: "Chat",
    additionalActorIds: ["agent-1"],
  });
  const rows = participantUpsertRows(calls);
  const agentRow = rows.find((r) => r.actor_id === "agent-1");
  const memberRow = rows.find((r) => r.actor_id === "actor-app-1");
  assert.equal(agentRow?.workspace_id, "ws-default");
  assert.equal(memberRow?.workspace_id, undefined);
});

// `default_workspace_id` outlives an archive of the workspace it names.
test("sessions are not seated in an archived default workspace", async () => {
  for (const [archived, expected] of [[true, undefined], [false, "ws-default"]] as const) {
    const seed = {
      agents: [{ id: "agent-1", default_workspace_id: "ws-default" }],
      workspaces: [{ id: "ws-default", team_id: "team-1", agent_id: "agent-1", path: "/a/app", archived }],
    };
    const calls: any[] = [];
    await appsRepo(appsSupabase({ actorRow: { id: "actor-app-1", actor_type: "member" }, calls, seed })).createSession({
      id: "sess-ws-archived", teamId: "team-1", title: "Chat", additionalActorIds: ["agent-1"],
    });
    const seat = participantUpsertRows(calls).find((r) => r.actor_id === "agent-1");
    assert.ok(seat, "the agent is still a participant");
    assert.equal(seat.workspace_id, expected, `createSession, archived: ${archived}`);

    const cronCalls: any[] = [];
    await appsRepo(appsSupabase({ actorRow: { id: "actor-app-1", actor_type: "member" }, calls: cronCalls, seed })).createCronSession({
      id: "sess-cron-archived", teamId: "team-1", title: "Cron", primaryAgentActorId: "agent-1",
    });
    const cronSeat = participantUpsertRows(cronCalls).find((r) => r.actor_id === "agent-1");
    assert.ok(cronSeat);
    assert.equal(cronSeat.workspace_id, expected, `createCronSession, archived: ${archived}`);
  }
});

test("createSession honors workspaceByActorId over the agent default", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    calls,
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-default" }],
      workspaces: [{
        id: "ws-picked",
        team_id: "team-1",
        agent_id: "agent-1",
        path: "/Users/me/copilot",
        archived: false,
      }],
    },
  });
  const repo = appsRepo(supabase);
  const created = await repo.createSession({
    id: "sess-ws-2",
    teamId: "team-1",
    title: "Chat",
    additionalActorIds: ["agent-1"],
    workspaceByActorId: { "agent-1": "ws-picked" },
  });
  const rows = participantUpsertRows(calls);
  const agentRow = rows.find((r) => r.actor_id === "agent-1");
  assert.equal(agentRow?.workspace_id, "ws-picked");
  assert.deepEqual(created.participantWorkspaces, {
    "agent-1": { workspaceId: "ws-picked", workspacePath: "/Users/me/copilot" },
  });
});

// Two machines whose folders share a path share one workspace row, registered
// by whichever agent got there first. Refusing the other agent's row left the
// second machine unable to be seated in that folder at all.
test("createSession seats an agent on a workspace another agent registered for the same path", async () => {
  const supabase = appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-default" }],
      workspaces: [{
        id: "ws-other-agent",
        team_id: "team-1",
        agent_id: "agent-other",
        path: "/Users/me/copilot",
        archived: false,
      }],
    },
  });
  const repo = appsRepo(supabase);
  const out = await repo.createSession({
    id: "sess-ws-shared",
    teamId: "team-1",
    title: "Chat",
    additionalActorIds: ["agent-1"],
    workspaceByActorId: { "agent-1": "ws-other-agent" },
  });
  assert.equal(out.participantWorkspaces?.["agent-1"]?.workspaceId, "ws-other-agent");
});

// A seat's workspace used to be writable only when the seat was created, so an
// app session seated on the agent's default folder could never be moved onto
// the app's checkout (#1430). `session_participants` has no UPDATE policy: the
// move is authorized in the repository and written through the service role.
function seatMoveFixture({
  actorRow = { id: "member-1" },
  access = [],
  seatWorkspaceId = "ws-default",
}: any = {}) {
  const seed = {
    sessions: [{ id: "sess-1", team_id: "team-1" }],
    agents: [{ id: "agent-1", owner_member_id: "member-1" }],
    agent_member_access: access,
    workspaces: [
      { id: "ws-app", team_id: "team-1", agent_id: "agent-1", path: "/Users/me/.amuxd/apps/app-1", archived: false },
      { id: "ws-other-agent", team_id: "team-1", agent_id: "agent-2", path: "/Users/me/elsewhere", archived: false },
      { id: "ws-other-team", team_id: "team-2", agent_id: "agent-1", path: "/Users/me/other-team", archived: false },
      { id: "ws-archived", team_id: "team-1", agent_id: "agent-1", path: "/Users/me/old", archived: true },
    ],
    session_participants: [{ session_id: "sess-1", actor_id: "agent-1", workspace_id: seatWorkspaceId }],
  };
  const adminCalls: any[] = [];
  const caller = appsSupabase({ seed, actorRow });
  const admin = appsSupabase({ seed, actorRow, calls: adminCalls });
  const repo = appsRepo(caller, { createServiceRoleClient: () => admin });
  const seatWrites = () =>
    adminCalls.filter((c) => c.table === "session_participants" && c.op === "update");
  return { repo, seatWrites };
}

// A session could only be given an app at create; one in which an agent then
// built an app stayed apart from it (#1885). The link is authorized in the
// repository and written through the service role.
function sessionLinkFixture({
  session = {},
  seated = true,
  apps = [{ id: "app-1", team_id: "team-1", created_by_actor_id: "agent-1" }],
  appVisible = true,
}: any = {}) {
  const sessionRow = { id: "sess-1", team_id: "team-1", app_id: null, source: "user", ...session };
  const participants = seated ? [{ session_id: "sess-1", actor_id: "member-1" }] : [];
  const actorRow = { id: "member-1" };
  const caller = appsSupabase({
    actorRow,
    seed: { sessions: [sessionRow], apps: appVisible ? apps : [] },
  });
  const adminCalls: any[] = [];
  const admin = appsSupabase({
    actorRow,
    calls: adminCalls,
    seed: { sessions: [sessionRow], session_participants: participants, apps },
  });
  const repo = appsRepo(caller, { createServiceRoleClient: () => admin });
  const sessionWrites = () => adminCalls.filter((c) => c.table === "sessions" && c.op === "update");
  return { repo, sessionWrites };
}

test("linkSessionApp sets app_id when a seated member links an app they can see", async () => {
  const { repo, sessionWrites } = sessionLinkFixture();
  await repo.linkSessionApp("sess-1", { appId: "app-1" });
  assert.equal(sessionWrites().length, 1);
  assert.equal(sessionWrites()[0].row.app_id, "app-1");
});

test("linkSessionApp to the app the session already has changes nothing", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({ session: { app_id: "app-1" } });
  await repo.linkSessionApp("sess-1", { appId: "app-1" });
  assert.equal(sessionWrites().length, 0);
});

test("linkSessionApp refuses a session that already has another app", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({ session: { app_id: "app-other" } });
  await assert.rejects(
    () => repo.linkSessionApp("sess-1", { appId: "app-1" }),
    (e: any) => e.statusCode === 409 && e.code === "session_already_linked",
  );
  assert.equal(sessionWrites().length, 0);
});

test("linkSessionApp refuses a channel session", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({ session: { source: "gateway" } });
  await assert.rejects(
    () => repo.linkSessionApp("sess-1", { appId: "app-1" }),
    (e: any) => e.statusCode === 409 && e.code === "session_not_linkable",
  );
  assert.equal(sessionWrites().length, 0);
});

test("linkSessionApp refuses a caller who is not seated in the session", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({ seated: false });
  await assert.rejects(
    () => repo.linkSessionApp("sess-1", { appId: "app-1" }),
    (e: any) => e.statusCode === 403,
  );
  assert.equal(sessionWrites().length, 0);
});

test("linkSessionApp treats an app the caller cannot see as absent", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({ appVisible: false });
  await assert.rejects(
    () => repo.linkSessionApp("sess-1", { appId: "app-1" }),
    (e: any) => e.statusCode === 404,
  );
  assert.equal(sessionWrites().length, 0);
});

test("linkSessionApp refuses an app from another team", async () => {
  const { repo, sessionWrites } = sessionLinkFixture({
    apps: [{ id: "app-1", team_id: "team-2", created_by_actor_id: "agent-1" }],
  });
  await assert.rejects(
    () => repo.linkSessionApp("sess-1", { appId: "app-1" }),
    (e: any) => e.statusCode === 409 && e.code === "app_in_other_team",
  );
  assert.equal(sessionWrites().length, 0);
});

test("setParticipantWorkspace moves the seat when the agent's owner asks", async () => {
  const { repo, seatWrites } = seatMoveFixture();
  await repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-app" });
  assert.equal(seatWrites().length, 1);
  assert.equal(seatWrites()[0].row.workspace_id, "ws-app");
});

test("setParticipantWorkspace lets an admin of the agent move its seat", async () => {
  const { repo, seatWrites } = seatMoveFixture({
    actorRow: { id: "member-2" },
    access: [{ agent_id: "agent-1", member_id: "member-2", permission_level: "admin" }],
  });
  await repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-app" });
  assert.equal(seatWrites().length, 1);
});

test("setParticipantWorkspace lets the agent move its own seat", async () => {
  const { repo, seatWrites } = seatMoveFixture({ actorRow: { id: "agent-1" } });
  await repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-app" });
  assert.equal(seatWrites().length, 1);
});

test("setParticipantWorkspace refuses a member who neither owns nor administers the agent", async () => {
  const { repo, seatWrites } = seatMoveFixture({
    actorRow: { id: "member-2" },
    access: [{ agent_id: "agent-1", member_id: "member-2", permission_level: "member" }],
  });
  await assert.rejects(
    () => repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-app" }),
    (err: any) => err?.statusCode === 403,
  );
  assert.equal(seatWrites().length, 0);
});

test("setParticipantWorkspace moves the seat onto a workspace another agent registered for the same path", async () => {
  const { repo, seatWrites } = seatMoveFixture();
  await repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-other-agent" });
  assert.equal(seatWrites().length, 1);
  assert.equal(seatWrites()[0].row.workspace_id, "ws-other-agent");
});

for (const [label, workspaceId] of [
  ["in another team", "ws-other-team"],
  ["archived", "ws-archived"],
  ["unknown", "ws-missing"],
]) {
  test(`setParticipantWorkspace rejects a workspace that is ${label}`, async () => {
    const { repo, seatWrites } = seatMoveFixture();
    await assert.rejects(
      () => repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId }),
      (err: any) => err?.statusCode === 400,
    );
    assert.equal(seatWrites().length, 0);
  });
}

test("setParticipantWorkspace leaves a seat that is already on the workspace untouched", async () => {
  const { repo, seatWrites } = seatMoveFixture({ seatWorkspaceId: "ws-app" });
  await repo.setParticipantWorkspace("sess-1", "agent-1", { workspaceId: "ws-app" });
  assert.equal(seatWrites().length, 0);
});

test("setParticipantWorkspace answers 404 for a session the caller cannot see", async () => {
  const { repo, seatWrites } = seatMoveFixture();
  await assert.rejects(
    () => repo.setParticipantWorkspace("sess-hidden", "agent-1", { workspaceId: "ws-app" }),
    (err: any) => err?.statusCode === 404,
  );
  assert.equal(seatWrites().length, 0);
});

// The cursor and the model live on the agent's seat (ADR-0005). The table has
// no UPDATE policy, so on the caller's token both writes matched nothing and
// still answered 204: belayo had no row with a model and no cursor newer than
// the backfill. They are authorized here and written through the service role.
function seatStateFixture({ actorRow = { id: "agent-1" }, access = [], seated = true }: any = {}) {
  const seed = {
    sessions: [{ id: "sess-1", team_id: "team-1" }],
    agents: [{ id: "agent-1", owner_member_id: "member-1" }],
    agent_member_access: access,
    session_participants: seated ? [{ session_id: "sess-1", actor_id: "agent-1" }] : [],
  };
  const callerCalls: any[] = [];
  const adminCalls: any[] = [];
  const caller = appsSupabase({ seed, actorRow, calls: callerCalls });
  const admin = appsSupabase({ seed, actorRow, calls: adminCalls });
  const repo = appsRepo(caller, { createServiceRoleClient: () => admin });
  const writes = (calls: any[]) =>
    calls.filter((c) => c.table === "session_participants" && c.op === "update");
  return { repo, seatWrites: () => writes(adminCalls), callerWrites: () => writes(callerCalls), adminCalls };
}

test("updateParticipantCursor writes the agent's own cursor through the service role", async () => {
  const { repo, seatWrites, callerWrites, adminCalls } = seatStateFixture();
  await repo.updateParticipantCursor("sess-1", "agent-1", { lastProcessedMessageId: "msg-9" });
  assert.equal(callerWrites().length, 0);
  assert.equal(seatWrites().length, 1);
  assert.equal(seatWrites()[0].row.last_processed_message_id, "msg-9");
  // The agent writing its own seat needs no agent lookup.
  assert.equal(adminCalls.filter((c) => c.table === "agents").length, 0);
});

test("updateParticipantModel writes the agent's own model through the service role", async () => {
  const { repo, seatWrites, callerWrites } = seatStateFixture();
  await repo.updateParticipantModel("sess-1", "agent-1", { model: "team/fable" });
  assert.equal(callerWrites().length, 0);
  assert.equal(seatWrites().length, 1);
  assert.equal(seatWrites()[0].row.model, "team/fable");
});

test("updateParticipantModel lets the agent's owner write it", async () => {
  const { repo, seatWrites } = seatStateFixture({ actorRow: { id: "member-1" } });
  await repo.updateParticipantModel("sess-1", "agent-1", { model: "team/fable" });
  assert.equal(seatWrites().length, 1);
});

for (const method of ["updateParticipantCursor", "updateParticipantModel"] as const) {
  const input: any = method === "updateParticipantCursor"
    ? { lastProcessedMessageId: "msg-9" }
    : { model: "team/fable" };

  test(`${method} refuses a member who neither owns nor administers the agent`, async () => {
    const { repo, seatWrites } = seatStateFixture({
      actorRow: { id: "member-2" },
      access: [{ agent_id: "agent-1", member_id: "member-2", permission_level: "member" }],
    });
    await assert.rejects(
      () => (repo as any)[method]("sess-1", "agent-1", input),
      (err: any) => err?.statusCode === 403,
    );
    assert.equal(seatWrites().length, 0);
  });

  test(`${method} answers 404 when the actor has no seat in the session`, async () => {
    const { repo } = seatStateFixture({ seated: false });
    await assert.rejects(
      () => (repo as any)[method]("sess-1", "agent-1", input),
      (err: any) => err?.statusCode === 404,
    );
  });

  test(`${method} answers 404 for a session the caller cannot see`, async () => {
    const { repo, seatWrites } = seatStateFixture();
    await assert.rejects(
      () => (repo as any)[method]("sess-missing", "agent-1", input),
      (err: any) => err?.statusCode === 404,
    );
    assert.equal(seatWrites().length, 0);
  });
}

// `session_read_markers` has no DELETE policy either: "mark as unread" deleted
// nothing on the caller's token and answered 204.
function readMarkerFixture({ actorRow = { id: "member-1" } }: any = {}) {
  const seed = {
    sessions: [{ id: "sess-1", team_id: "team-1" }],
    session_read_markers: [
      { id: "m-1", session_id: "sess-1", actor_id: "member-1" },
      { id: "m-2", session_id: "sess-1", actor_id: "member-2" },
      { id: "m-3", session_id: "sess-2", actor_id: "member-1" },
    ],
  };
  const callerCalls: any[] = [];
  const caller = appsSupabase({ seed, actorRow, calls: callerCalls });
  const admin = appsSupabase({ seed, actorRow });
  const repo = appsRepo(caller, { createServiceRoleClient: () => admin });
  return { repo, admin, callerCalls };
}

test("markSessionUnread deletes only the caller's own marker for that session", async () => {
  const { repo, admin, callerCalls } = readMarkerFixture();
  await repo.markSessionUnread("sess-1");
  const { data: left } = await admin.from("session_read_markers").select("id");
  assert.deepEqual(left.map((r: any) => r.id).sort(), ["m-2", "m-3"]);
  assert.equal(callerCalls.filter((c) => c.table === "session_read_markers").length, 0);
});

test("markSessionUnread answers 404 for a session the caller cannot see", async () => {
  const { repo, admin } = readMarkerFixture();
  await assert.rejects(
    () => repo.markSessionUnread("sess-missing"),
    (err: any) => err?.statusCode === 404,
  );
  const { data: left } = await admin.from("session_read_markers").select("id");
  assert.equal(left.length, 3);
});

test("listWorkspacesByIdsSlim says who holds each row and whether it is archived", async () => {
  const repo = appsRepo(appsSupabase({
    seed: {
      workspaces: [{ id: "ws-1", team_id: "team-1", name: "App", path: "/p", agent_id: "agent-1", archived: true }],
    },
  }));
  assert.deepEqual(await repo.listWorkspacesByIdsSlim("team-1", ["ws-1"]), [
    { id: "ws-1", name: "App", path: "/p", agentId: "agent-1", archived: true },
  ]);
});

test("upsertWorkspace reuse of the same path_key does not steal agent_id", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      workspaces: [{
        id: "ws-existing",
        team_id: "team-b",
        name: "Alpha",
        path: "/tmp/alpha",
        path_key: "/tmp/alpha",
        agent_id: "agent-1",
        archived: false,
      }],
    },
  }));

  await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha",
    path: "/tmp/alpha",
    agentId: "agent-2",
  });

  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.id, "ws-existing");
  assert.equal(upsert?.row.agent_id, "agent-1");
});

test("createSession rejects an explicit workspace whose path is empty", async () => {
  const repo = appsRepo(appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-default" }],
      workspaces: [{
        id: "ws-placeholder",
        team_id: "team-1",
        agent_id: "agent-1",
        path: null,
        archived: false,
      }],
    },
  }));
  await assert.rejects(
    () => repo.createSession({
      id: "sess-ws-empty",
      teamId: "team-1",
      title: "Chat",
      additionalActorIds: ["agent-1"],
      workspaceByActorId: { "agent-1": "ws-placeholder" },
    }),
    (err: any) => err?.statusCode === 400,
  );
});

test("upsertWorkspace writes path_key and treats trailing slash plus .. as the same path", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      workspaces: [{
        id: "ws-existing",
        team_id: "team-b",
        name: "Alpha",
        path: "/tmp/alpha",
        path_key: "/tmp/alpha",
        agent_id: "agent-1",
        archived: false,
      }],
    },
  }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "Alpha",
    path: "/tmp/alpha/foo/../",
    agentId: "agent-1",
  });

  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.id, "ws-existing");
  assert.equal(upsert?.row.path, "/tmp/alpha");
  assert.equal(upsert?.row.path_key, "/tmp/alpha");
  assert.equal(out.id, "ws-existing");
});

// amuxd used Path::canonicalize, which returns a verbatim path on Windows.
// Normalized naively, `\\?\C:\...` became `/?/C:/...`: a path no machine can
// open (runtimes failed with WORKSPACE_PATH_UNAVAILABLE), stored next to the
// plain row the desktop had registered for the same folder. Found by the
// Windows install smoke.
test("upsertWorkspace strips a Windows verbatim prefix and reuses the plain row", async () => {
  const calls: any[] = [];
  const repo = appsRepo(appsSupabase({
    calls,
    seed: {
      workspaces: [{
        id: "ws-plain",
        team_id: "team-b",
        name: "proj",
        path: "C:/Users/dev/proj",
        path_key: "C:/Users/dev/proj",
        agent_id: "agent-1",
        archived: false,
      }],
    },
  }));

  const out = await repo.upsertWorkspace({
    teamId: "team-b",
    name: "proj",
    path: "\\\\?\\C:\\Users\\dev\\proj",
    agentId: "agent-1",
  });

  const upsert = workspaceWrite(calls);
  assert.equal(upsert?.row.id, "ws-plain", "must reuse the row the desktop registered");
  assert.equal(upsert?.row.path, "C:/Users/dev/proj");
  assert.equal(upsert?.row.path_key, "C:/Users/dev/proj");
  assert.equal(out.id, "ws-plain");
});

test("upsertWorkspace stores a verbatim Windows path in plain form when it is new", async () => {
  for (const [input, expected] of [
    ["\\\\?\\D:\\work\\app", "D:/work/app"],
    // The collapsed form such rows were stored with before this fix.
    ["/?/D:/work/app", "D:/work/app"],
    // A verbatim UNC path lands where a plain UNC path does today.
    ["\\\\?\\UNC\\server\\share\\app", "/server/share/app"],
    ["\\\\server\\share\\app", "/server/share/app"],
    // Plain paths are untouched.
    ["C:\\Users\\dev\\proj", "C:/Users/dev/proj"],
    ["/home/dev/proj", "/home/dev/proj"],
  ]) {
    const calls: any[] = [];
    const repo = appsRepo(appsSupabase({ calls }));
    await repo.upsertWorkspace({ teamId: "team-b", name: "w", path: input, agentId: "agent-1" });
    const upsert = workspaceWrite(calls);
    assert.equal(upsert?.row.path, expected, `path for ${JSON.stringify(input)}`);
    assert.equal(upsert?.row.path_key, expected, `path_key for ${JSON.stringify(input)}`);
  }
});

test("createCronSession stamps the primary agent's default_workspace_id", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    calls,
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-cron" }],
    },
  });
  const repo = appsRepo(supabase);
  await repo.createCronSession({
    teamId: "team-1",
    primaryAgentActorId: "agent-1",
    title: "Cron: daily",
  });
  const rows = participantUpsertRows(calls);
  const agentRow = rows.find((r) => r.actor_id === "agent-1");
  assert.equal(agentRow?.workspace_id, "ws-cron");
});

test("createCronSession uses the caller workspaceId when provided", async () => {
  const calls: any[] = [];
  const supabase = appsSupabase({
    actorRow: { id: "actor-app-1", actor_type: "member" },
    calls,
    seed: {
      agents: [{ id: "agent-1", default_workspace_id: "ws-cron" }],
    },
  });
  const repo = appsRepo(supabase);
  await repo.createCronSession({
    teamId: "team-1",
    primaryAgentActorId: "agent-1",
    title: "Cron: scoped",
    workspaceId: "ws-job",
  });
  const rows = participantUpsertRows(calls);
  const agentRow = rows.find((r) => r.actor_id === "agent-1");
  assert.equal(agentRow?.workspace_id, "ws-job");
});

// --- App data browser -------------------------------------------------------

const DEPLOYED_DATA_APP = {
  ...APP_ROW,
  provision_status: "ready",
  fc_status: "live",
  fc_endpoint: "https://x.fcapp.run",
  org_id: "org-1",
};

function fakeAppData(over: Record<string, unknown> = {}) {
  return {
    listTables: async () => [{ name: "items", columns: [], primaryKey: ["id"], editable: true }],
    readRows: async () => ({ table: "items", columns: [], primaryKey: ["id"], editable: true, rows: [], nextCursor: null }),
    insertRow: async () => ({ id: 2, title: "inserted" }),
    updateRow: async () => ({ id: 1, title: "stored" }),
    deleteRow: async () => {},
    ...over,
  };
}

function dataRepo(appRow: any, { level, actorId = "actor-app-1", appData = fakeAppData() }: any = {}) {
  const access = level && actorId !== "actor-app-1"
    ? [{ app_id: "app-1", member_id: actorId, permission_level: level, granted_by_member_id: "actor-app-1" }]
    : [];
  return appsRepo(
    appsSupabase({
      seed: { apps: [appRow], app_member_access: access, teams: [{ id: "team-1", oid: "org-derived" }] },
      actorRow: { id: actorId },
    }),
    { appData },
  );
}

test("app RDS diagnostics use the existing data permission", async () => {
  const view = dataRepo(DEPLOYED_DATA_APP, { level: "view", actorId: "member-other" });
  assert.equal(await view.getAppRdsDiagnostics("app-1", { from: null, to: null }), null);
});

const APP_SQL_INPUT = {
  operationId: "f69646da-c1b6-4bdb-b6e5-2dce01886f29", mode: "query", sql: "select 'private literal'",
};

test("app SQL workbench uses the resolved App profile and authenticated account", async (t) => {
  const run = t.mock.fn(async () => ({
    mode: "query", columns: ["title", "title"], rows: [["private result", null]], truncated: true, elapsedMs: 4,
  }));
  const cancel = t.mock.fn(async () => {});
  const details = t.mock.fn(async () => ({
    table: { name: "items", columns: [], primaryKey: [], editable: false }, indexes: [],
  }));
  const fallback = t.mock.fn(async () => { throw new Error("default profile must not be used"); });
  const accountId = "user-app-1";
  const profile = "regional";
  const db = appsSupabase({ seed: { apps: [{ ...DEPLOYED_DATA_APP, infra_profile: profile }] } });
  const repo = appsRepo(db, {
    appData: fakeAppData({ runSql: fallback }),
    appPlatformFor: (resolvedProfile: string) => {
      assert.equal(resolvedProfile, profile);
      return { appData: fakeAppData({ runSql: run, cancelSql: cancel, readTableDetails: details }) };
    },
  });
  const logs = t.mock.method(console, "info", () => {});
  const target = { orgId: "org-1", appId: "app-1", slug: DEPLOYED_DATA_APP.slug };

  const result = await repo.runAppDataSql("app-1", APP_SQL_INPUT);
  assert.ok(result?.mode === "query");
  assert.deepEqual(result.rows, [["private result", null]]);
  assert.deepEqual(run.mock.calls[0].arguments, [target, accountId, APP_SQL_INPUT]);
  assert.deepEqual(await repo.cancelAppDataSql("app-1", APP_SQL_INPUT.operationId), { accepted: true });
  assert.deepEqual(cancel.mock.calls[0].arguments, [target, accountId, APP_SQL_INPUT.operationId]);
  assert.deepEqual((await repo.getAppDataTableDetails("app-1", "items")).indexes, []);
  assert.deepEqual(details.mock.calls[0].arguments, [target, "items"]);
  assert.equal(fallback.mock.callCount(), 0);
  const audit = JSON.stringify(logs.mock.calls.map((call) => call.arguments));
  assert.match(audit, /app-1/);
  assert.match(audit, /user-app-1/);
  assert.match(audit, /"rowCount":1/);
  assert.match(audit, /"truncated":true/);
  assert.doesNotMatch(audit, /private literal|private result/);
});

test("app SQL workbench hides App data from read-tier and ungranted accounts", async (t) => {
  const unreachable = t.mock.fn();
  const appData = fakeAppData({ runSql: unreachable, cancelSql: unreachable, readTableDetails: unreachable });
  for (const level of ["view", undefined]) {
    const repo = dataRepo(DEPLOYED_DATA_APP, { level, actorId: "member-other", appData });
    assert.equal(await repo.runAppDataSql("app-1", {}), null);
    assert.equal(await repo.cancelAppDataSql("app-1", "invalid-operation"), null);
    assert.equal(await repo.getAppDataTableDetails("app-1", "items"), null);
  }
  assert.equal(unreachable.mock.callCount(), 0);
});

test("app SQL workbench validates modes, UUIDs, UTF-8 bytes and target overrides before DB access", async (t) => {
  const runSql = t.mock.fn();
  const cancelSql = t.mock.fn();
  const repo = dataRepo(DEPLOYED_DATA_APP, { appData: fakeAppData({ runSql, cancelSql }) });
  for (const input of [
    { ...APP_SQL_INPUT, mode: "analyze" },
    { ...APP_SQL_INPUT, operationId: "not-a-uuid" },
    { ...APP_SQL_INPUT, sql: "" },
    { ...APP_SQL_INPUT, sql: "界".repeat(5462) },
    { ...APP_SQL_INPUT, database: "another" },
  ]) {
    await assert.rejects(() => repo.runAppDataSql("app-1", input), {
      statusCode: 400, code: "validation_failed",
    });
  }
  await assert.rejects(() => repo.cancelAppDataSql("app-1", ""), {
    statusCode: 400, code: "validation_failed",
  });
  assert.equal(runSql.mock.callCount(), 0);
  assert.equal(cancelSql.mock.callCount(), 0);
});

test("app SQL workbench redacts driver and facade error payloads", async (t) => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({
      runSql: async () => {
        throw new ApiError(409, "query_cancelled", "private query", { details: "private details" });
      },
      cancelSql: async () => {
        throw Object.assign(new Error("private driver message"), { detail: "private data" });
      },
    }),
  });
  const logs = t.mock.method(console, "info", () => {});
  await assert.rejects(() => repo.runAppDataSql("app-1", APP_SQL_INPUT), (error: ApiError) =>
    error.statusCode === 409 && error.code === "query_cancelled"
      && !error.message.includes("private") && error.details === undefined && error.cause === undefined,
  );
  await assert.rejects(() => repo.cancelAppDataSql("app-1", APP_SQL_INPUT.operationId), (error: ApiError) =>
    error.statusCode === 502 && !error.message.includes("private")
      && error.details === undefined && error.cause === undefined,
  );
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map((call) => call.arguments)), /private/);
});

test("app data: the creator (admin) can read and write", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP);
  assert.deepEqual(((await repo.listAppDataTables("app-1")) as any).items[0].name, "items");
  assert.deepEqual(await repo.readAppDataRows("app-1", "items", {}), {
    table: "items", columns: [], primaryKey: ["id"], editable: true, rows: [], nextCursor: null,
  });
  assert.deepEqual(await repo.updateAppDataRow("app-1", "items", "WzFd", { patch: { title: "x" } }), {
    row: { id: 1, title: "stored" },
  });
  assert.deepEqual(await repo.insertAppDataRow("app-1", "items", { values: { title: "x" } }), {
    row: { id: 2, title: "inserted" },
  });
  assert.deepEqual(await repo.deleteAppDataRow("app-1", "items", "WzFd"), { ok: true });
});

test("app data: insert needs values as an object", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP);
  await assert.rejects(
    () => repo.insertAppDataRow("app-1", "items", { values: [1, 2] }),
    (e: any) => e?.statusCode === 400 && e?.code === "validation_failed",
  );
});

test("app data: a constraint violation is the caller's 4xx, named by SQLSTATE only", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({
      insertRow: async () => {
        throw Object.assign(new Error("duplicate key value violates unique constraint (secret value)"), { code: "23505" });
      },
    }),
  });
  await assert.rejects(
    () => repo.insertAppDataRow("app-1", "items", { values: { id: 1 } }),
    (e: any) => e?.statusCode === 409 && e?.code === "duplicate_key" && !/secret/.test(e?.message ?? ""),
  );
});

test("app data: prompt reads, but PATCH and DELETE are 403", async () => {
  // §6: a member who can direct an agent at the code but cannot see the data
  // debugs by adding a console.log to production. Read-only is the safer answer.
  const repo = dataRepo(DEPLOYED_DATA_APP, { level: "prompt", actorId: "member-other" });
  assert.equal(((await repo.listAppDataTables("app-1")) as any).items.length, 1);
  await assert.rejects(
    () => repo.updateAppDataRow("app-1", "items", "WzFd", { patch: { title: "x" } }),
    (e: any) => e?.statusCode === 403,
  );
  await assert.rejects(
    () => repo.deleteAppDataRow("app-1", "items", "WzFd"),
    (e: any) => e?.statusCode === 403,
  );
  await assert.rejects(
    () => repo.insertAppDataRow("app-1", "items", { values: { title: "x" } }),
    (e: any) => e?.statusCode === 403,
  );
});

test("app data: view tier cannot see the feature at all", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, { level: "view", actorId: "member-other" });
  assert.equal(await repo.listAppDataTables("app-1"), null);
  assert.equal(await repo.readAppDataRows("app-1", "items", {}), null);
  assert.equal(await repo.updateAppDataRow("app-1", "items", "WzFd", { patch: { t: 1 } }), null);
  assert.equal(await repo.insertAppDataRow("app-1", "items", { values: { t: 1 } }), null);
});

test("app data: a non-member gets nothing", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, { actorId: "member-other" });
  assert.equal(await repo.listAppDataTables("app-1"), null);
});

// --- App logs ---------------------------------------------------------------

function logsRepo(appRow: any, { level, actorId = "actor-app-1", appLogs, appLogsUnavailableReason, ...extra }: any = {}) {
  const access = level && actorId !== "actor-app-1"
    ? [{ app_id: "app-1", member_id: actorId, permission_level: level, granted_by_member_id: "actor-app-1" }]
    : [];
  return appsRepo(
    appsSupabase({
      seed: { apps: [appRow], app_member_access: access, teams: [{ id: "team-1", oid: "org-derived" }] },
      actorRow: { id: actorId },
    }),
    { appLogs, appLogsUnavailableReason, ...extra },
  );
}

const LIVE_APP = { ...APP_ROW, provision_status: "ready", fc_status: "live", fc_endpoint: "https://x.fcapp.run" };

test("runtime info authorizes before provider discovery and has no deployment for a new app", async () => {
  let calls = 0;
  const deps = { readRuntimeCatalog: async () => { calls++; return { candidates: [], sourceStatus: {} }; },
    readAppFunction: async () => { calls++; return {}; } };
  const stranger = logsRepo({ ...APP_ROW, created_by_actor_id: "other", visibility: "personal" },
    { actorId: "uninvited", ...deps });
  assert.equal(await stranger.getAppRuntimeInfo("app-1"), null);
  assert.equal(calls, 0);
  const owner = logsRepo({ ...APP_ROW, start_spec: null }, deps);
  const result = await owner.getAppRuntimeInfo("app-1", "java");
  assert.equal(result.currentDeployment, null);
  assert.equal(calls, 1, "catalog only; no GetFunction for a new app");
  assert.equal(result.deploymentContract.region.length > 0, true);
});

test("deploy start does not replace the last successful runtime or commit", async () => {
  const previous = { ...LIVE_APP, runtime: "node", git_commit_sha: "deadbee", fc_function_name: "live-fn",
    start_spec: APP_DECLARATION.start };
  const provider = { runtime: "custom.debian10", command: APP_DECLARATION.start.command,
    args: APP_DECLARATION.start.args, port: APP_DECLARATION.start.port,
    healthCheckPath: null, layers: ["acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3"], status: null };
  const token = preflightAppDeploy("app-1", APP_REVISION, APP_DECLARATION,
    { runtime: "node", startSpec: APP_DECLARATION.start, provider, drift: false },
    { region: "cn-hangzhou", capabilities: [] }).token;
  Object.assign(previous, { deploy_token: token });
  const repo = appsRepo(appsSupabase({ seed: { apps: [previous] } }), {
    startDeploy: async () => ({ fcFunctionName: "live-fn", fcRegion: "cn-shenzhen", image: { repository: "example" } }),
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: {
      command: APP_DECLARATION.start.command, args: APP_DECLARATION.start.args,
      port: APP_DECLARATION.start.port }, layers: provider.layers }),
  });
  await repo.deployApp("app-1", { ...APP_DEPLOY, preflightToken: token });
  await repo.updateApp("app-1", { fcStatus: "deploy_error", deployToken: token, deployError: "build failed" });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.equal(info.currentDeployment.runtime, "node");
  assert.equal(info.currentDeployment.commit, "deadbee");
  assert.equal(info.deploymentContract.method, "agent_build_to_fc_custom_runtime");
});

test("a failed first deploy has no successful deployment snapshot", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, start_spec: null, provision_status: "ready" }] } }), {
    startDeploy: async () => ({ fcFunctionName: "new-fn", fcRegion: "cn-shenzhen", image: { repository: "example" } }),
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => { throw new Error("should not read an unverified function"); },
  });
  await repo.deployApp("app-1", APP_DEPLOY);
  await repo.updateApp("app-1", { fcStatus: "deploy_error", deployToken: APP_PREFLIGHT_TOKEN, deployError: "build failed" });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.equal(info.currentDeployment, null);
  assert.equal(info.deploymentContract.method, "agent_build_to_fc_custom_runtime");
});

test("legacy success snapshot survives a failed retry without env_deployed_at", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_status: "deploy_error", env_deployed_at: null,
    fc_function_name: "old-fn", git_commit_sha: "deadbee", start_spec: {
      fcRuntime: "custom.debian10", command: ["node"], args: [], port: 3000, layers: [] } }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: {
      command: ["node"], args: [], port: 3000 }, layers: [] }),
  });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.equal(info.currentDeployment.commit, "deadbee");
  assert.equal(info.currentDeployment.drift, false);
});

test("legacy success with only fc_endpoint survives a failed retry", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_status: "deploy_error", env_deployed_at: null, start_spec: null,
    fc_endpoint: "https://live.fcapp.run", fc_function_name: "old-fn", git_commit_sha: "deadbee" }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: { port: 3000 }, layers: [] }),
  });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.ok(info.currentDeployment);
  assert.equal(info.currentDeployment.commit, "deadbee");
  assert.equal(info.currentDeployment.functionName, "old-fn");
});

test("runtime info projects safe provider fields and reports TeamClu drift", async () => {
  let seen: any;
  const row = { ...LIVE_APP, fc_function_name: "legacy-function", fc_region: "cn-shenzhen", git_commit_sha: "abc",
    env_deployed_at: "2026-09-28T00:00:00Z", runtime: "node", start_spec: {
      fcRuntime: "custom.debian10", command: ["/opt/node/bin/node"], args: ["server.js"], port: 3000,
      layers: ["Nodejs20:3"],
    } };
  const repo = logsRepo(row, {
    readRuntimeCatalog: async (_region: string, language?: string) => {
      seen = { ...seen, language };
      return { candidates: [{ name: "java11", language: "java" }], sourceStatus: { documentation: {}, officialLayers: {} } };
    },
    readAppFunction: async (name: string, region: string) => {
      seen = { ...seen, name, region };
      return { runtime: "custom.debian11", customRuntimeConfig: { command: ["/opt/node/bin/node"], args: ["server.js"], port: 3000 },
        layers: ["acs:fc:cn-shenzhen:official:layers/Nodejs20/versions/3"], status: "Active",
        environmentVariables: { API_KEY: "secret" }, customContainerConfig: { registryAuthConfig: { password: "secret" } } };
    },
  });
  const result = await repo.getAppRuntimeInfo("app-1", "java");
  assert.deepEqual(seen, { name: "legacy-function", region: "cn-shenzhen", language: "java" });
  assert.equal(result.currentDeployment.drift, true);
  assert.deepEqual(result.currentDeployment.driftFields, ["fcRuntime"]);
  assert.equal(result.currentDeployment.provider.runtime, "custom.debian11");
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal(result.capabilities.length, 1);
  assert.ok(result.observations.every((o: any) => o.language === "java"));
});

test("runtime info retains a recorded deployment when FC function is missing", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_function_name: "old", runtime: "node", start_spec: { fcRuntime: "custom", command: ["node"], args: [], port: 3000, layers: [] } }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { documentation: {}, officialLayers: {} } }),
    readAppFunction: async () => { throw Object.assign(new Error("contains secret"), { code: "FunctionNotFound" }); },
  });
  const result = await repo.getAppRuntimeInfo("app-1");
  assert.equal(result.currentDeployment.drift, true);
  assert.equal(result.currentDeployment.provider, null);
  assert.equal(JSON.stringify(result).includes("secret"), false);
  assert.equal(result.sourceStatus.provider.error, "function_missing");
});

test("runtime info reports provider read failure without leaking its message", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_function_name: "old" }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { documentation: {}, officialLayers: {} } }),
    readAppFunction: async () => { throw new Error("access key leaked by SDK"); },
  });
  const result = await repo.getAppRuntimeInfo("app-1");
  assert.equal(result.currentDeployment.provider, null);
  assert.equal(result.sourceStatus.provider.error, "provider_unavailable");
  assert.equal(result.sourceStatus.provider.observedAt, null);
  assert.deepEqual(result.sourceStatus.provider.errors, ["provider_unavailable"]);
  assert.equal(result.sourceStatus.provider.stale, false);
  assert.equal(JSON.stringify(result).includes("access key"), false);
});

test("runtime info recognizes an SDK HTTP 404 as a missing function", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_function_name: "gone" }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { documentation: {}, officialLayers: {} } }),
    readAppFunction: async () => { throw Object.assign(new Error("not found"), { statusCode: 404 }); },
  });
  const result = await repo.getAppRuntimeInfo("app-1");
  assert.equal(result.sourceStatus.provider.error, "function_missing");
  assert.equal(result.currentDeployment.drift, true);
});

test("runtime info compares a matching container deployment without drift", async () => {
  const repo = logsRepo({ ...LIVE_APP, runtime: "container", fc_function_name: "container-fn",
    start_spec: { command: ["/entrypoint"], args: ["--serve"], port: 8080, healthCheckPath: "/health" } }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { documentation: {}, officialLayers: {} } }),
    readAppFunction: async () => ({ body: { runtime: "custom-container", customContainerConfig: {
      command: ["/entrypoint"], args: ["--serve"], port: 8080, healthCheckConfig: { httpGetUrl: "/health" },
      registryConfig: { authConfig: { password: "hidden" } } }, layers: [] } }),
  });
  const result = await repo.getAppRuntimeInfo("app-1");
  assert.equal(result.currentDeployment.drift, false);
  assert.equal(result.currentDeployment.provider.healthCheckPath, "/health");
  assert.equal(JSON.stringify(result).includes("hidden"), false);
});

test("runtime info reports changed provider health check", async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_function_name: "fn", start_spec: {
    fcRuntime: "custom.debian10", command: ["node"], args: [], port: 3000,
    layers: [], healthCheckPath: "/health" } }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => ({ runtime: "custom.debian10", customRuntimeConfig: {
      command: ["node"], args: [], port: 3000, healthCheckConfig: { httpGetUrl: "/other" } }, layers: [] }),
  });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.deepEqual(info.currentDeployment.driftFields, ["healthCheckPath"]);
});

const FC_QUERY = { kind: "instance-metrics", from: "2026-12-11T09:40:00Z", to: "2026-12-11T09:45:00Z" };

test("FC telemetry requires app write access before querying the provider", async () => {
  const deps = { appFcObservability: async () => assert.fail("provider must not be called") };
  const read = logsRepo(LIVE_APP, { level: "view", actorId: "member-other", ...deps });
  await assert.rejects(() => read.getAppFcObservability("app-1", FC_QUERY), { statusCode: 403, code: "app_fc_forbidden" });
  const stranger = logsRepo(LIVE_APP, { actorId: "member-other", ...deps });
  assert.equal(await stranger.getAppFcObservability("app-1", FC_QUERY), null);
  const undeployed = logsRepo({ ...APP_ROW, fc_status: "not_deployed" }, deps);
  assert.equal((await undeployed.getAppFcObservability("app-1", FC_QUERY))?.status, "not_collected");
});

test("FC telemetry distinguishes an empty window, disabled collection, and provider denial", async () => {
  const app = { ...LIVE_APP, fc_function_name: "tc-app-legacy-name" };
  const appLogDestination = { project: "project", logstore: "app-logs" };
  const emptyReader = async (functionName: string) => {
    assert.equal(functionName, "tc-app-legacy-name");
    return { status: "no_data", items: [] };
  };
  for (const enabled of [true, false]) {
    const repo = logsRepo(app, {
      appFcObservability: emptyReader, appLogDestination,
      readAppFunction: async (name: string) => {
        assert.equal(name, "tc-app-legacy-name");
        return { logConfig: { ...appLogDestination, enableInstanceMetrics: enabled } };
      },
    });
    assert.equal((await repo.getAppFcObservability("app-1", FC_QUERY))?.status, enabled ? "no_data" : "not_collected");
  }
  const denied = logsRepo(app, {
    appFcObservability: async () => { throw Object.assign(new Error("provider says forbidden"), { code: "Unauthorized" }); },
  });
  await assert.rejects(() => denied.getAppFcObservability("app-1", FC_QUERY), {
    statusCode: 403, code: "app_fc_provider_forbidden",
  });
});

test("app logs: the function name comes off the row, and the query is clamped", async () => {
  // Clamped here rather than trusted: `limit` decides how much text lands in
  // the caller's context, and the window is bounded by what SLS still holds.
  let seen: any;
  const repo = logsRepo(
    { ...LIVE_APP, fc_function_name: "tc-app-legacy-name" },
    { appLogs: async (input: any) => { seen = input; return { items: [], truncated: false }; } },
  );
  await repo.getAppLogs("app-1", { sinceMinutes: "999999", limit: "5000", kind: "nonsense", contains: "  ", requestId: "req-A" });
  assert.equal(seen.functionName, "tc-app-legacy-name");
  assert.equal(seen.sinceMinutes, 7 * 24 * 60);
  assert.equal(seen.limit, 200);
  assert.equal(seen.kind, "app");
  assert.equal(seen.contains, null, "a blank filter is no filter, not an empty match");
  assert.equal(seen.requestId, "req-A");
});

test("app logs: a row with no recorded function name falls back to the derived one", async () => {
  let seen: any;
  const repo = logsRepo(LIVE_APP, {
    appLogs: async (input: any) => { seen = input; return { items: [], truncated: false }; },
  });
  await repo.getAppLogs("app-1", {});
  assert.equal(seen.functionName, "tc-app-app-1");
  assert.equal(seen.sinceMinutes, 30, "a caller that asks for nothing gets the last half hour");
});

test("app logs: prompt can read them, view and non-members cannot", async () => {
  // Same tier as the data browser and for the same reason: a log line carries
  // whatever the app printed, which is its users' data.
  const reader = async () => ({ items: [{ ts: "2026-09-08T00:00:00.000Z", kind: "app", level: "info", message: "hi" }], truncated: false });

  const prompt = logsRepo(LIVE_APP, { level: "prompt", actorId: "member-other", appLogs: reader });
  assert.equal(((await prompt.getAppLogs("app-1", {})) as any).items.length, 1);

  const view = logsRepo(LIVE_APP, { level: "view", actorId: "member-other", appLogs: reader });
  assert.equal(await view.getAppLogs("app-1", {}), null);

  const stranger = logsRepo(LIVE_APP, { actorId: "member-other", appLogs: reader });
  assert.equal(await stranger.getAppLogs("app-1", {}), null);
});

test("app logs: an app that was never deployed says so, rather than reading as empty", async () => {
  const repo = logsRepo({ ...APP_ROW, fc_status: null }, {
    appLogs: async () => { throw new Error("must not be called"); },
  });
  await assert.rejects(
    () => repo.getAppLogs("app-1", {}),
    (e: any) => e?.statusCode === 409 && e?.code === "app_not_deployed",
  );
});

test("app logs: an unconfigured deployment names what is missing", async () => {
  const repo = logsRepo(LIVE_APP, { appLogsUnavailableReason: "APPS_ACCESS_KEY_ID is not set" });
  await assert.rejects(
    () => repo.getAppLogs("app-1", {}),
    (e: any) => e?.statusCode === 503 && /APPS_ACCESS_KEY_ID/.test(e?.message ?? ""),
  );
});

test("app logs: a logstore that has never received a row reads as empty, not as a failure", async () => {
  // The first deploy creates the destination; nothing writes to it until the
  // app is next invoked. That window must not look like a broken feature.
  const repo = logsRepo(LIVE_APP, {
    appLogs: async () => { throw Object.assign(new Error("nope"), { code: "LogStoreNotExist" }); },
  });
  assert.deepEqual(await repo.getAppLogs("app-1", {}), { items: [], truncated: false, from: null, to: null });
});

test("app data: static and undeployed apps give distinguishable 409s", async () => {
  // The control panel shows a different sentence for each; a shared 404 would
  // make both read as "something is broken".
  const staticApp = dataRepo({ ...DEPLOYED_DATA_APP, type: "static_web" });
  await assert.rejects(
    () => staticApp.listAppDataTables("app-1"),
    (e: any) => e?.statusCode === 409 && e?.code === "app_has_no_database",
  );

  const undeployed = dataRepo({ ...DEPLOYED_DATA_APP, fc_status: null, fc_endpoint: null });
  await assert.rejects(
    () => undeployed.listAppDataTables("app-1"),
    (e: any) => e?.statusCode === 409 && e?.code === "app_not_deployed",
  );
});

test("app data: targets apps.org_id, not the team's current org", async () => {
  // Same fact as the finalize test, from the read side: teams.oid has moved on,
  // and following it would report "no tables" for an app whose data is fine.
  let seen: any;
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({ listTables: async (t: any) => { seen = t; return []; } }),
  });
  await repo.listAppDataTables("app-1");
  assert.deepEqual(seen, { orgId: "org-1", appId: "app-1", slug: "my-app" });
});

test("app data: the database is the app's own org, never derived from its team", async () => {
  let seen: any;
  const repo = dataRepo({ ...DEPLOYED_DATA_APP, org_id: "org-app" }, {
    appData: fakeAppData({ listTables: async (t: any) => { seen = t; return []; } }),
  });
  await repo.listAppDataTables("app-1");
  assert.equal(seen.orgId, "org-app");
  const orphan = dataRepo({ ...DEPLOYED_DATA_APP, org_id: null }, { appData: fakeAppData() });
  await assert.rejects(() => orphan.listAppDataTables("app-1"), (e: any) => e?.code === "app_org_unknown");
});

test("app data: an app with no org at all is a 409, not a wrong database", async () => {
  const repo = appsRepo(
    appsSupabase({
      seed: { apps: [{ ...DEPLOYED_DATA_APP, org_id: null }], teams: [] },
      actorRow: { id: "actor-app-1" },
    }),
    { appData: fakeAppData() },
  );
  await assert.rejects(
    () => repo.listAppDataTables("app-1"),
    (e: any) => e?.statusCode === 409 && e?.code === "app_org_unknown",
  );
});

test("app data: 503 names the missing variable when FC has no admin URL", async () => {
  const repo = appsRepo(
    appsSupabase({ seed: { apps: [DEPLOYED_DATA_APP] } }),
    { appDataUnavailableReason: "APPS_DB_ADMIN_URL is not set" },
  );
  await assert.rejects(
    () => repo.listAppDataTables("app-1"),
    (e: any) => e?.statusCode === 503 && /APPS_DB_ADMIN_URL/.test(e?.message ?? ""),
  );
});

test("app data: a driver error never carries the SQL or the row values out", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({
      readRows: async () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          // Not one of the constraint codes mapped to a 4xx: this exercises the
          // generic path, where only the SQLSTATE may come through.
          code: "XX000",
          query: "select * from app_x.customers where email = $1",
          parameters: ["ceo@example.com"],
          detail: "Key (email)=(ceo@example.com) already exists.",
        });
      },
    }),
  });
  await assert.rejects(
    () => repo.readAppDataRows("app-1", "items", {}),
    (e: any) =>
      e?.statusCode === 502 &&
      !/customers|ceo@example\.com|select \*/.test(`${e?.message} ${JSON.stringify(e?.details ?? {})}`),
  );
});

test("app data: a cancelled statement is a 504, not a generic failure", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({
      readRows: async () => { throw Object.assign(new Error("canceling statement"), { code: "57014" }); },
    }),
  });
  await assert.rejects(
    () => repo.readAppDataRows("app-1", "items", {}),
    (e: any) => e?.statusCode === 504 && e?.code === "query_timeout",
  );
});

test("app data: the filter is validated before it reaches the database", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({ readRows: async () => { throw new Error("must not be called"); } }),
  });
  await assert.rejects(
    () => repo.readAppDataRows("app-1", "items", { filterColumn: "note", filterOp: "; drop table items" }),
    (e: any) => e?.statusCode === 400,
  );
});

test("app data: PATCH requires a patch object", async () => {
  const repo = dataRepo(DEPLOYED_DATA_APP, {
    appData: fakeAppData({ updateRow: async () => { throw new Error("must not be called"); } }),
  });
  for (const body of [{}, { patch: "title=x" }, { patch: ["title"] }]) {
    await assert.rejects(
      () => repo.updateAppDataRow("app-1", "items", "WzFd", body),
      (e: any) => e?.statusCode === 400,
    );
  }
});

// ─── A stored token for an imported http(s) repo ────────────────────────────

const IMPORTED_HTTPS_APP = {
  ...APP_ROW,
  created_by_actor_id: "actor-app-1",
  git_remote_url: "https://github.com/owner/private.git",
  git_auth_kind: null,
};

/** Run with a sealing key configured, restoring whatever was there. */
function withAppSecretsKey(fn: () => Promise<void>) {
  return async () => {
    const prev = process.env.APP_SECRETS_ENCRYPTION_KEY;
    process.env.APP_SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
      else process.env.APP_SECRETS_ENCRYPTION_KEY = prev;
    }
  };
}

/** One fake answers both the caller's client and the service role. */
function httpsCredentialRepo(seed: any, over: any = {}) {
  const calls: any[] = [];
  const supabase = appsSupabase({ seed, calls, ...over });
  return { repo: appsRepo(supabase, { createServiceRoleClient: () => supabase }), calls };
}

test(
  "apps: a stored token for an imported https repo is handed out as its git credential",
  withAppSecretsKey(async () => {
    const { repo } = httpsCredentialRepo({ apps: [IMPORTED_HTTPS_APP] });
    const row = await repo.setAppGitHttpsCredential("app-1", { username: "me", token: "ghp_secret" });
    assert.equal(row?.gitAuthKind, "https_token");
    assert.deepEqual(await repo.getAppGitCredential("app-1"), {
      remoteUrl: IMPORTED_HTTPS_APP.git_remote_url,
      authKind: "https_token",
      username: "me",
      token: "ghp_secret",
    });
  }),
);

test(
  "apps: the stored token is sealed under its own kind, never written in the clear",
  withAppSecretsKey(async () => {
    const { repo, calls } = httpsCredentialRepo({ apps: [IMPORTED_HTTPS_APP] });
    await repo.setAppGitHttpsCredential("app-1", { username: "me", token: "ghp_secret" });
    const write = calls.find((c) => c.table === "app_secrets" && c.op === "upsert");
    assert.ok(write, "the secret was written");
    assert.equal(write.row.kind, "git_https_credential");
    assert.ok(!JSON.stringify(write.row).includes("ghp_secret"));
  }),
);

test(
  "apps: clearing the token leaves the app with no git credential",
  withAppSecretsKey(async () => {
    const { repo } = httpsCredentialRepo({ apps: [IMPORTED_HTTPS_APP] });
    await repo.setAppGitHttpsCredential("app-1", { username: "me", token: "ghp_secret" });
    const row = await repo.clearAppGitHttpsCredential("app-1");
    assert.equal(row?.gitAuthKind, null);
    assert.equal(await repo.getAppGitCredential("app-1"), null);
  }),
);

test(
  "apps: a prompt grantee cannot store or clear a repo token",
  withAppSecretsKey(async () => {
    const { repo, calls } = httpsCredentialRepo(
      {
        apps: [IMPORTED_HTTPS_APP],
        app_member_access: [{
          app_id: "app-1",
          member_id: "member-other",
          permission_level: "prompt",
          granted_by_member_id: "actor-app-1",
          created_at: "2026-08-27T00:00:00.000Z",
        }],
      },
      { actorRow: { id: "member-other" } },
    );
    assert.equal(await repo.setAppGitHttpsCredential("app-1", { username: "", token: "t" }), null);
    assert.equal(await repo.clearAppGitHttpsCredential("app-1"), null);
    assert.ok(!calls.some((c) => c.table === "app_secrets"), "nothing touched the secret");
  }),
);

test(
  "apps: a hosted repo or an ssh import cannot take a stored token",
  withAppSecretsKey(async () => {
    const hosted = httpsCredentialRepo({ apps: [GITEA_MANAGED_APP] });
    await assert.rejects(
      () => hosted.repo.setAppGitHttpsCredential("app-1", { username: "", token: "t" }),
      (e: any) => e?.statusCode === 409,
    );
    const ssh = httpsCredentialRepo({
      apps: [{ ...IMPORTED_HTTPS_APP, git_remote_url: "git@github.com:owner/private.git" }],
    });
    await assert.rejects(
      () => ssh.repo.setAppGitHttpsCredential("app-1", { username: "", token: "t" }),
      (e: any) => e?.statusCode === 400,
    );
    assert.ok(!ssh.calls.some((c) => c.table === "app_secrets"));
  }),
);

function appInsertErrors(errors: { code: string; message: string }[]) {
  const calls: any[] = [];
  const base = appsSupabase({ calls });
  let inserts = 0;
  const client = { ...base, from(table: string) {
    const query = base.from(table);
    if (table !== "apps") return query;
    const insert = query.insert;
    query.insert = (row: any) => {
      const error = errors[inserts++];
      if (error) return { select: () => ({ single: async () => ({ data: null, error }) }) };
      return insert(row);
    };
    return query;
  } };
  return { repo: appsRepo(client), calls, inserts: () => inserts };
}

const appCodeCollision = () => ({
  code: "23505", message: 'duplicate key value violates unique constraint "apps_app_code_key"',
});
const localApp = { teamId: "team-1", name: "Local", type: "static_web", localOnly: true };

test("apps: code collisions retry app insertion without duplicating the workspace", async () => {
  const { repo, calls, inserts } = appInsertErrors(Array.from({ length: 4 }, appCodeCollision));
  const app = await repo.createApp(localApp);
  assert.ok(app.id);
  assert.equal(inserts(), 5);
  assert.equal(calls.filter((c) => c.table === "workspaces" && c.op === "insert").length, 1);
  const insertedApp = calls.find((c) => c.table === "apps" && c.op === "insert");
  assert.ok(insertedApp.row.workspace_id);
  assert.equal(insertedApp.row.function_naming_mode, "app_code");
});

test("apps: code collision exhaustion never attempts a sixth insert", async () => {
  const errors = Array.from({ length: 5 }, appCodeCollision);
  const { repo, calls, inserts } = appInsertErrors(errors);
  await assert.rejects(() => repo.createApp(localApp), (error) => error === errors[4]);
  assert.equal(inserts(), 5);
  assert.equal(calls.filter((c) => c.table === "workspaces" && c.op === "insert").length, 1);
});

test("apps: slug conflict is not retried", async () => {
  const conflict = { code: "23505", message: 'duplicate key value violates unique constraint "apps_team_id_slug_key"' };
  const { repo, calls, inserts } = appInsertErrors([conflict]);
  await assert.rejects(() => repo.createApp(localApp), (error) => error === conflict);
  assert.equal(inserts(), 1);
  assert.equal(calls.filter((c) => c.table === "workspaces" && c.op === "insert").length, 1);
});

test("apps: code collision constraint with another error code is not retried", async () => {
  const failure = { code: "42501", message: 'permission denied for "apps_app_code_key"' };
  const { repo, inserts } = appInsertErrors([failure]);
  await assert.rejects(() => repo.createApp(localApp), (error) => error === failure);
  assert.equal(inserts(), 1);
});


function appCodeDeployHarness(overrides: Record<string, unknown> = {}, extra: any = {}) {
  const app = {
    ...APP_ROW, provision_status: "ready", fc_status: "live",
    fc_endpoint: "https://existing.fcapp.run", fc_function_name: "existing-function",
    start_spec: APP_DECLARATION.start, deploy_token: null,
    app_code: "k7m2q9vx4n8p", uses_app_code_domain: false, ...overrides,
  };
  const db = appsSupabase({ seed: { apps: [app] } });
  const repo = appsRepo(db, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { officialLayers: { complete: true } } }),
    readAppFunction: async () => ({
      runtime: "custom.debian10", customRuntimeConfig: APP_DECLARATION.start,
      layers: ["acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3"],
    }),
    startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: `apps/${app.id}/code.zip` }),
    finalizeDeploy: async () => ({ fcEndpoint: "https://existing.fcapp.run" }),
    ...extra,
  });
  const start = async (useAppCodeDomain?: boolean) => {
    const preflight = await repo.preflightAppDeploy(app.id, { revision: APP_REVISION, declaration: APP_DECLARATION });
    return repo.deployApp(app.id, { ...APP_DEPLOY, preflightToken: preflight.token, useAppCodeDomain });
  };
  return { db, repo, start };
}

test("apps: successful finalize records verification for status and runtime discovery", async () => {
  const { repo, start } = appCodeDeployHarness();
  const started = await start();
  const artifactVerification = {
    status: "checked", revision: APP_REVISION, target: "Linux/x86_64",
    hostOs: "macos", hostArch: "aarch64", unknownFiles: [],
  };
  const finished = await repo.finalizeDeploy("app-1", {
    ...appFinalize(started.deployToken), artifactVerification,
  });
  assert.deepEqual(finished.artifactVerification, artifactVerification);
  assert.equal(finished.deployProgress.phase, "idle");
  assert.equal(finished.deployProgress.lastPublishedRevision, APP_REVISION);
  assert.deepEqual((await repo.getApp("app-1")).artifactVerification, artifactVerification);
  const runtime = await repo.getAppRuntimeInfo("app-1");
  assert.deepEqual(runtime.currentDeployment.artifactVerification, artifactVerification);
});

test("apps: finalize rejects verification for another revision", async () => {
  const { repo, start } = appCodeDeployHarness();
  const started = await start();
  await assert.rejects(() => repo.finalizeDeploy("app-1", {
    ...appFinalize(started.deployToken),
    artifactVerification: {
      status: "checked", revision: "other", target: "Linux/x86_64", unknownFiles: [],
    },
  }), (error: any) => error.code === "artifact_verification_unknown");
});

test("apps: status exposes deploy phase without exposing the deploy bearer", async () => {
  const { repo } = appCodeDeployHarness();
  const preflight = await repo.preflightAppDeploy("app-1", {
    revision: APP_REVISION, declaration: APP_DECLARATION,
  });
  const waiting = await repo.getApp("app-1");
  assert.equal(waiting.deployProgress.phase, "preflight_pending");
  assert.equal(waiting.deployProgress.approval, "unknown");
  assert.match(preflight.attemptId, /^[0-9a-f-]{36}$/);
  assert.equal(waiting.deployProgress.attemptId, preflight.attemptId);
  const repeated = await repo.preflightAppDeploy("app-1", {
    revision: APP_REVISION, declaration: APP_DECLARATION,
  });
  assert.equal(repeated.attemptId, preflight.attemptId);
  assert.equal(JSON.stringify(waiting).includes(preflight.token), false);

  const started = await repo.deployApp("app-1", {
    ...APP_DEPLOY, preflightToken: preflight.token,
  });
  const building = await repo.getApp("app-1");
  assert.equal(building.deployProgress.phase, "build_or_upload");
  assert.equal(building.deployProgress.attemptId, preflight.attemptId);
  assert.equal(building.deployProgress.startedAt, started.updatedAt);
  assert.equal(JSON.stringify(building).includes(preflight.token), false);
});

test("apps: existing domains change only after an explicitly opted-in successful deploy", async () => {
  for (const optIn of [undefined, false, true]) {
    const { repo, start } = appCodeDeployHarness();
    const started = await start(optIn);
    assert.equal(started.usesAppCodeDomain, false, "starting a build must keep the current address");
    const finished = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
    assert.equal(finished.usesAppCodeDomain, optIn === true);
    assert.equal(finished.fcEndpoint, "https://existing.fcapp.run");
  }
});


// belayo 2026-10-27: a member the creator granted `admin` got
// `409 deploy_in_progress: app deploy state changed during preflight` on every
// try. The preflight token write ran with the caller's token, and
// `apps_update_if_creator` turned it into a zero-row UPDATE.
function adminGranteeDeployHarness(extra: any = {}, asAgent = false) {
  const app = {
    ...APP_ROW, provision_status: "ready", fc_status: "live",
    fc_endpoint: "https://existing.fcapp.run", fc_function_name: "existing-function",
    start_spec: APP_DECLARATION.start, deploy_token: null,
    app_code: "k7m2q9vx4n8p", uses_app_code_domain: false,
  };
  const access = [{ app_id: app.id, member_id: "admin-member", permission_level: "admin", granted_by_member_id: "actor-app-1" }];
  const member = { id: "admin-member", team_id: app.team_id, actor_type: "member" };
  const bot = { id: "admin-bot", team_id: app.team_id, actor_type: "agent" };
  const db = appsSupabase({
    seed: {
      apps: [app],
      app_member_access: access,
      actors: [member, bot],
      agents: [{ id: bot.id, owner_member_id: member.id, status: "active" }],
    },
    actorRow: asAgent ? bot : member,
    creatorOnlyAppUpdates: true,
  });
  const repo = appsRepo(db, {
    createServiceRoleClient: () => db.serviceRole(),
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: { officialLayers: { complete: true } } }),
    readAppFunction: async () => ({
      runtime: "custom.debian10", customRuntimeConfig: APP_DECLARATION.start,
      layers: ["acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3"],
    }),
    startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: `apps/${app.id}/code.zip` }),
    finalizeDeploy: async () => ({ fcEndpoint: "https://existing.fcapp.run" }),
    ...extra,
  });
  return { app, repo };
}

for (const asAgent of [false, true]) {
  test(`apps: ${asAgent ? "an admin grantee's agent" : "an admin grantee"} can edit settings and deploy end to end`, async () => {
    const { app, repo } = adminGranteeDeployHarness({}, asAgent);
    assert.equal((await repo.updateApp(app.id, { authAudience: "org" }))?.authAudience, "org");
    const preflight = await repo.preflightAppDeploy(app.id, { revision: APP_REVISION, declaration: APP_DECLARATION });
    assert.ok(preflight?.token, "preflight must record its token");
    const started = await repo.deployApp(app.id, { ...APP_DEPLOY, preflightToken: preflight.token });
    assert.equal(started.fcStatus, "awaiting_build");
    const finished = await repo.finalizeDeploy(app.id, appFinalize(started.deployToken));
    assert.equal(finished.fcStatus, "live");
    assert.equal((await repo.getApp(app.id)).fcStatus, "live");
  });
}

test("apps: an admin grantee's failed deploy is recorded, not stranded", async () => {
  const { app, repo } = adminGranteeDeployHarness({
    finalizeDeploy: async () => { throw new Error("deployment failed"); },
  });
  const preflight = await repo.preflightAppDeploy(app.id, { revision: APP_REVISION, declaration: APP_DECLARATION });
  const started = await repo.deployApp(app.id, { ...APP_DEPLOY, preflightToken: preflight.token });
  await assert.rejects(() => repo.finalizeDeploy(app.id, appFinalize(started.deployToken)), /deployment failed/);
  assert.equal((await repo.getApp(app.id)).fcStatus, "deploy_error");
});

test("apps: failed opted-in deploy preserves the legacy domain", async () => {
  const { repo, start } = appCodeDeployHarness({}, {
    finalizeDeploy: async () => { throw new Error("deployment failed"); },
  });
  const started = await start(true);
  await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(started.deployToken)), /deployment failed/);
  const app = await repo.getApp("app-1");
  assert.equal(app.usesAppCodeDomain, false);
  assert.equal(app.fcEndpoint, "https://existing.fcapp.run");
});

test("apps: existing undeployed apps do not silently opt into code domains", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW,
    provision_status: "ready", app_code: "k7m2q9vx4n8p", uses_app_code_domain: false,
    fc_endpoint: null,
  }] } }), {
    startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip" }),
    finalizeDeploy: async () => ({ fcEndpoint: "https://existing.fcapp.run" }),
  });
  const started = await repo.deployApp("app-1", APP_DEPLOY);
  const finished = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
  assert.equal(finished.usesAppCodeDomain, false);
});

test("apps: unchecked retry does not inherit a failed domain switch", async () => {
  let attempts = 0;
  const { repo, db, start } = appCodeDeployHarness({}, {
    finalizeDeploy: async () => {
      if (++attempts === 1) throw new Error("first attempt failed");
      return { fcEndpoint: "https://existing.fcapp.run" };
    },
  });
  const first = await start(true);
  assert.equal((await db.from("apps").select("*").eq("id", "app-1").maybeSingle()).data.deploy_use_app_code_domain, true);
  await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(first.deployToken)), /first attempt failed/);
  // The in-memory query double does not run clear_failed_app_deploy. Apply
  // that database trigger's cleanup before exercising a fresh preflight.
  await db.from("apps").update({ deploy_token: null, deploy_started_at: null }).eq("id", "app-1");
  const retry = await start(false);
  await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(first.deployToken)),
    (e: any) => e.code === "deploy_token_mismatch" && e.statusCode === 409);
  const live = await repo.finalizeDeploy("app-1", appFinalize(retry.deployToken));
  assert.equal(live.usesAppCodeDomain, false);
  assert.equal((await db.from("apps").select("*").eq("id", "app-1").maybeSingle()).data.deploy_use_app_code_domain, null);
  await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(retry.deployToken)),
    (e: any) => e.code === "deploy_token_mismatch" && e.statusCode === 409);
});

test("apps: code domain choice rejects non-booleans before provisioning", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
    startDeploy: async () => { assert.fail("invalid choice reached provisioning"); },
  });
  for (const value of ["true", "false", 1, null]) {
    await assert.rejects(() => repo.deployApp("app-1", { ...APP_DEPLOY, useAppCodeDomain: value as any }),
      (e: any) => e.code === "validation_failed" && e.statusCode === 400);
  }
});

test("apps: already active code domain never reverts on unchecked or omitted deploys", async () => {
  for (const choice of [undefined, false]) {
    const db = appsSupabase({ seed: { apps: [{ ...APP_ROW,
      provision_status: "ready", app_code: "k7m2q9vx4n8p", uses_app_code_domain: true,
    }] } });
    const repo = appsRepo(db, {
      startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip" }),
      finalizeDeploy: async () => ({ fcEndpoint: "https://existing.fcapp.run" }),
    });
    const started = await repo.deployApp("app-1", { ...APP_DEPLOY, useAppCodeDomain: choice });
    assert.equal(started.usesAppCodeDomain, true);
    const live = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
    assert.equal(live.usesAppCodeDomain, true);
  }
});

test("apps: platform auth env follows the persisted attempt domain choice", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  const authBase = process.env.AUTH_BASE_URL;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  process.env.AUTH_BASE_URL = "https://login.example.com";
  try {
    for (const choice of [false, true]) {
      const db = appsSupabase({ seed: { apps: [{ ...APP_ROW,
        provision_status: "ready", app_code: "k7m2q9vx4n8p", uses_app_code_domain: false, auth_mode: "platform",
      }] } });
      let deployedEnv: any;
      const repo = appsRepo(db, {
        startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip" }),
        finalizeDeploy: async ({ platformAuthEnv }: any) => {
          deployedEnv = platformAuthEnv;
          assert.equal((await repo.getApp("app-1")).usesAppCodeDomain, false);
          return { fcEndpoint: "https://existing.fcapp.run" };
        },
      });
      const started = await repo.deployApp("app-1", { ...APP_DEPLOY, useAppCodeDomain: choice });
      // A finalize body cannot override the native-approved choice on the token.
      await repo.finalizeDeploy("app-1", { ...appFinalize(started.deployToken), useAppCodeDomain: !choice } as any);
      assert.equal(deployedEnv.APP_PUBLIC_URL, choice
        ? "https://a-k7m2q9vx4n8p.apps.example.com"
        : "https://my-app-app-1.apps.example.com");
    }
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
    if (authBase === undefined) delete process.env.AUTH_BASE_URL;
    else process.env.AUTH_BASE_URL = authBase;
  }
});

test("apps: domain gate treats absent mode as legacy even when a raw code is present", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  const authBase = process.env.AUTH_BASE_URL;
  process.env.AUTH_BASE_URL = "https://login.example.com";
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  try {
    const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW,
      provision_status: "ready", app_code: "k7m2q9vx4n8p", auth_mode: "platform",
    }] } }), {
      startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip" }),
      finalizeDeploy: async () => ({ fcEndpoint: "https://existing.fcapp.run" }),
    });
    const started = await repo.deployApp("app-1", APP_DEPLOY);
    const live = await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
    assert.equal(live.usesAppCodeDomain, false);
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
    if (authBase === undefined) delete process.env.AUTH_BASE_URL;
    else process.env.AUTH_BASE_URL = authBase;
  }
});

test("apps: code domain finalize cannot overwrite a replacement deployToken", async () => {
  for (const fails of [false, true]) {
    const db = appsSupabase({ seed: { apps: [{ ...APP_ROW,
      provision_status: "ready", app_code: "k7m2q9vx4n8p", uses_app_code_domain: false,
    }] } });
    const repo = appsRepo(db, {
      startDeploy: async () => ({ fcFunctionName: "existing-function", fcRegion: "cn-hangzhou", ossObjectName: "apps/app-1/code.zip" }),
      finalizeDeploy: async () => {
        // A timed-out finalizer can finish after a newer attempt owns the row.
        await db.from("apps").update({ deploy_token: "replacement-token", deploy_use_app_code_domain: false,
          fc_status: "awaiting_build" }).eq("id", "app-1").select("*").maybeSingle();
        if (fails) throw new Error("old finalizer failed");
        return { fcEndpoint: "https://existing.fcapp.run" };
      },
    });
    const started = await repo.deployApp("app-1", { ...APP_DEPLOY, useAppCodeDomain: true });
    await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(started.deployToken)));
    const row = (await db.from("apps").select("*").eq("id", "app-1").maybeSingle()).data;
    assert.equal(row.deploy_token, "replacement-token");
    assert.equal(row.deploy_use_app_code_domain, false);
    assert.equal(row.fc_status, "awaiting_build");
    assert.equal(row.uses_app_code_domain, false);
  }
});

test("apps: code domain remains active when finalizing an older attempt without a choice", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  const authBase = process.env.AUTH_BASE_URL;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  process.env.AUTH_BASE_URL = "https://login.example.com";
  try {
    for (const requested of [null, false]) {
      let deployedEnv: any;
      const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW,
        provision_status: "ready", app_code: "k7m2q9vx4n8p", uses_app_code_domain: true,
        deploy_use_app_code_domain: requested, deploy_token: APP_PREFLIGHT_TOKEN, fc_status: "awaiting_build",
        fc_function_name: "existing-function", auth_mode: "platform",
      }] } }), {
        finalizeDeploy: async ({ platformAuthEnv }: any) => {
          deployedEnv = platformAuthEnv;
          return { fcEndpoint: "https://existing.fcapp.run" };
        },
      });
      const live = await repo.finalizeDeploy("app-1", appFinalize(APP_PREFLIGHT_TOKEN));
      assert.equal(live.usesAppCodeDomain, true);
      assert.equal(deployedEnv.APP_PUBLIC_URL, "https://a-k7m2q9vx4n8p.apps.example.com");
    }
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
    if (authBase === undefined) delete process.env.AUTH_BASE_URL;
    else process.env.AUTH_BASE_URL = authBase;
  }
});

test("apps: successful domain activation invalidates both cached host aliases", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  __resetVanityCache();
  try {
    const id = "18e4ecad-6189-495b-a873-7fe09179a5f5";
    const { db, repo, start } = appCodeDeployHarness({ id, slug: "shop", fc_endpoint: "https://old.fcapp.run" }, {
      finalizeDeploy: async () => ({ fcEndpoint: "https://new.fcapp.run" }),
    });
    const lookup = makeVanityLookup({ getServiceRoleClient: () => db });
    assert.equal((await lookup("shop-18e4ecad.apps.example.com"))?.fcEndpoint, "https://old.fcapp.run");
    assert.equal(await lookup("a-k7m2q9vx4n8p.apps.example.com"), null);
    const started = await start(true);
    await repo.finalizeDeploy(id, appFinalize(started.deployToken));
    for (const host of ["shop-18e4ecad.apps.example.com", "a-k7m2q9vx4n8p.apps.example.com"]) {
      assert.equal((await lookup(host))?.fcEndpoint, "https://new.fcapp.run");
    }
  } finally {
    __resetVanityCache();
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  }
});

test("apps: app responses expose a candidate code URL while publicUrl follows active mode", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  try {
    for (const [mode, storedCode] of [false, true, undefined].flatMap(mode => ["k7m2q9vx4n8p", "a-k7m2q9vx4n8p"].map(code => [mode, code] as const))) {
      const calls: any[] = [];
      const row = { ...APP_ROW, id: "18e4ecad-6189-495b-a873-7fe09179a5f5", slug: "shop", app_code: storedCode, uses_app_code_domain: mode };
      const repo = appsRepo(appsSupabase({ calls, seed: { apps: [row] } }));
      const app = await repo.getApp(row.id);
      assert.equal(app.appCode, "a-k7m2q9vx4n8p");
      assert.equal(app.usesAppCodeDomain, mode === true);
      assert.equal(app.appCodeUrl, "https://a-k7m2q9vx4n8p.apps.example.com");
      assert.equal(app.publicUrl, mode ? "https://a-k7m2q9vx4n8p.apps.example.com" : "https://shop-18e4ecad.apps.example.com");
      const columns = calls.find((call) => call.table === "apps" && call.op === "select").columns.split(",").map((column: string) => column.trim());
      assert.ok(columns.includes("app_code"));
      assert.ok(columns.includes("uses_app_code_domain"));
    }
    delete process.env.APPS_PUBLIC_DOMAIN;
    const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, app_code: "k7m2q9vx4n8p", uses_app_code_domain: true }] } }));
    const app = await repo.getApp(APP_ROW.id);
    assert.equal(app.appCode, "a-k7m2q9vx4n8p");
    assert.equal(app.appCodeUrl, null);
    assert.equal(app.publicUrl, null);
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  }
});


// Task 3: repository read and cache boundaries.
import { makeVanityLookup, __resetVanityCache } from "../src/lib/apps-vanity.js";

test("apps: saving auth settings invalidates the active code and legacy aliases", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  const id = "18e4ecad-6189-495b-a873-7fe09179a5f5";
  const calls: any[] = [];
  const db = appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, id, slug: "shop", app_code: "k7m2q9vx4n8p", uses_app_code_domain: true }] } });
  const repo = appsRepo(db, { createServiceRoleClient: () => db });
  const lookup = makeVanityLookup({ getServiceRoleClient: () => db });
  __resetVanityCache();
  try {
    const hosts = ["shop-18e4ecad.apps.example.com", "a-k7m2q9vx4n8p.apps.example.com"];
    for (const host of hosts) assert.equal((await lookup(host))?.authMode, "none");
    await repo.updateApp(id, { authMode: "platform" });
    for (const host of hosts) assert.equal((await lookup(host))?.authMode, "platform", "no stale auth settings on either alias");
    const selected = calls.find(c => c.table === "apps" && c.op === "select" && c.columns.includes("provision_status"));
    assert.ok(selected.columns.includes("app_code"));
    assert.ok(selected.columns.includes("uses_app_code_domain"));
  } finally {
    __resetVanityCache();
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  }
});

test("apps: custom-domain responses propagate the stored code mode into CNAME records", async () => {
  const previous = process.env.APPS_PUBLIC_DOMAIN;
  process.env.APPS_PUBLIC_DOMAIN = "apps.example.com";
  try {
    for (const mode of [undefined, false, true]) {
      const calls: any[] = [];
      const db = appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, id: "18e4ecad-6189-495b-a873-7fe09179a5f5", slug: "shop", app_code: "k7m2q9vx4n8p", uses_app_code_domain: mode }] } });
      const repo = appsRepo(db);
      const result = await repo.setAppCustomDomain("18e4ecad-6189-495b-a873-7fe09179a5f5", "shop.example.org");
      assert.equal(result.dns[0].value, mode === true ? "a-k7m2q9vx4n8p.apps.example.com" : "shop-18e4ecad.apps.example.com");
      for (const call of calls.filter(c => c.columns !== APP_ENVIRONMENT_COLUMNS && c.table === "apps" && ["select", "update.select"].includes(c.op) && c.columns !== "*")) {
        assert.ok(call.columns.includes("app_code"));
        assert.ok(call.columns.includes("uses_app_code_domain"));
      }
    }
  } finally {
    if (previous === undefined) delete process.env.APPS_PUBLIC_DOMAIN;
    else process.env.APPS_PUBLIC_DOMAIN = previous;
  }
});
// ── getHomeOrgId: the login chooser's narrowing hint ─────────────────────────

function homeOrgRepo(row: any, { uid = "u1", sharedOrg = "org-shared" } = {}) {
  const seen: any[] = [];
  const query: any = {
    select() { return query; },
    eq(c: string, v: any) { seen.push([c, v]); return query; },
    is() { return query; },
    async maybeSingle() { return { data: row, error: null }; },
  };
  const admin = { schema: (s: string) => { seen.push(["schema", s]); return { from: () => query }; } };
  const supabase = { auth: { async getUser() { return { data: { user: uid ? { id: uid } : null }, error: null }; } } };
  process.env.DEFAULT_ORG_ID = sharedOrg;
  return { repo: createRepo(supabase, { createServiceRoleClient: () => admin }) as any, seen };
}

test("getHomeOrgId returns the caller's own org", async () => {
  const { repo, seen } = homeOrgRepo({ org_id: "org-banana", admin_type: 3 });
  try {
    assert.equal(await repo.getHomeOrgId(), "org-banana");
    assert.deepEqual(seen.filter(([c]) => c === "id" || c === "schema"), [["schema", "public"], ["id", "u1"]]);
  } finally { delete process.env.DEFAULT_ORG_ID; }
});

test("getHomeOrgId is null for a non-employee stamped with the shared tenant", async () => {
  const { repo } = homeOrgRepo({ org_id: "org-shared", admin_type: 1 });
  try { assert.equal(await repo.getHomeOrgId(), null); } finally { delete process.env.DEFAULT_ORG_ID; }
});

test("getHomeOrgId keeps the shared tenant for its own employees", async () => {
  const { repo } = homeOrgRepo({ org_id: "org-shared", admin_type: 4 });
  try { assert.equal(await repo.getHomeOrgId(), "org-shared"); } finally { delete process.env.DEFAULT_ORG_ID; }
});

test("getHomeOrgId is null when there is no users row", async () => {
  const { repo } = homeOrgRepo(null);
  try { assert.equal(await repo.getHomeOrgId(), null); } finally { delete process.env.DEFAULT_ORG_ID; }
});


const authInfoCatalog={organization:{id:"org-1",name:"Organization"},roles:[{id:"review",code:"reviewer",name:"Reviewer",status:"active",is_system:false,sort:1},{id:"old",code:"old",name:"Old",status:"inactive",is_system:false,sort:2}]};
function authInfoRepo({appOrg="org-1", teamOrg="org-1", member=true, rolesError=null, appVisible=true, authRules: authRules = [{path:"/staff",auth:"required",audience:"org"}], catalog=authInfoCatalog as any, catalogError=null as any, orgRows=[{id:"org-1",name:"Organization"}], roleRows=[{id:"review",org_id:"org-1",code:"reviewer",name:"Reviewer",status:"active"},{id:"old",code:"old",status:"inactive"}]}={}) {
 const calls=[]; const rpcCalls=[];
 const client=fakeSupabase({tableCalls:calls, rpcCalls, rpcData:{caller_app_access:[{level:"admin",delegated:false,is_creator:true}]}, auth:{getUser:async()=>({data:{user:{id:"user"}},error:null})}, tableData:{apps:appVisible?[{app_code:"a-k7m2q9vx4n8p",id:"app",team_id:"team",org_id:appOrg,auth_mode:"platform",auth_scope:"paths",auth_audience:"org",auth_rules:authRules}]:[], teams:[{id:"team",oid:teamOrg}],app_links:[{app_id:"app",team_id:"team",workspace_id:null,created_by_actor_id:null}],actors:member?[{id:"actor",user_id:"user",team_id:"team"}]:[],orgs:orgRows,roles:roleRows}, tableErrors:{roles:rolesError}});
 const rpc=client.rpc.bind(client);
 client.rpc=async(name,args)=>{
  if(name!=="app_org_catalog") return rpc(name,args);
  rpcCalls.push({name,args});
  return catalogError?{data:null,error:catalogError}:{data:catalog,error:null};
 };
 const repo=createRepo(client);
 return {repo,calls,rpcCalls};
}
test("auth_info_checks_app_and_catalog_visibility",async()=>{
 // Seeing the app is the gate (RLS: amux.caller_apps(), which requires
 // membership of the app's org); a member of another team of that org who
 // sees it gets the org's catalog (P2.3).
 const {repo}=authInfoRepo({member:false});
 assert.deepEqual((await repo.getAppAuthInfo("app")).organization,{id:"org-1",name:"Organization"});
 const hidden=authInfoRepo({appVisible:false});
 await assert.rejects(hidden.repo.getAppAuthInfo("app"),(e: any)=>e.statusCode===404);
 assert.equal(hidden.rpcCalls.some(c=>c.name==="app_org_catalog"),false);
 assert.equal(hidden.calls.some(c=>c.table==="roles"),false);
});
test("auth info aggregates only the active application organization catalog",async()=>{
 const {repo,calls,rpcCalls}=authInfoRepo();
 const info=await repo.getAppAuthInfo("app");
 assert.deepEqual(info.organization,{id:"org-1",name:"Organization"});
 assert.deepEqual(info.roles,[{id:"review",code:"reviewer",name:"Reviewer",status:"active"}]);
 assert.deepEqual(info.authRules,[{path:"/staff",auth:"required",audience:"org"}]);
 assert.equal(calls.some(c=>c.table==="org_roles_users"),false);
 assert.deepEqual(rpcCalls.filter(c=>c.name==="app_org_catalog").map(c=>c.args),[{p_app_id:"app"}]);
});
test("auth info does not depend on the RLS of public.orgs/roles (#2404)",async()=>{
 // Belayo: saas-mono's policies hide both tables from a non-admin caller.
 const {repo,calls}=authInfoRepo({orgRows:[],roleRows:[]});
 const info=await repo.getAppAuthInfo("app");
 assert.deepEqual(info.organization,{id:"org-1",name:"Organization"});
 assert.deepEqual(info.roles.map(r=>r.code),["reviewer"]);
 assert.equal(calls.some(c=>c.table==="orgs"||c.table==="roles"),false);
});
test("auth info is not found when the catalog function says the caller does not see the app",async()=>{
 const {repo}=authInfoRepo({catalog:null});
 await assert.rejects(repo.getAppAuthInfo("app"),(e: any)=>e.statusCode===404);
});
test("auth info falls back to caller-scoped reads before the catalog migration",async()=>{
 const missing={code:"PGRST202",message:"Could not find the function amux.app_org_catalog"};
 const {repo,calls}=authInfoRepo({catalogError:missing});
 const info=await repo.getAppAuthInfo("app");
 assert.deepEqual(info.organization,{id:"org-1",name:"Organization"});
 assert.deepEqual(info.roles.map(r=>r.code),["reviewer"]);
 assert.ok(calls.some(c=>c.table==="roles" && c.op==="eq" && c.column==="org_id" && c.value==="org-1"));
 const hiddenOrg=authInfoRepo({catalogError:missing,orgRows:[]});
 await assert.rejects(hiddenOrg.repo.getAppAuthInfo("app"),(e: any)=>e.statusCode===503 && e.code==="app_org_unavailable");
});
test("auth info reads the app's org, not its team's, and propagates directory failures",async()=>{
 const moved=authInfoRepo({appOrg:"org-1",teamOrg:"other"});
 assert.equal((await moved.repo.getAppAuthInfo("app")).organization.id,"org-1");
 const error=Object.assign(new Error("catalog unavailable"),{code:"upstream"});
 await assert.rejects(authInfoRepo({catalogError:error}).repo.getAppAuthInfo("app"),e=>e===error);
 const missing={code:"42883",message:"function does not exist"};
 await assert.rejects(authInfoRepo({catalogError:missing,rolesError:error}).repo.getAppAuthInfo("app"),e=>e===error);
});
test("auth info with no org on the app is unconfigured (never derived from the team)",async()=>{
 const {repo,calls}=authInfoRepo({appOrg:null,teamOrg:"org-1"});
 const info=await repo.getAppAuthInfo("app");
 assert.equal(info.organization,null);
 assert.equal(info.organizationStatus,"unconfigured");
 assert.deepEqual(info.roles,[]);
 assert.equal(calls.some(c=>c.table==="roles"),false);
});

test("auth info never normalizes malformed stored rules into an empty rule list",async()=>{
 const {repo}=authInfoRepo({authRules:{broken:true} as any});
 await assert.rejects(repo.getAppAuthInfo("app"),(error:any)=>error.statusCode===503);
});


test("origin config failure prevents preflight, deploy and finalize database writes", async () => {
  for (const phase of ["preflight", "deploy", "finalize"]) {
    const calls: any[] = [];
    const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready", fc_status: phase === "finalize" ? "awaiting_build" : null, fc_function_name: "fn", deploy_token: APP_PREFLIGHT_TOKEN }] } }), {
      readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
      validateAppOrigin: () => { throw Object.assign(new Error("origin security unavailable: originAuth"), { statusCode: 503, code: "origin_security_unavailable" }); },
      startDeploy: async () => { throw new Error("must not mint"); },
      finalizeDeploy: async () => { throw new Error("must not publish"); },
    });
    await assert.rejects(() => phase === "preflight" ? repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION })
      : phase === "deploy" ? repo.deployApp("app-1", APP_DEPLOY) : repo.finalizeDeploy("app-1", appFinalize(APP_PREFLIGHT_TOKEN)),
      (error: any) => error.statusCode === 503 && error.code === "origin_security_unavailable");
    assert.deepEqual(calls.filter(c => c.table === "apps" && c.op === "update"), [], phase);
  }
});

test("app status adds readonly origin evidence without exposing auth config", async () => {
  const calls: any[] = [];
  const app = { ...APP_ROW, fc_endpoint: "http://old.origins.test", fc_function_name: "legacy-fn" };
  const repo = appsRepo(appsSupabase({ calls, seed: { apps: [app] } }), {
    readAppOriginSecurity: async (row: any) => {
      assert.equal(row.slug, app.slug);
      return { status: "legacy_unverified", internetUrlDisabled: false, customDomainAuth: "none", httpsOnly: false, driftFields: ["extraHttpTriggers", "SECRET"], privateKey: "SECRET" };
    },
  });
  const status = await repo.getApp("app-1");
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.deepEqual(status.originSecurity, { status: "legacy_unverified", internetUrlDisabled: false, customDomainAuth: "none", httpsOnly: false, driftFields: ["extraHttpTriggers"] });
  assert.deepEqual(info.originSecurity, status.originSecurity);
  assert.equal(status.fcEndpoint, app.fc_endpoint);
  assert.equal(JSON.stringify({ status, info }).includes("SECRET"), false);
  assert.equal(calls.some(c => c.op === "update"), false);
  assert.ok(calls.some(c => c.op === "select" && c.table === "apps" && c.columns.includes("fc_endpoint") && c.columns.includes("slug")));
});


test("extra HTTP triggers and unsafe aliases block preflight and deploy without state writes", async () => {
  for (const field of ["extraHttpTriggers", "customDomainAliases"]) {
    for (const phase of ["preflight", "deploy"]) {
      const calls: any[] = [];
      const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
        readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
        readAppOriginSecurity: async () => ({ status: "legacy_unverified", driftFields: [field] }),
        startDeploy: async () => { throw new Error("must not mint"); },
      });
      await assert.rejects(() => phase === "preflight" ? repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION }) : repo.deployApp("app-1", APP_DEPLOY),
        (error: any) => error.statusCode === 409 && error.code === "origin_security_drift" && error.message.includes(field));
      assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false);
    }
  }
});

test("legacy standard trigger and domain drift remains eligible for a normal redeploy", async () => {
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready" }] } }), {
    readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
    readAppOriginSecurity: async () => ({ status: "legacy_unverified", internetUrlDisabled: false, customDomainAuth: "none", httpsOnly: false, driftFields: ["disableURLInternet", "protocol", "authConfig.authType"] }),
  });
  const result = await repo.preflightAppDeploy("app-1", { revision: APP_REVISION, declaration: APP_DECLARATION });
  assert.equal(result.preview.originSecurity.status, "legacy_unverified");
  assert.equal(result.preview.originSecurity.internetUrlDisabled, false);
});

test("production config validator prevents token reservation for missing config and invalid target", async () => {
  const id = "76af539e-5341-4e96-bda7-6c8dacf2b092";
  for (const failure of [...Object.keys(ORIGIN_ENV), "hostname", "invalidRouteDomain", "keyring", "appId"]) {
    const restore = installOriginEnv();
    try {
      if (failure in ORIGIN_ENV) delete process.env[failure];
      if (failure === "invalidRouteDomain") process.env.APPS_FC_ROUTE_DOMAIN = "invalid..test";
      if (failure === "keyring") process.env.APPS_FC_ORIGIN_KEYRING = "SECRET_INVALID_KEYRING";
      const calls: any[] = [];
      const appId = failure === "appId" ? "invalid-id" : id;
      const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, id: appId, slug: failure === "hostname" ? "x".repeat(200) : "app-a", provision_status: "ready", deploy_token: null }] } }), { validateAppOrigin: undefined });
      await assert.rejects(() => repo.preflightAppDeploy(appId, { revision: APP_REVISION, declaration: APP_DECLARATION }),
        (error: any) => error.statusCode === 503 && error.code === "origin_security_unavailable" && !error.message.includes("SECRET"));
      assert.equal(calls.some(c => c.table === "apps" && c.op === "update"), false, failure);
    } finally { restore(); }
  }
});

test("production deploy and finalize recheck origin configuration removed after successful preflight", async () => {
  for (const phase of ["deploy", "finalize"]) {
    const restore = installOriginEnv();
    try {
      const id = "76af539e-5341-4e96-bda7-6c8dacf2b092";
      const calls: any[] = [];
      const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, id, slug: "app-a", provision_status: "ready", deploy_token: null, fc_function_name: "fn" }] } }), {
        validateAppOrigin: undefined,
        readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
        startDeploy: async () => ({ fcFunctionName: "fn", fcRegion: "cn-hangzhou" }),
        finalizeDeploy: async () => { throw new Error("must not publish"); },
      });
      const preflight = await repo.preflightAppDeploy(id, { revision: APP_REVISION, declaration: APP_DECLARATION });
      assert.ok(preflight.token);
      if (phase === "finalize") await repo.deployApp(id, { ...APP_DEPLOY, preflightToken: preflight.token });
      const beforeWrites = calls.filter(c => c.table === "apps" && c.op === "update").length;
      delete process.env.APPS_FC_ORIGIN_KEYRING;
      await assert.rejects(() => phase === "deploy" ? repo.deployApp(id, { ...APP_DEPLOY, preflightToken: preflight.token })
        : repo.finalizeDeploy(id, { ...appFinalize(preflight.token) }),
        (error: any) => error.code === "origin_security_unavailable" && error.statusCode === 503);
      assert.equal(calls.filter(c => c.table === "apps" && c.op === "update").length, beforeWrites);
    } finally { restore(); }
  }
});


test("origin verification failure never commits Live status, endpoint or revision and records a safe retryable error", async () => {
  for (const code of ["origin_security_drift", "origin_security_unavailable"]) {
    const calls: any[] = [];
    const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, provision_status: "ready", fc_status: "awaiting_build", fc_function_name: "fn", git_commit_sha: "old-revision" }] } }), {
      finalizeDeploy: async () => { throw new ApiError(code === "origin_security_drift" ? 409 : 503, code, "origin security: routeConfig"); },
    });
    await assert.rejects(() => repo.finalizeDeploy("app-1", appFinalize(APP_PREFLIGHT_TOKEN)), (error: any) => error.code === code);
    const writes = calls.filter(c => c.table === "apps" && c.op === "update").map(c => c.row);
    assert.deepEqual(writes.map(row => row.fc_status), ["deploying", "deploy_error"]);
    assert.equal(writes.some(row => "fc_endpoint" in row || "git_commit_sha" in row || "start_spec" in row), false);
    const status = await repo.getApp("app-1");
    assert.equal(status.gitCommitSha, "old-revision");
    assert.equal(status.fcStatus, "deploy_error");
    // Actual token/lifecycle cleanup is enforced by the database trigger;
    // this repository fixture verifies attribution of the failure write.
    assert.ok(calls.some(c => c.table === "apps" && c.op === "update.eq" && c.column === "deploy_token" && c.value === APP_PREFLIGHT_TOKEN));
  }
});

test('undeploy rejects prompt collaborators before any service mutation', async () => {
 const calls:any[]=[]; const service=()=>{throw new Error('must not create service client')};
 const repo=appsRepo(appsSupabase({calls,seed:{apps:[{...APP_ROW,created_by_actor_id:'another',fc_status:'live'}],app_member_access:[{app_id:'app-1',member_id:'actor-app-1',permission_level:'prompt'}]}}),{createServiceRoleClient:service});
 assert.equal(await repo.undeployApp('app-1'),null);
 assert.equal(calls.filter(c=>['update','delete','insert'].includes(c.op)).length,0);
});

test('undeploy only queues lifecycle cleanup and preserves app data and workspace', async () => {
 const calls:any[]=[];const supabase=appsSupabase({calls,seed:{apps:[{...APP_ROW,fc_status:'live',git_commit_sha:'last-live'}]}});
 const repo=appsRepo(supabase);const result=await repo.undeployApp('app-1');
 assert.equal(result.operation.status,'pending');assert.equal(result.app.gitCommitSha,'last-live');
 assert.equal(result.app.workspaceId,'ws-1');
 assert.equal(calls.filter(c=>['update','delete','insert'].includes(c.op)).length,0);
});

test('undeploy first reclaims a deploy abandoned in deploying, then queues cleanup', async () => {
 const db=appsSupabase({seed:{apps:[{...APP_ROW,fc_status:'deploying',deploy_token:APP_PREFLIGHT_TOKEN,deploy_started_at:'2020-01-01T00:00:00Z'}]}});
 const {data:operation}=await db.rpc('begin_app_lifecycle',{p_app_id:'app-1',p_kind:'deploy',p_token:APP_PREFLIGHT_TOKEN});
 operation.in_flight=true; operation.updated_at='2020-01-01T00:05:00Z';
 const result=await appsRepo(db).undeployApp('app-1');
 assert.equal(result.operation.status,'pending');
 const deploy=(await db.from('app_lifecycle_operations').select('*').eq('id',operation.id).maybeSingle()).data;
 assert.equal(deploy.status,'succeeded'); assert.equal(deploy.in_flight,false);
});

test('undeploy leaves a recently claimed finalize alone and stays refused', async () => {
 const db=appsSupabase({seed:{apps:[{...APP_ROW,fc_status:'deploying',deploy_token:APP_PREFLIGHT_TOKEN,deploy_started_at:'2020-01-01T00:00:00Z'}]}});
 const {data:operation}=await db.rpc('begin_app_lifecycle',{p_app_id:'app-1',p_kind:'deploy',p_token:APP_PREFLIGHT_TOKEN});
 operation.in_flight=true; operation.updated_at=new Date().toISOString();
 await assert.rejects(()=>appsRepo(db).undeployApp('app-1'),(e:any)=>e.code==='lifecycle_conflict');
 assert.equal(operation.status,'pending');
});

for (const fcStatus of ["live", "deploy_error", "uninstalling", "uninstall_failed"]) {
 test(`apps: delete refuses ${fcStatus} until manual uninstall succeeds`, async () => {
  const calls:any[]=[];
  const admin=appsSupabase({calls,seed:{apps:[{...GITEA_MANAGED_APP,fc_status:fcStatus}]}});
  const repo=appsRepo(admin,{createServiceRoleClient:()=>admin});
  await assert.rejects(()=>repo.deleteApp("app-1"),(e:any)=>e.code==="app_uninstall_required");
  assert.equal(calls.some(c=>c.table==="apps"&&c.op==="delete"),false);
 });
}

for (const fcStatus of ["uninstalled", "awaiting_build", "building", "deploying", "deploy_error"]) {
 test(`runtime info preserves completed uninstall evidence while ${fcStatus}`, async () => {
  const repo = logsRepo({ ...LIVE_APP, fc_function_name: "tc-app-app-1", fc_status: fcStatus, runtime: "node", start_spec: APP_DECLARATION.start,
    env_deployed_at: "2026-10-05T00:00:00Z",
    undeploy_operation: { id: "cleanup-1", status: "succeeded", updatedAt: "2026-10-06T00:00:00Z" } }, {
    readRuntimeCatalog: async () => ({ candidates: [], sourceStatus: {} }),
    readAppFunction: async () => { throw Object.assign(new Error("removed provider"), { statusCode: 404 }); },
  });
  const info = await repo.getAppRuntimeInfo("app-1");
  assert.equal(info.currentDeployment.uninstallOperationId, "cleanup-1");
  assert.equal(info.currentDeployment.historical, true);
  assert.equal(info.currentDeployment.serving, false);
  assert.equal(info.currentDeployment.drift, false);
 });
}

test("apps: delete requires cleanup success evidence even for uninstalled status", async () => {
 const calls:any[]=[];
 const admin=appsSupabase({calls,seed:{apps:[{...GITEA_MANAGED_APP,fc_status:"uninstalled"}]}});
 const repo=appsRepo(admin,{createServiceRoleClient:()=>admin});
 await assert.rejects(()=>repo.deleteApp("app-1"),(e:any)=>e.code==="app_uninstall_required");
 assert.equal(calls.some(c=>c.table==="apps"&&c.op==="delete"),false);
});

test("apps: delete rechecks uninstall state after lifecycle lock acquisition", async () => {
 const calls:any[]=[];
 const admin=appsSupabase({calls,seed:{apps:[{...GITEA_MANAGED_APP,fc_status:"uninstalled",undeploy_operation:{status:"succeeded"}}]}});
 const rpc=admin.rpc.bind(admin);
 admin.rpc=async (...args:any[])=>{
  const result=await rpc(...args);
  if(args[0]==="begin_app_lifecycle") await admin.from("apps").update({fc_status:"live"}).eq("id","app-1");
  return result;
 };
 const repo=appsRepo(admin,{createServiceRoleClient:()=>admin});
 await assert.rejects(()=>repo.deleteApp("app-1"),(e:any)=>e.code==="app_uninstall_required");
 assert.equal(calls.some(c=>c.table==="apps"&&c.op==="delete"),false);
 assert.equal(calls.some(c=>c.table==="workspaces"&&c.op==="update"),false);
});

test("runtime info reads provider after a deployment supersedes old uninstall evidence", async () => {
 let reads=0;
 const repo=logsRepo({...LIVE_APP,fc_function_name:"tc-app-app-1",fc_status:"awaiting_build",runtime:"node",start_spec:APP_DECLARATION.start,
   env_deployed_at:"2026-10-06T02:00:00Z",undeploy_operation:{id:"cleanup-1",status:"succeeded",updatedAt:"2026-10-06T01:00:00Z"}}, {
   readRuntimeCatalog:async()=>({candidates:[],sourceStatus:{}}),
   readAppFunction:async()=>{reads++;return {runtime:"custom.debian10",customRuntimeConfig:APP_DECLARATION.start,layers:[]};},
 });
 const info=await repo.getAppRuntimeInfo("app-1");
 assert.equal(reads,1);
 assert.equal(info.currentDeployment.uninstallOperationId,undefined);
 assert.equal(info.currentDeployment.historical,undefined);
 assert.ok(info.currentDeployment.provider);
});

test("runtime info does not hide FC recreated by a partially failed restoration", async () => {
 let reads=0;
 const repo=logsRepo({...LIVE_APP,fc_function_name:"tc-app-app-1",fc_status:"deploy_error",runtime:"node",start_spec:APP_DECLARATION.start,
   env_deployed_at:"2026-10-05T00:00:00Z",undeploy_operation:{id:"cleanup-1",status:"succeeded",updatedAt:"2026-10-06T01:00:00Z"}}, {
   readRuntimeCatalog:async()=>({candidates:[],sourceStatus:{}}),
   readAppFunction:async()=>{reads++;return {runtime:"custom.debian11",customRuntimeConfig:APP_DECLARATION.start,layers:[]};},
 });
 const info=await repo.getAppRuntimeInfo("app-1");
 assert.equal(reads,1);
 assert.equal(info.currentDeployment.uninstallOperationId,undefined);
 assert.equal(info.currentDeployment.historical,undefined);
 assert.equal(info.currentDeployment.drift,true);
});


test("apps: list and get normalize both stored code forms without changing ids", async () => {
  for (const app_code of ["k7m2q9vx4n8p", "a-k7m2q9vx4n8p", "ak7m2q9vx4n8"]) {
    const row = { ...APP_ROW, app_code };
    const repo = appsRepo(appsSupabase({ seed: { apps: [row] } }));
    const expected = app_code === "ak7m2q9vx4n8" ? "a-ak7m2q9vx4n8" : "a-k7m2q9vx4n8p";
    const listed = await repo.listApps({ teamId: row.team_id, limit: 100 });
    const fetched = await repo.getApp(row.id);
    for (const app of [listed[0], fetched]) {
      assert.equal(app.id, "app-1");
      assert.equal(app.appCode, expected);
    }
  }
});

test("apps: list and get reject corrupt stored codes without leaking their value", async () => {
  for (const app_code of [undefined, null, "", "bad-secret-code", "K7M2Q9VX4N8P", "a-a-k7m2q9vx4n8p", "a-k7m2q9vx4n8p "]) {
    const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, app_code }] } }));
    for (const read of [() => repo.listApps({ teamId: "team-1", limit: 100 }), () => repo.getApp("app-1")]) {
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.statusCode, 502);
        assert.equal(error.code, "upstream_unavailable");
        assert.match(error.message, /invalid app_code/);
        if (app_code) assert.ok(!error.message.includes(app_code));
        return true;
      });
    }
  }
});

test("apps: every canonical creation path overrides caller naming mode without exposing it", async () => {
  for (const extra of [{}, { gitRemoteUrl: "https://github.com/owner/repo.git" }, { localOnly: true }]) {
    const calls: any[] = [];
    const repo = appsRepo(appsSupabase({ calls }));
    const app = await repo.createApp({ teamId: "team-1", name: "New", type: "static_web", ...extra, functionNamingMode: "legacy", function_naming_mode: "legacy" } as any);
    assert.equal(calls.find(c => c.table === "apps" && c.op === "insert").row.function_naming_mode, "app_code");
    assert.equal("functionNamingMode" in app, false);
    assert.equal("function_naming_mode" in app, false);
  }
});

test("apps: deploy and finalize pass only trusted stored code identity through provisioners", async () => {
  const code = "a-p35cg2kk6bh3";
  const seen: any[] = [];
  const repo = appsRepo(appsSupabase({ seed: { apps: [{ ...APP_ROW, provision_status: "ready", function_naming_mode: "app_code", app_code: code }] } }), {
    startDeploy: async (input: any) => { seen.push(input); return { fcFunctionName: code, fcRegion: input.region, ossObjectName: "apps/app-1/code.zip", presignedPut: "https://oss/put" }; },
    finalizeDeploy: async (input: any) => { seen.push(input); return { fcEndpoint: `http://${code}.origins.test` }; },
  });
  const started = await repo.deployApp("app-1", { ...APP_DEPLOY, functionNamingMode: "legacy", appCode: "a-000000000000" } as any);
  await repo.finalizeDeploy("app-1", appFinalize(started.deployToken));
  assert.equal(seen.length, 2);
  for (const input of seen) {
    assert.equal(input.functionNamingMode, "app_code");
    assert.equal(input.appCode, code);
  }
});

test("apps: corrupt code identity fails preflight, start, finalize and runtime before provisioners", async () => {
  for (const corrupt of [{ function_naming_mode: null }, { function_naming_mode: "unknown" }, { function_naming_mode: "app_code", app_code: "bad" }, { function_naming_mode: "app_code", fc_function_name: "foreign" }]) {
    let calls = 0;
    const row = { ...APP_ROW, provision_status: "ready", function_naming_mode: "app_code", app_code: "a-p35cg2kk6bh3", ...corrupt };
    const repo = appsRepo(appsSupabase({ seed: { apps: [row] } }), { startDeploy: async () => { calls++; throw Error("unexpected"); }, finalizeDeploy: async () => { calls++; throw Error("unexpected"); }, readAppFunction: async () => { calls++; throw Error("unexpected"); } });
    await assert.rejects(() => repo.preflightAppDeploy("app-1", APP_DEPLOY), /invalid app function identity/);
    await assert.rejects(() => repo.deployApp("app-1", APP_DEPLOY), /invalid app function identity/);
    await assert.rejects(() => repo.getAppRuntimeInfo("app-1"), /invalid app function identity/);
    const finalizeRepo = appsRepo(appsSupabase({ seed: { apps: [{ ...row, fc_status: "awaiting_build", fc_function_name: "a-p35cg2kk6bh3", ...corrupt }] } }), { finalizeDeploy: async () => { calls++; throw Error("unexpected"); } });
    await assert.rejects(() => finalizeRepo.finalizeDeploy("app-1", appFinalize(APP_PREFLIGHT_TOKEN)), /invalid app function identity/);
    assert.equal(calls, 0);
  }
});


test("apps: real provisioners preserve code identity from preflight through verified Live publication", async () => {
  const restore = installOriginEnv();
  try {
    const id = "76af539e-5341-4e96-bda7-6c8dacf2b092";
    const code = "a-p35cg2kk6bh3";
    const calls: any[] = [];
    const provider: any[] = [];
    const repo = appsRepo(appsSupabase({ calls, seed: { apps: [{ ...APP_ROW, id, type: "static_web", slug: "renamed", app_code: code, function_naming_mode: "app_code", provision_status: "ready", deploy_token: null, fc_function_name: null, fc_endpoint: null, start_spec: null }] } }), {
      validateAppOrigin: undefined,
      readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }),
      startDeploy: (input: any) => provisionStartDeploy({ mintUploadUrl: async () => "https://oss/put" }, input),
      finalizeDeploy: (input: any) => provisionFinalizeDeploy({ fcOps: {
        ensureFunction: async name => { provider.push(["function", name]); },
        ensureHttpTrigger: async name => { provider.push(["trigger", name]); return { internetUrlDisabled: true }; },
        ensureCustomDomain: async (name, host) => { provider.push(["domain", name, host]); return `http://${host}`; },
      } }, input),
    });
    const preflight = await repo.preflightAppDeploy(id, { revision: APP_REVISION, declaration: APP_DECLARATION });
    const started = await repo.deployApp(id, { ...APP_DEPLOY, preflightToken: preflight.token });
    assert.equal(started.fcFunctionName, code);
    await repo.finalizeDeploy(id, appFinalize(preflight.token));
    assert.deepEqual(provider, [["function", code], ["trigger", code], ["domain", code, `${code}.origins.test`]]);
    const live = calls.find(c => c.table === "apps" && c.op === "update" && c.row.fc_status === "live");
    assert.equal(live.row.fc_endpoint, `http://${code}.origins.test`);
  } finally { restore(); }
});

test("apps: stale corrupt identity rejects before recovery, lifecycle or provider mutations", async () => {
  const restore = installOriginEnv();
  try {
    for (const corrupt of [{ function_naming_mode: null }, { function_naming_mode: "unknown" }, { app_code: "bad" }, { fc_function_name: "foreign" }, { fc_endpoint: "http://a-000000000000.origins.test" }, { fc_function_name: null, fc_endpoint: null, start_spec: null, env_deployed_at: null }]) {
      const calls: any[] = [];
      let lifecycleCalls = 0;
      let providerCalls = 0;
      const db = appsSupabase({ projectSelects: true, calls, seed: { apps: [{ ...APP_ROW, id: "76af539e-5341-4e96-bda7-6c8dacf2b092", provision_status: "ready", fc_status: "building", deploy_started_at: "2000-01-01T00:00:00Z", function_naming_mode: "app_code", app_code: "a-p35cg2kk6bh3", fc_function_name: "a-p35cg2kk6bh3", ...corrupt }] } });
      const originalRpc = db.rpc;
      db.rpc = async (name, args) => { if (name !== "caller_app_access") lifecycleCalls++; return originalRpc(name, args); };
      const repo = appsRepo(db, {
        startDeploy: async () => { providerCalls++; throw Error("unexpected provider mutation"); },
        finalizeDeploy: async () => { providerCalls++; throw Error("unexpected provider mutation"); },
        readAppFunction: async () => { providerCalls++; throw Error("unexpected provider read"); },
      });
      await assert.rejects(() => repo.preflightAppDeploy("76af539e-5341-4e96-bda7-6c8dacf2b092", APP_DEPLOY), /invalid app function identity|Invalid apps origin configuration/);
      assert.deepEqual(calls.filter(c => ["update", "insert", "delete", "upsert"].includes(c.op)), []);
      assert.equal(lifecycleCalls, 0);
      assert.equal(providerCalls, 0);
    }
  } finally { restore(); }
});

const CODE_RESOURCE_ROW = { ...APP_ROW, id: "76af539e-5341-4e96-bda7-6c8dacf2b092", slug: "renamed", function_naming_mode: "app_code", app_code: "a-p35cg2kk6bh3", fc_function_name: "a-p35cg2kk6bh3", fc_endpoint: "http://a-p35cg2kk6bh3.origins.test", fc_status: "live", provision_status: "ready" };

test("code logs and runtime select trusted actual function and metadata", async () => {
 const prev=process.env.APPS_FC_ROUTE_DOMAIN;process.env.APPS_FC_ROUTE_DOMAIN="origins.test";
 try {
  const calls:any[]=[];const seen:string[]=[];
  const db=appsSupabase({calls,seed:{apps:[CODE_RESOURCE_ROW]}});
  const repo=appsRepo(db,{appLogs:async(input:any)=>{seen.push(input.functionName);return {items:[]};},readAppFunction:async(name:string)=>{seen.push(name);return {};},readAppOriginSecurity:async()=>({})});
  await repo.getAppLogs(CODE_RESOURCE_ROW.id);const runtime=await repo.getAppRuntimeInfo(CODE_RESOURCE_ROW.id);
  assert.deepEqual(seen,["a-p35cg2kk6bh3","a-p35cg2kk6bh3"]);
  assert.equal(runtime.currentDeployment.functionName,"a-p35cg2kk6bh3");
  assert.ok(calls.filter(c=> c.columns !== APP_ENVIRONMENT_COLUMNS && c.table==='apps'&&c.op==='select').every(c=>c.columns.includes('function_naming_mode')&&c.columns.includes('app_code')));
 } finally {if(prev===undefined)delete process.env.APPS_FC_ROUTE_DOMAIN;else process.env.APPS_FC_ROUTE_DOMAIN=prev;}
});

test("code uninstall captures exact validated code host before queuing cleanup", async () => {
 const prev=process.env.APPS_FC_ROUTE_DOMAIN;process.env.APPS_FC_ROUTE_DOMAIN="origins.test";
 try {
  for(const fc_endpoint of [CODE_RESOURCE_ROW.fc_endpoint,null]) {
   const db=appsSupabase({seed:{apps:[{...CODE_RESOURCE_ROW,fc_endpoint}]}});const rpc=db.rpc.bind(db);const queued:any[]=[];
   db.rpc=async(name,args)=>{if(name!=="caller_app_access")queued.push([name,args]);return rpc(name,args);};
   const result=await appsRepo(db).undeployApp(CODE_RESOURCE_ROW.id);
   assert.equal(result.operation.status,"pending");
   assert.equal(queued[0][1].p_origin_domain,"a-p35cg2kk6bh3.origins.test");
  }
 } finally {if(prev===undefined)delete process.env.APPS_FC_ROUTE_DOMAIN;else process.env.APPS_FC_ROUTE_DOMAIN=prev;}
});

test("damaged allocated code resources reject logs runtime uninstall and delete before external operations", async () => {
 const prev=process.env.APPS_FC_ROUTE_DOMAIN;process.env.APPS_FC_ROUTE_DOMAIN="origins.test";
 try {
  for(const corrupt of [{fc_function_name:"foreign"},{fc_function_name:null},{app_code:"p35cg2kk6bh3"},{function_naming_mode:null},{fc_endpoint:"http://a-000000000000.origins.test"},{fc_endpoint:"https://foreign.example"}]) {
   let external=0;const db=appsSupabase({seed:{apps:[{...CODE_RESOURCE_ROW,...corrupt}]}});
   const repo=appsRepo(db,{createServiceRoleClient:()=>{external++;return db;},appLogs:async()=>{external++;return {};},readAppFunction:async()=>{external++;return {};}});
   for(const read of [()=>repo.getAppLogs(CODE_RESOURCE_ROW.id),()=>repo.getAppRuntimeInfo(CODE_RESOURCE_ROW.id),()=>repo.undeployApp(CODE_RESOURCE_ROW.id)])await assert.rejects(read);
   const deleted=appsRepo(appsSupabase({seed:{apps:[{...CODE_RESOURCE_ROW,fc_status:"uninstalled",undeploy_operation:{status:"succeeded"},...corrupt}]}}),{createServiceRoleClient:()=>{external++;return db;}});
   await assert.rejects(()=>deleted.deleteApp(CODE_RESOURCE_ROW.id));
   assert.equal(external,0);
  }
 } finally {if(prev===undefined)delete process.env.APPS_FC_ROUTE_DOMAIN;else process.env.APPS_FC_ROUTE_DOMAIN=prev;}
});

test("never allocated code deployment failure still permits runtime inspection for retry", async () => {
 const repo=appsRepo(appsSupabase({seed:{apps:[{...CODE_RESOURCE_ROW,fc_status:"deploy_error",fc_function_name:null,fc_endpoint:null,start_spec:null,env_deployed_at:null}]}}),{readAppOriginSecurity:async()=>({})});
 assert.equal((await repo.getAppRuntimeInfo(CODE_RESOURCE_ROW.id)).currentDeployment,null);
});

test("completed uninstall retains naming mode and next deploy reuses actual identity", async () => {
 const restore=installOriginEnv();
 try {
  for(const [mode,name] of [["app_code","a-p35cg2kk6bh3"],["legacy","older-function"]]) {
   const row={...CODE_RESOURCE_ROW,id:"app-1",function_naming_mode:mode,fc_function_name:name,fc_endpoint:null,fc_status:"uninstalled",undeploy_operation:{id:"completed",status:"succeeded"}};
   const db=appsSupabase({seed:{apps:[row]}});let seen:any;
   const repo=appsRepo(db,{startDeploy:async(input:any)=>{seen=input;return provisionStartDeploy({mintUploadUrl:async()=>"https://oss/put"},input);}});
   const deployed=await repo.deployApp(row.id,APP_DEPLOY);
   assert.equal(deployed.fcFunctionName,name);assert.equal(seen.functionNamingMode,mode);
   const fetched=await repo.getApp(row.id);assert.equal("functionNamingMode" in fetched,false);
  }
 } finally {restore();}
});

test("failed redeploy with retained successful configuration requires its allocated code function", async () => {
 const repo=appsRepo(appsSupabase({seed:{apps:[{...CODE_RESOURCE_ROW,fc_status:"deploy_error",fc_function_name:null,fc_endpoint:null,env_deployed_at:null,start_spec:APP_DECLARATION.start}]}}));
 await assert.rejects(()=>repo.getAppRuntimeInfo(CODE_RESOURCE_ROW.id),/invalid app function identity/);
});

test("apps: valid stale recovery proceeds and never allocated failure permits a fresh preflight", async () => {
  const restore = installOriginEnv();
  try {
    for (const state of [
      { fc_status: "building", fc_function_name: "a-p35cg2kk6bh3", fc_endpoint: null, start_spec: null, env_deployed_at: null, deploy_started_at: "2000-01-01T00:00:00Z", deploy_token: APP_PREFLIGHT_TOKEN },
      { fc_status: "deploy_error", fc_function_name: null, fc_endpoint: null, start_spec: null, env_deployed_at: null },
    ]) {
      const calls: any[] = [];
      const repo = appsRepo(appsSupabase({ projectSelects: true, calls, seed: { apps: [{ ...APP_ROW, id: "76af539e-5341-4e96-bda7-6c8dacf2b092", provision_status: "ready", function_naming_mode: "app_code", app_code: "a-p35cg2kk6bh3", deploy_token: null, ...state }] } }), { readRuntimeCatalog: async () => ({ candidates: [{ arn: "acs:fc:cn-hangzhou:official:layers/Nodejs20/versions/3", region: "cn-hangzhou", compatibleRuntime: ["custom.debian10"], teamcluDeployable: "teamcluDeployable" }], sourceStatus: { officialLayers: { complete: true } } }) });
      if (state.fc_status === "building") {
        await assert.rejects(() => repo.preflightAppDeploy("76af539e-5341-4e96-bda7-6c8dacf2b092", { revision: "bad", declaration: APP_DECLARATION }), /imported deploy requires a content digest/);
      } else {
        const result = await repo.preflightAppDeploy("76af539e-5341-4e96-bda7-6c8dacf2b092", { revision: APP_REVISION, declaration: APP_DECLARATION });
        assert.ok(result.token);
      }
      assert.equal(calls.filter(c => c.op === "update" && c.row.fc_status === "deploy_error").length, state.fc_status === "building" ? 1 : 0);
    }
  } finally { restore(); }
});

// ── #2050 push hardening ────────────────────────────────────────────────────

test("registerDevicePushToken goes through the hand-over RPC with topic and environment", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await repo.registerDevicePushToken({
    deviceId: "d1", token: "abc", platform: "ios", provider: "apns",
    appVersion: "1.2", topic: "com.teamclu.mobile", environment: "sandbox",
  });
  await repo.registerDevicePushToken({ deviceId: "d2", token: "def" });
  assert.deepEqual(rpcCalls, [
    {
      name: "register_current_user_push_token",
      args: {
        p_device_id: "d1", p_token: "abc", p_platform: "ios", p_provider: "apns",
        p_app_version: "1.2", p_apns_topic: "com.teamclu.mobile", p_apns_environment: "sandbox",
      },
    },
    {
      name: "register_current_user_push_token",
      args: {
        p_device_id: "d2", p_token: "def", p_platform: "ios", p_provider: "apns",
        p_app_version: null, p_apns_topic: null, p_apns_environment: null,
      },
    },
  ]);
});

test("registerDevicePushToken maps RPC validation errors to 400", async () => {
  const repo = createRepo(fakeSupabase({
    rpcErrors: { register_current_user_push_token: { code: "22023", message: "environment must be sandbox or production" } },
  }));
  await assert.rejects(
    () => repo.registerDevicePushToken({ deviceId: "d1", token: "abc", environment: "x" }),
    (err: any) => err?.statusCode === 400,
  );
});

test("revokeDevicePushToken stamps revoked_at on the caller's active rows for the device", async () => {
  const tableCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ tableCalls }));
  await repo.revokeDevicePushToken({ deviceId: "d1", provider: "apns" });
  const ops = tableCalls.filter((c) => c.table === "device_push_tokens");
  assert.equal(ops[0].op, "update");
  assert.equal(typeof ops[0].row.revoked_at, "string");
  assert.deepEqual(ops.slice(1).map((c) => [c.op, c.column, c.value]), [
    ["update.eq", "device_id", "d1"],
    ["update.is", "revoked_at", null],
    ["update.eq", "provider", "apns"],
  ]);

  const anyCalls: any[] = [];
  await createRepo(fakeSupabase({ tableCalls: anyCalls })).revokeDevicePushToken({ deviceId: "d1" });
  assert.ok(!anyCalls.some((c) => c.column === "provider"), "no provider filter without provider");
});

test("registerLiveActivityToken sends the agent only when given", async () => {
  const rpcCalls: any[] = [];
  const repo = createRepo(fakeSupabase({ rpcCalls, rpcData: {} }));
  await repo.registerLiveActivityToken("session-1", { deviceId: "d1", token: "00ff00ff00ff00ff", agentActorId: "agent-1" });
  assert.deepEqual(rpcCalls[0].args, {
    p_session_id: "session-1", p_device_id: "d1", p_token: "00ff00ff00ff00ff", p_agent_actor_id: "agent-1",
  });
});

test("endSessionLiveActivities checks participation on the caller's token, then ends via the push dep", async () => {
  for (const participant of [true, false]) {
    const rpcCalls: any[] = [];
    const ended: any[] = [];
    const repo = createRepo(
      fakeSupabase({ rpcCalls, rpcData: { is_session_participant_any_actor: participant } }),
      { endLiveActivitiesForAgent: async (args) => { ended.push(args); } },
    );
    const run = () => repo.endSessionLiveActivities("session-1", { agentActorId: "agent-1" });
    if (participant) {
      await run();
      assert.deepEqual(ended, [{ sessionId: "session-1", agentActorId: "agent-1" }]);
    } else {
      await assert.rejects(run, (err: any) => err?.statusCode === 404);
      assert.equal(ended.length, 0);
    }
    assert.deepEqual(rpcCalls, [{ name: "is_session_participant_any_actor", args: { p_session_id: "session-1" } }]);
  }
});

test("endSessionLiveActivities answers 503 when FC has no push deps", async () => {
  const repo = createRepo(fakeSupabase({ rpcData: { is_session_participant_any_actor: true } }));
  await assert.rejects(
    () => repo.endSessionLiveActivities("session-1", { agentActorId: "agent-1" }),
    (err: any) => err?.statusCode === 503,
  );
});

test("mapSession: hasUnread follows unreadCount when the count is present", async () => {
  const { mapSession } = await import("../src/lib/supabase-repo/shared.js");
  const base = { id: "s1", team_id: "t1" };
  // Newest message is my own: has_unread true from the RPC, count 0.
  const own = mapSession({ ...base, has_unread: true, has_mention: true, unread_count: 0 });
  assert.equal(own.hasUnread, false);
  assert.equal(own.hasMention, false);
  assert.equal(own.unreadCount, 0);
  const some = mapSession({ ...base, has_unread: true, has_mention: true, unread_count: 3 });
  assert.equal(some.hasUnread, true);
  assert.equal(some.hasMention, true);
  // Older database: no count, fall back to has_unread.
  const legacy = mapSession({ ...base, has_unread: true });
  assert.equal(legacy.hasUnread, true);
  assert.equal(legacy.unreadCount, null);
});

test("registerDevicePushToken falls back to the plain upsert when the RPC is missing", async () => {
  for (const code of ["PGRST202", "42883"]) {
    const rpcCalls: any[] = [];
    const tableCalls: any[] = [];
    const warnings: any[] = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warnings.push(args); };
    try {
      const repo = createRepo(fakeSupabase({
        rpcCalls,
        tableCalls,
        rpcErrors: { register_current_user_push_token: { code, message: "function not found" } },
        auth: { async getUser() { return { data: { user: { id: "user-1" } }, error: null }; } },
      }));
      await repo.registerDevicePushToken({
        deviceId: "d1", token: "abc", appVersion: "1.2", topic: "com.teamclu.mobile", environment: "sandbox",
      });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(rpcCalls[0].name, "register_current_user_push_token");
    const upsert = tableCalls.find((c) => c.table === "device_push_tokens" && c.op === "upsert");
    assert.ok(upsert, `${code}: fell back to upsert`);
    assert.deepEqual(upsert.options, { onConflict: "user_id,device_id,provider" });
    const { last_seen_at, ...row } = upsert.row;
    assert.equal(typeof last_seen_at, "string");
    assert.deepEqual(row, {
      user_id: "user-1", device_id: "d1", platform: "ios", provider: "apns", token: "abc", app_version: "1.2",
    });
    assert.equal(warnings.length, 1, `${code}: one warn line`);
  }
});

// ── /v1/auth/refresh error mapping (#2050) ──────────────────────────────────

function refreshRepo(fetchImpl) {
  return createSupabaseAuthRepository({
    supabaseUrl: "https://example.supabase.co",
    publishableKey: "anon-key",
    fetchImpl,
  });
}

test("refreshAccessToken: a rejected refresh token is 401 missing_auth; outages are not", async () => {
  const cases: Array<[() => Promise<Response>, number, string]> = [
    [async () => new Response('{"error":"invalid_grant","error_description":"Invalid Refresh Token: Refresh Token Not Found"}', { status: 400 }), 401, "missing_auth"],
    [async () => new Response('{"code":"refresh_token_not_found"}', { status: 401 }), 401, "missing_auth"],
    [async () => new Response('{"code":"user_banned"}', { status: 403 }), 401, "missing_auth"],
    [async () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }), 429, "rate_limited"],
    [async () => new Response("bad gateway", { status: 502 }), 503, "auth_upstream_unavailable"],
    [async () => new Response("oops", { status: 500 }), 503, "auth_upstream_unavailable"],
    [async () => { throw new TypeError("fetch failed"); }, 503, "auth_upstream_unreachable"],
    [async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, 503, "auth_upstream_unreachable"],
  ];
  for (const [fetchImpl, status, code] of cases) {
    await assert.rejects(
      () => refreshRepo(fetchImpl).refreshAccessToken({ refreshToken: "rt" }),
      (err: any) => {
        assert.equal(err.statusCode, status, code);
        assert.equal(err.code, code);
        return true;
      },
    );
  }
  await assert.rejects(
    () => refreshRepo(async () => new Response("", { status: 429, headers: { "retry-after": "30" } }))
      .refreshAccessToken({ refreshToken: "rt" }),
    (err: any) => err.details?.retryAfterSeconds === 30,
  );
});

test("refreshAccessToken passes a timeout signal to GoTrue", async () => {
  let signal: any = null;
  await refreshRepo(async (_url, options) => {
    signal = options.signal;
    return new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_at: 1 }), { status: 200 });
  }).refreshAccessToken({ refreshToken: "rt" });
  assert.ok(signal instanceof AbortSignal);
});

// ── insertMessage retry idempotency (#2050) ─────────────────────────────────

function duplicateInsertSupabase(existing) {
  const calls: any[] = [];
  const client: any = {
    auth: { async getUser() { return { data: { user: null }, error: null }; } },
    async rpc() { return { data: null, error: null }; },
    from(table) {
      return {
        insert(row) {
          calls.push({ op: "insert", table, row });
          return { select() { return { async single() {
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint \"messages_pkey\"" } };
          } }; } };
        },
        select() {
          const q: any = {
            eq(column, value) { calls.push({ op: "eq", table, column, value }); return q; },
            async maybeSingle() { return { data: existing, error: null }; },
          };
          return q;
        },
      };
    },
    schema() { return client; },
  };
  return { client, calls };
}

const STORED_MESSAGE = {
  id: "message-1", team_id: "team-1", session_id: "session-1", turn_id: null,
  sender_actor_id: "actor-1", reply_to_message_id: null, kind: "text", content: "hello",
  metadata: {}, model: null, created_at: "2026-05-27T01:00:00Z", updated_at: null,
};

test("insertMessage: a retried send of the same message returns the stored row without a second fan-out", async () => {
  const { client, calls } = duplicateInsertSupabase(STORED_MESSAGE);
  const fanned: any[] = [];
  const repo = createRepo(client, { fanoutMessage: async (row) => { fanned.push(row); } });
  const message = await repo.insertMessage("session-1", {
    id: "message-1", teamId: "team-1", senderActorId: "actor-1", content: "hello",
  });
  assert.equal(message.id, "message-1");
  assert.equal(message.sessionId, "session-1");
  assert.equal(message.content, "hello");
  assert.ok(calls.some((c) => c.op === "eq" && c.column === "id" && c.value === "message-1"));
  assert.equal(fanned.length, 0);
});

test("insertMessage: a duplicate id from another session or sender is still a conflict", async () => {
  for (const existing of [
    { ...STORED_MESSAGE, session_id: "session-other" },
    { ...STORED_MESSAGE, sender_actor_id: "actor-other" },
    null,
  ]) {
    const { client } = duplicateInsertSupabase(existing);
    const repo = createRepo(client);
    await assert.rejects(
      () => repo.insertMessage("session-1", { id: "message-1", teamId: "team-1", senderActorId: "actor-1", content: "hello" }),
      (err: any) => err?.code === "23505" || err?.statusCode === 409,
    );
  }
});
test("auth rule role codes are checked against the app org catalog, not public.roles RLS (#2404)",async()=>{
 const rules=(codes:string[])=>[{path:"/staff",auth:"required",roles:codes}];
 const {repo,calls}=authInfoRepo({orgRows:[],roleRows:[]});
 await assert.rejects(repo.updateApp("app",{authScope:"paths",authRules:rules(["old","ghost"])}),(e: any)=>e.statusCode===400 && /unknown auth rule role codes: old, ghost/.test(e.message));
 assert.equal(calls.some(c=>c.table==="roles"),false);
 await repo.updateApp("app",{authScope:"paths",authRules:rules(["reviewer"])}).catch((e: any)=>assert.doesNotMatch(String(e?.message),/unknown auth rule role codes/));
 assert.ok(calls.some(c=>c.table==="apps" && c.op==="update"));
});

test("pending copy detail shows snapshot filenames only to direct admins, never scripts or arbitrary strings", async () => {
  const app = { ...APP_ROW, copy_deployment_pending: true };
  const db = appsSupabase({ seed: { apps: [app] } });
  const admin = db.serviceRole();
  const rpc = admin.rpc;
  let preview: any = ["002_more.sql"];
  admin.rpc = async (name: string, args: any) => {
    if (name !== "app_copy_pending_migration_names") return rpc(name, args);
    assert.deepEqual(args, { p_app: "app-1", p_user: "user-app-1" });
    return { data: preview, error: null };
  };
  const repo = appsRepo(db, { createServiceRoleClient: () => admin });
  assert.deepEqual((await repo.getApp("app-1"))?.copyPendingMigrationNames, ["002_more.sql"]);
  preview = ["../../file.sql", { sql: "select 1" }];
  assert.equal((await repo.getApp("app-1"))?.copyPendingMigrationNames, undefined);
  const reader = appsRepo(appsSupabase({ seed: { apps: [app], app_member_access: [
    { app_id: "app-1", member_id: "reader", permission_level: "read" },
  ] }, actorRow: { id: "reader" } }), { createServiceRoleClient: () => assert.fail("unexpected elevation") });
  assert.equal((await reader.getApp("app-1"))?.copyPendingMigrationNames, undefined);
});
