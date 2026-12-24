import { describe, expect, test } from "vitest";
import {
  ELEVENLABS_CONNECTOR,
  ELEVENLABS_SKILL_SLUGS,
  mergeElevenlabsSkillPins,
  resolveElevenlabsCapabilityPack,
} from "./elevenlabs";

describe("elevenlabs capability pack", () => {
  test("locks the official CLI and pins registry skills that exist", () => {
    const resolved = resolveElevenlabsCapabilityPack([
      { slug: "text-to-speech", latestVersion: 2 },
      { slug: "unrelated", latestVersion: 9 },
    ]);
    expect(resolved.pack.slug).toBe("elevenlabs");
    expect(resolved.pack.displayName).toBe("ElevenLabs");
    expect(resolved.pack.skills).toEqual([{ slug: "text-to-speech", version: 2 }]);
    expect(resolved.missingSkillSlugs).toHaveLength(ELEVENLABS_SKILL_SLUGS.length - 1);
    expect(resolved.pack.connectors?.[0]).toMatchObject({
      key: "elevenlabs",
      npmPackage: "@elevenlabs/cli",
      detectBin: "elevenlabs",
      lockedVersion: "1.20.0",
      minVersion: "1.20.0",
      loginArgs: ["auth", "login"],
      loginCheckArgs: ["auth", "status"],
      loginMode: "browser",
    });
    expect(ELEVENLABS_CONNECTOR.lockedVersion).not.toMatch(/[\^~*]|latest/);
  });

  test("keeps an existing pin and reports skills that are not pinned yet", () => {
    const merged = mergeElevenlabsSkillPins(
      [{ slug: "text-to-speech", version: 1 }],
      [
        { slug: "text-to-speech", latestVersion: 4 },
        { slug: "agents", latestVersion: 2 },
      ],
    );
    expect(merged.skills).toEqual([
      { slug: "text-to-speech", version: 1 },
      { slug: "agents", version: 2 },
    ]);
    expect(merged.unpinnedSlugs).toEqual(["agents"]);
  });
});
