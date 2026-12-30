import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  compileCoreMemoryBlock,
  inspectAndRedactMemoryContent,
  rankSimilarMemories,
  scoreMemoryRecall,
} from "../src/lib/memory-guardrails.js";

describe("memory-guardrails: redaction & secret blocking", () => {
  test("blocks OpenAI keys, GitHub tokens, and Bearer JWTs", () => {
    for (const secret of [
      "线上默认使用 sk-proj-abcdefghijklmnopqrstuvwxyz123456 调用模型",
      "CI 发布令牌是 ghp_1234567890abcdefghij1234567890abcd",
      "认证头写成 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
    ]) {
      assert.throws(
        () => inspectAndRedactMemoryContent(secret),
        (err: any) => err?.statusCode === 422 && err?.code === "memory_secret_blocked",
      );
    }
  });

  test("redacts phone numbers and emails with structured warnings", () => {
    const res = inspectAndRedactMemoryContent(
      "华东仓负责人电话 13812345678，对账邮箱 ops@banana-climbing.cn",
    );
    assert.ok(res.content.includes("[已脱敏:手机号]"));
    assert.ok(res.content.includes("[已脱敏:邮箱]"));
    assert.equal(res.warnings.length, 2);
  });

  test("rejects context-dependent deictic auto-extractions", () => {
    assert.throws(
      () =>
        inspectAndRedactMemoryContent("刚才那个表格里的指标不要算体验券", {
          strictAutoCheck: true,
        }),
      (err: any) => err?.code === "memory_context_dependent",
    );
  });
});

describe("memory-guardrails: similarity, recall & core budget", () => {
  test("detects near-duplicate and conflicting Chinese definitions", () => {
    const existing = [
      {
        id: "m1",
        content: "香蕉攀岩门店日报的有效客流口径包含体验券核销",
        category: "glossary" as const,
        scope: "team" as const,
        updatedAt: "2026-12-20T00:00:00Z",
      },
      {
        id: "m2",
        content: "发版前需要在测试群通知老邓和海港",
        category: "rule" as const,
        scope: "team" as const,
        updatedAt: "2026-12-21T00:00:00Z",
      },
    ];
    const ranked = rankSimilarMemories(
      "香蕉攀岩门店日报的有效客流口径不包含体验券核销",
      existing,
    );
    assert.equal(ranked[0]?.id, "m1");
    assert.ok(ranked[0].similarity >= 0.42);
  });

  test("recall scores direct Chinese term queries above unrelated memories", () => {
    const hit = scoreMemoryRecall("门店日报 客流口径", {
      content: "香蕉攀岩门店日报的有效客流口径不含免费体验券核销",
      category: "glossary",
      pinned: true,
      hitCount: 3,
    });
    const miss = scoreMemoryRecall("门店日报 客流口径", {
      content: "企微接口单次拉取超过 100 条需要分页",
      category: "pitfall",
    });
    assert.ok(hit > 0.6);
    assert.ok(miss < 0.15);
  });

  test("compileCoreMemoryBlock prioritizes pinned entries, enforces budget, and keeps deterministic ETag", () => {
    const items = [
      {
        id: "1",
        scope: "team" as const,
        category: "rule" as const,
        content: "所有对外周报统一使用中文，避免未解释的英文缩写。",
        pinned: true,
        hitCount: 5,
        updatedAt: "2026-12-28T00:00:00Z",
      },
      {
        id: "2",
        scope: "team" as const,
        category: "context" as const,
        content: "华东仓纸箱供应商旺季容易降克重，入库需抽检。",
        pinned: false,
        hitCount: 2,
        updatedAt: "2026-12-27T00:00:00Z",
      },
    ];
    const first = compileCoreMemoryBlock(items, { maxTokens: 1500 });
    const second = compileCoreMemoryBlock(items, { maxTokens: 1500 });
    assert.equal(first.etag, second.etag);
    assert.deepEqual(first.includedIds, ["1"]);
    assert.ok(first.text.includes("[规则]"));
    assert.ok(first.pinnedTokenUsage > 0);
  });
});
