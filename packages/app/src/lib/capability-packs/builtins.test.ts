import { describe, expect, test } from "vitest";
import type { CapabilityPack } from "@/lib/backend/cloud-api/capability-packs";
import {
  capabilityPacksVisibleToMembers,
  isPendingBuiltinPack,
  mergeBuiltinSkillPins,
  officialCapabilityPackCatalog,
  pendingBuiltinCapabilityPacks,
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
  test("members only see packs already in the team catalog", () => {
    const rows = capabilityPacksVisibleToMembers([catalogPack("custom", "自定义")]);
    expect(rows.map((pack) => pack.slug)).toEqual(["custom"]);
    expect(isPendingBuiltinPack(rows[0])).toBe(false);
  });

  test("the admin catalog lists official packs that are not in the team yet", () => {
    const rows = officialCapabilityPackCatalog([catalogPack("custom", "自定义")]);
    expect(rows.map((pack) => pack.slug)).toEqual([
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
    const feishu = rows[1];
    expect(feishu.displayName).toBe("飞书");
    expect(feishu.installed).toBe(false);
    expect(isPendingBuiltinPack(feishu)).toBe(true);
    expect(feishu.connectors[0]?.npmPackage).toBe("@larksuite/cli");
  });

  test("a pack already in the catalog is not listed twice", () => {
    const pending = pendingBuiltinCapabilityPacks([catalogPack("feishu", "飞书")]);
    expect(pending.filter((pack) => pack.slug === "feishu")).toHaveLength(0);
    expect(pending.map((pack) => pack.slug)).toContain("wecom");
    const catalog = officialCapabilityPackCatalog([catalogPack("feishu", "飞书")]);
    expect(catalog.filter((pack) => pack.slug === "feishu")).toHaveLength(1);
    expect(catalog[0].id).toBe("id-feishu");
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
