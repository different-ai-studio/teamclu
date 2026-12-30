import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { makeMemoriesRepo, type CallerActor } from "../src/lib/supabase-repo/memories.js";

const TEAM = "11111111-1111-1111-1111-111111111111";
const ALICE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const BOT = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const SINGLE_SESSION = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const MULTI_SESSION = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

function createFakeDb() {
  const tables: Record<string, any[]> = {
    team_memories: [],
    team_memory_candidates: [],
    sessions: [
      { id: SINGLE_SESSION, team_id: TEAM, source: "desktop" },
      { id: MULTI_SESSION, team_id: TEAM, source: "desktop" },
    ],
    session_participants: [
      { session_id: SINGLE_SESSION, actor_id: ALICE },
      { session_id: SINGLE_SESSION, actor_id: BOT },
      { session_id: MULTI_SESSION, actor_id: ALICE },
      { session_id: MULTI_SESSION, actor_id: BOB },
      { session_id: MULTI_SESSION, actor_id: BOT },
    ],
    actors: [
      { id: ALICE, actor_type: "member" },
      { id: BOB, actor_type: "member" },
      { id: BOT, actor_type: "agent" },
    ],
  };

  function makeQuery(table: string) {
    let op: "select" | "insert" | "update" = "select";
    let payload: any = null;
    const filters: Array<(row: any) => boolean> = [];
    const orders: Array<{ col: string; asc: boolean }> = [];
    let lim: number | null = null;

    const api: any = {
      select() {
        return api;
      },
      insert(row: any) {
        op = "insert";
        payload = row;
        return api;
      },
      update(patch: any) {
        op = "update";
        payload = patch;
        return api;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return api;
      },
      in(col: string, vals: any[]) {
        const set = new Set(vals);
        filters.push((r) => set.has(r[col]));
        return api;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orders.push({ col, asc: opts?.ascending !== false });
        return api;
      },
      limit(n: number) {
        lim = n;
        return api;
      },
      async maybeSingle() {
        const res = await exec();
        return { data: res.data?.[0] ?? null, error: null };
      },
      async single() {
        const res = await exec();
        return { data: res.data?.[0] ?? null, error: null };
      },
      then(resolve: any, reject: any) {
        return exec().then(resolve, reject);
      },
    };

    async function exec() {
      const list = tables[table];
      const now = new Date().toISOString();
      if (op === "insert") {
        const row = {
          id: payload.id ?? randomUUID(),
          hit_count: 0,
          pinned: false,
          status: payload.status ?? "active",
          valid_from: now,
          created_at: now,
          updated_at: now,
          expires_at: new Date(Date.now() + 14 * 86400 * 1000).toISOString(),
          ...payload,
        };
        list.push(row);
        return { data: [row], error: null };
      }
      const matched = list.filter((r) => filters.every((fn) => fn(r)));
      if (op === "update") {
        for (const r of matched) {
          Object.assign(r, payload, { updated_at: now });
        }
        return { data: matched, error: null };
      }
      const out = [...matched];
      for (const ord of [...orders].reverse()) {
        out.sort((a, b) => {
          const av = a[ord.col];
          const bv = b[ord.col];
          if (av === bv) return 0;
          if (typeof av === "boolean") return (av ? 1 : -1) * (ord.asc ? 1 : -1);
          return String(av ?? "").localeCompare(String(bv ?? "")) * (ord.asc ? 1 : -1);
        });
      }
      return { data: lim != null ? out.slice(0, lim) : out, error: null };
    }

    return api;
  }

  return {
    tables,
    db: {
      from: (table: string) => makeQuery(table),
    },
  };
}

function repoAs(db: any, actor: CallerActor | null) {
  return makeMemoriesRepo({
    supabase: db,
    serviceRoleClient: async () => db,
    resolveCallerActorForTeam: async () => actor,
  });
}

