import { describe, expect, test } from "vitest";
import type { CapabilityPack } from "@/lib/backend/cloud-api/capability-packs";
import {
  capabilityPacksVisibleToMembers,
  isPendingBuiltinPack,
  mergeBuiltinSkillPins,
  resolveBuiltinCapabilityPack,
} from "./builtins";

function catalogPack(slug: string, displayName: string): CapabilityPack {
  return {
    id: `id-${slug}`,
    teamId: "team-1",
    slug,
    displayName,
    summary: "",
    skills: [],
    connectors: [],
    installed: true,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
  };
}

describe("builtin capability packs", () => {
  test("members see official packs that are not in the catalog yet", () => {
    const rows = capabilityPacksVisibleToMembers([catalogPack("custom", "自定义")]);
    expect(rows.map((pack) => pack.slug)).toEqual([
      "custom",
      "wecom",
      "feishu",
      "ops-mcp",
      "douyin",
      "xiaohongshu",
      "jianying",
      "jimeng",
      "baidu-drive",
      "quarkclouddrive",
      "notion",
      "linear",
      "elevenlabs",
      "canva",
      "kling",
      "minimax",
      "vidu",
      "meitu",
      "libtv",
      "zhihu",
    ]);
    const feishu = rows[2];
    expect(feishu.displayName).toBe("飞书");
    expect(feishu.installed).toBe(false);
    expect(isPendingBuiltinPack(feishu)).toBe(true);
    expect(feishu.connectors[0]?.npmPackage).toBe("@larksuite/cli");
    expect(isPendingBuiltinPack(rows[0])).toBe(false);
  });

  test("a pack already in the catalog is not listed twice", () => {
    const rows = capabilityPacksVisibleToMembers([catalogPack("feishu", "飞书")]);
    expect(rows.filter((pack) => pack.slug === "feishu")).toHaveLength(1);
    expect(rows[0].id).toBe("id-feishu");
    expect(rows.map((pack) => pack.slug)).toContain("wecom");
  });

  test("resolves and merges pins for a known official pack", () => {
    const resolved = resolveBuiltinCapabilityPack("feishu", [{ slug: "lark-doc", latestVersion: 2 }]);
    expect(resolved?.pack.skills).toEqual([{ slug: "lark-doc", version: 2 }]);
    expect(resolved?.missingSkillSlugs).not.toContain("lark-doc");
    expect(mergeBuiltinSkillPins("feishu", [], [{ slug: "lark-doc", latestVersion: 2 }])?.unpinnedSlugs).toEqual([
      "lark-doc",
    ]);
    expect(resolveBuiltinCapabilityPack("custom", [])).toBeNull();
    expect(mergeBuiltinSkillPins("custom", [], [])).toBeNull();
  });
});
