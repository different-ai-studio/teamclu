import { describe, expect, test } from "vitest";
import {
  FEISHU_CONNECTOR,
  FEISHU_SKILL_SLUGS,
  mergeFeishuSkillPins,
  nextFeishuLogin,
  resolveFeishuCapabilityPack,
} from "./feishu";

describe("feishu capability pack template", () => {
  test("pins only the registry skills that exist, and names the rest", () => {
    const resolved = resolveFeishuCapabilityPack([
      { slug: "lark-doc", latestVersion: 3 },
      { slug: "lark-shared", latestVersion: 1 },
      { slug: "unrelated", latestVersion: 9 },
    ]);
    expect(resolved.pack.slug).toBe("feishu");
    expect(resolved.pack.displayName).toBe("飞书");
    expect(resolved.pack.skills).toEqual([
      { slug: "lark-doc", version: 3 },
      { slug: "lark-shared", version: 1 },
    ]);
    expect(resolved.missingSkillSlugs).toHaveLength(FEISHU_SKILL_SLUGS.length - 2);
    expect(resolved.missingSkillSlugs).not.toContain("lark-doc");
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      npmPackage: "@larksuite/cli",
      detectBin: "lark-cli",
      lockedVersion: FEISHU_CONNECTOR.lockedVersion,
      minVersion: "1.0.101",
      loginArgs: ["auth", "login", "--recommend"],
      loginCheckArgs: ["auth", "status", "--verify"],
      loginMode: "device_code",
    });
    expect(resolved.pack.connectors?.[0]?.lockedVersion).not.toMatch(/[\^~*]|latest/);
  });

  test("a machine with no Feishu app moves from auth login to config init, then back", () => {
    const missing = [
      '{',
      '  "error": { "subtype": "not_configured", "message": "not configured",',
      '    "hint": "run `lark-cli config init --new`" }',
      '}',
    ].join("\n");
    const init = nextFeishuLogin(FEISHU_CONNECTOR, missing, 3);
    expect(init?.loginArgs).toEqual(["config", "init", "--new"]);
    const again = init ? nextFeishuLogin(init, missing, 3) : null;
    expect(again).toBeNull();
    const auth = init ? nextFeishuLogin(init, "app created", 0) : null;
    expect(auth?.loginArgs).toEqual(["auth", "login", "--recommend"]);
    expect(nextFeishuLogin(FEISHU_CONNECTOR, "signed in", 0)).toBeNull();
  });

  test("a team with none of the skills still gets the connector", () => {
    const resolved = resolveFeishuCapabilityPack([]);
    expect(resolved.pack.skills).toEqual([]);
    expect(resolved.pack.connectors).toHaveLength(1);
    expect(resolved.missingSkillSlugs).toEqual([...FEISHU_SKILL_SLUGS]);
  });

  test("pinning registry skills keeps versions that are already pinned", () => {
    const merged = mergeFeishuSkillPins(
      [{ slug: "lark-doc", version: 2 }],
      [
        { slug: "lark-doc", latestVersion: 4 },
        { slug: "lark-im", latestVersion: 1 },
      ],
    );
    expect(merged.skills).toEqual([
      { slug: "lark-doc", version: 2 },
      { slug: "lark-im", version: 1 },
    ]);
    expect(merged.unpinnedSlugs).toEqual(["lark-im"]);
    expect(merged.missingFromRegistry).not.toContain("lark-doc");
    expect(merged.missingFromRegistry).not.toContain("lark-im");
    expect(merged.missingFromRegistry).toContain("lark-task");
  });
});