describe("makeMemoriesRepo behavior & guardrails", () => {
  test("agent cannot approve team candidate (403); human approves and supersedes old memory", async () => {
    const { db } = createFakeDb();
    const aliceRepo = repoAs(db, { id: ALICE, actorType: "member" });
    const botRepo = repoAs(db, { id: BOT, actorType: "agent" });

    // Seed an existing active team memory
    const seed = await aliceRepo.createTeamMemory(TEAM, {
      scope: "team",
      category: "glossary",
      content: "香蕉攀岩门店日报的有效客流口径包含体验券核销",
      pinned: true,
    });
    const oldId = seed.memory.id;

    // Agent proposes updated definition
    const proposed = await botRepo.proposeTeamMemory(TEAM, {
      triggerSource: "correction_agent",
      scope: "team",
      category: "glossary",
      sessionId: SINGLE_SESSION,
      confidence: 0.91,
      content: "香蕉攀岩门店日报的有效客流口径不包含免费体验券核销",
    });
    assert.equal(proposed.action, "candidate_update");
    assert.equal(proposed.candidate.suggestedSupersedeId, oldId);

    // Agent attempting to approve is rejected with 403
    await assert.rejects(
      () => botRepo.approveTeamMemoryCandidate(TEAM, proposed.candidate.id, {}),
      (err: any) => err?.statusCode === 403 && err?.code === "agent_forbidden",
    );

    // Human approves and supersedes old memory
    const approved = await aliceRepo.approveTeamMemoryCandidate(
      TEAM,
      proposed.candidate.id,
      { pinned: true },
    );
    assert.equal(approved.memory.status, "active");
    assert.equal(approved.supersededMemory?.id, oldId);
    assert.equal(approved.supersededMemory?.status, "superseded");

    // Recall returns only the new active memory, never the superseded one
    const recalled = await botRepo.recallTeamMemories(TEAM, {
      sessionId: SINGLE_SESSION,
      query: "门店日报 有效客流",
    });
    assert.equal(recalled.hits.length, 1);
    assert.equal(recalled.hits[0].id, approved.memory.id);
  });

  test("multi-human session recall never leaks personal memories; single-human session includes them", async () => {
    const { db } = createFakeDb();
    const aliceRepo = repoAs(db, { id: ALICE, actorType: "member" });
    const botRepo = repoAs(db, { id: BOT, actorType: "agent" });

    await aliceRepo.createTeamMemory(TEAM, {
      scope: "personal",
      category: "preference",
      content: "Alice 私人偏好：周报里只用 Markdown 表格不要用长段落",
    });
    await aliceRepo.createTeamMemory(TEAM, {
      scope: "team",
      category: "rule",
      content: "团队周报统一在周五下午五点前提交到管理群",
    });

    const single = await botRepo.recallTeamMemories(TEAM, {
      sessionId: SINGLE_SESSION,
      query: "周报",
    });
    assert.equal(single.personalIncluded, true);
    assert.equal(single.hits.length, 2);

    const multi = await botRepo.recallTeamMemories(TEAM, {
      sessionId: MULTI_SESSION,
      query: "周报",
    });
    assert.equal(multi.personalIncluded, false);
    assert.equal(multi.hits.length, 1);
    assert.equal(multi.hits[0].scope, "team");
  });

  test("auto-propose enforces cooldown and archive immediately removes from recall & updates ETag", async () => {
    const { db } = createFakeDb();
    const aliceRepo = repoAs(db, { id: ALICE, actorType: "member" });
    const botRepo = repoAs(db, { id: BOT, actorType: "agent" });

    const first = await botRepo.proposeTeamMemory(TEAM, {
      triggerSource: "correction_agent",
      scope: "team",
      category: "pitfall",
      sessionId: SINGLE_SESSION,
      confidence: 0.9,
      content: "企微接口单次拉取记录超过一百条必须分页处理",
    });
    assert.equal(first.action, "candidate_created");

    const second = await botRepo.proposeTeamMemory(TEAM, {
      triggerSource: "correction_agent",
      scope: "team",
      category: "rule",
      sessionId: SINGLE_SESSION,
      confidence: 0.9,
      content: "所有上线发布前需要在测试群通知值班负责人",
    });
    assert.equal(second.action, "noop");
    assert.equal(second.reason, "cooldown_active");

    const created = await aliceRepo.createTeamMemory(TEAM, {
      scope: "team",
      category: "rule",
      content: "对外汇报材料不要使用内部代号",
      pinned: true,
    });
    const coreBefore = await aliceRepo.getTeamCoreMemory(TEAM, {});
    assert.equal(coreBefore.body.items.length, 1);

    await aliceRepo.archiveTeamMemory(TEAM, created.memory.id);
    const coreAfter = await aliceRepo.getTeamCoreMemory(TEAM, {
      ifNoneMatch: coreBefore.etag,
    });
    assert.equal(coreAfter.notModified, false);
    assert.equal(coreAfter.body.items.length, 0);

    const recalled = await aliceRepo.recallTeamMemories(TEAM, { query: "对外汇报" });
    assert.equal(recalled.hits.length, 0);
  });
});
