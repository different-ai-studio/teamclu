import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import { readSkillMarkdown, SkillPackageError, skillMarkdownBody } from "../features/actors/skill-package";
import { createTeamResourcesApi } from "../features/actors/team-resources-api";
import { sha256Hex } from "../lib/sha256";

const SKILL = "---\nname: deploy-check\n---\n\n# Deploy check\n\n发布前检查。\n";

describe("sha256Hex", () => {
  it("matches the standard vectors", () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex(strToU8("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // Two blocks.
    expect(sha256Hex(strToU8("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });
});

describe("readSkillMarkdown", () => {
  it("reads a Deflate SKILL.md at the root", () => {
    const zip = zipSync({ "SKILL.md": strToU8(SKILL), "scripts/run.sh": strToU8("echo\n") });
    expect(readSkillMarkdown(zip)).toBe(SKILL);
  });

  it("takes the shallowest SKILL.md from a wrapped, stored package", () => {
    const zip = zipSync(
      { "pack/docs/SKILL.md": strToU8("# Deeper\n"), "pack/SKILL.md": strToU8("# Nested\n") },
      { level: 0 },
    );
    expect(readSkillMarkdown(zip)).toBe("# Nested\n");
  });

  it("is null without SKILL.md and throws on bytes that are not a zip", () => {
    expect(readSkillMarkdown(zipSync({ "README.md": strToU8("x") }))).toBeNull();
    expect(() => readSkillMarkdown(strToU8("not a zip"))).toThrow(SkillPackageError);
  });
});

describe("skillMarkdownBody", () => {
  it("strips closed front matter only", () => {
    expect(skillMarkdownBody(SKILL)).toBe("# Deploy check\n\n发布前检查。");
    expect(skillMarkdownBody("# Title\n")).toBe("# Title\n");
    expect(skillMarkdownBody("---\nname: x\n# open")).toBe("---\nname: x\n# open");
  });
});

describe("team skill detail API", () => {
  it("decodes detail with versions newest first and encodes a Chinese slug", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          displayName: " ",
          whenNotToUse: "z",
          requires: ["feishu"],
          ownerActorId: "a1",
          versions: [
            { version: 1, changelog: "first" },
            { version: 2, changelog: "second", createdAt: "2026-12-01T00:00:00Z" },
          ],
        }),
      ),
    );
    const api = createTeamResourcesApi({
      baseUrl: "https://cloud.test",
      getAccessToken: async () => "tok",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const detail = await api.skillDetail("t1", "整车成本", "me");
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `https://cloud.test/v1/teams/t1/skills/${encodeURIComponent("整车成本")}?actorId=me`,
    );
    expect(detail.displayName).toBeNull();
    expect(detail.requires).toEqual(["feishu"]);
    expect(detail.versions.map((v) => v.version)).toEqual([2, 1]);
  });

  it("SKILL.md: signs the version, fetches without the bearer, checks the hash", async () => {
    const zip = zipSync({ "SKILL.md": strToU8(SKILL) });
    const hash = sha256Hex(zip);
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let body: Uint8Array = zip;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.startsWith("https://cloud.test/")) {
        return new Response(
          JSON.stringify({ url: "https://oss.test/p.zip?sig=1", contentHash: hash, size: zip.length }),
        );
      }
      return new Response(body as unknown as BodyInit);
    });
    const api = createTeamResourcesApi({
      baseUrl: "https://cloud.test",
      getAccessToken: async () => "tok",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(await api.skillMarkdown("t1", "deploy-check", 3)).toBe(SKILL);
    expect(calls[0].url).toBe("https://cloud.test/v1/teams/t1/skills/deploy-check/versions/3/download");
    expect(calls[1].url).toBe("https://oss.test/p.zip?sig=1");
    expect(calls[1].init?.headers).toBeUndefined();

    body = strToU8("tampered");
    await expect(api.skillMarkdown("t1", "deploy-check", 3)).rejects.toMatchObject({
      code: "hashMismatch",
    });
  });
});
