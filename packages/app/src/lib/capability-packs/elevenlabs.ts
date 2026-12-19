import type { CapabilityPackConnector, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import type { RegistrySkillVersion } from "@/lib/capability-packs/feishu";

/**
 * Official skills from https://github.com/elevenlabs/skills.
 * A pack only pins a slug the team registry already has.
 *
 * The hosted MCP at `https://api.elevenlabs.io/v1/mcp` needs a Client ID
 * Metadata Document. TeamClu does not publish one, and that server has no
 * dynamic client registration, so this pack uses the official CLI instead.
 * `elevenlabs auth login` is browser PKCE. `auth status` exits 0 even when
 * signed out and prints `"logged_in": false`; the daemon already treats
 * that as signed out.
 */
export const ELEVENLABS_SKILL_SLUGS = [
  "text-to-speech",
  "speech-to-text",
  "speech-engine",
  "realtime",
  "migration",
  "agents",
  "sound-effects",
  "music",
  "voice-changer",
  "voice-isolator",
  "dubbing",
  "onboarding",
  "setup-api-key",
] as const;

/** Locked to the published 1.20.0. A newer release is a catalog edit, not an automatic upgrade. */
export const ELEVENLABS_CONNECTOR: CapabilityPackConnector = {
  key: "elevenlabs",
  npmPackage: "@elevenlabs/cli",
  lockedVersion: "1.20.0",
  detectBin: "elevenlabs",
  detectArgs: ["--version"],
  minVersion: "1.20.0",
  loginCheckArgs: ["auth", "status"],
  loginArgs: ["auth", "login"],
  loginMode: "browser",
  source: "npm",
  registryUrl: null,
};

export const ELEVENLABS_PACK_SLUG = "elevenlabs";

export function resolveElevenlabsCapabilityPack(registry: readonly RegistrySkillVersion[]): {
  pack: CapabilityPackWrite;
  missingSkillSlugs: string[];
} {
  const versions = new Map(registry.map((row) => [row.slug, row.latestVersion]));
  const skills: { slug: string; version: number }[] = [];
  const missingSkillSlugs: string[] = [];
  for (const slug of ELEVENLABS_SKILL_SLUGS) {
    const version = versions.get(slug);
    if (typeof version === "number" && version >= 1) skills.push({ slug, version });
    else missingSkillSlugs.push(slug);
  }
  return {
    pack: {
      slug: ELEVENLABS_PACK_SLUG,
      displayName: "ElevenLabs",
      summary: "ElevenLabs 官方 CLI（@elevenlabs/cli）和官方技能。浏览器登录，凭证留在本机。",
      skills,
      connectors: [ELEVENLABS_CONNECTOR],
    },
    missingSkillSlugs,
  };
}

export function mergeElevenlabsSkillPins(
  pinned: readonly { slug: string; version: number }[],
  registry: readonly RegistrySkillVersion[],
): {
  skills: { slug: string; version: number }[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
} {
  const resolved = resolveElevenlabsCapabilityPack(registry);
  const pinnedVersion = new Map(pinned.map((skill) => [skill.slug, skill.version]));
  const available = resolved.pack.skills ?? [];
  return {
    skills: available.map((skill) => ({
      slug: skill.slug,
      version: pinnedVersion.get(skill.slug) ?? skill.version,
    })),
    missingFromRegistry: resolved.missingSkillSlugs,
    unpinnedSlugs: available
      .filter((skill) => !pinnedVersion.has(skill.slug))
      .map((skill) => skill.slug),
  };
}
