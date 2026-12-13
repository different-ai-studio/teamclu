import { describe, expect, test } from "vitest";
import { resolveWecomCapabilityPack, WECOM_CONNECTOR, WECOM_SKILL_SLUGS } from "./wecom";

describe("wecom capability pack template", () => {
  test("pins only the registry skills that exist, and names the rest", () => {
    const resolved = resolveWecomCapabilityPack([
      { slug: "wecomcli-doc", latestVersion: 3 },
      { slug: "wecomcli-shared", latestVersion: 1 },
      { slug: "unrelated", latestVersion: 9 },
    ]);
    expect(resolved.pack.slug).toBe("wecom");
    expect(resolved.pack.skills).toEqual([
      { slug: "wecomcli-doc", version: 3 },
      { slug: "wecomcli-shared", version: 1 },
    ]);
    expect(resolved.missingSkillSlugs).toHaveLength(WECOM_SKILL_SLUGS.length - 2);
    expect(resolved.missingSkillSlugs).not.toContain("wecomcli-doc");
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      npmPackage: "@wecom/cli",
      lockedVersion: WECOM_CONNECTOR.lockedVersion,
      minVersion: "1.2.1",
      loginArgs: ["auth", "init", "--noninteractive", "--output-qrcode"],
      loginMode: "qrcode",
    });
    expect(resolved.pack.connectors?.[0]?.lockedVersion).not.toMatch(/[\^~*]|latest/);
  });

  test("a team with none of the skills still gets the connector", () => {
    const resolved = resolveWecomCapabilityPack([]);
    expect(resolved.pack.skills).toEqual([]);
    expect(resolved.pack.connectors).toHaveLength(1);
    expect(resolved.missingSkillSlugs).toEqual([...WECOM_SKILL_SLUGS]);
  });
});
