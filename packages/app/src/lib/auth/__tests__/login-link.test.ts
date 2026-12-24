import { describe, it, expect, vi } from "vitest";
import {
  LoginLinkHttpError,
  parseLoginLink,
  previewLoginHandoff,
} from "@/lib/auth/login-link";

describe("parseLoginLink", () => {
  it("parses custom scheme login deep links with optional cloud_api_url", () => {
    expect(parseLoginLink("teamclu://login?code=abc-123")).toEqual({
      code: "abc-123",
      cloudApiUrl: null,
    });
    expect(
      parseLoginLink(
        "teamclu://login?code=abc-123&cloud_api_url=https%3A%2F%2Fapi.teamclu-dev.ucar.cc",
      ),
    ).toEqual({
      code: "abc-123",
      cloudApiUrl: "https://api.teamclu-dev.ucar.cc",
    });
  });

  it("parses pasted web landing URLs and extracts origin as cloudApiUrl", () => {
    expect(parseLoginLink("https://api.teamclu.cn/login/tok_42")).toEqual({
      code: "tok_42",
      cloudApiUrl: "https://api.teamclu.cn",
    });
    expect(parseLoginLink("https://api.teamclu.cn/login/tok_42", { deeplinkOnly: true })).toBeNull();
  });

  it("accepts amux:// only when pasted, not as an OS deep link", () => {
    expect(parseLoginLink("amux://login?code=xyz")).toEqual({
      code: "xyz",
      cloudApiUrl: null,
    });
    expect(parseLoginLink("amux://login?code=xyz", { deeplinkOnly: true })).toBeNull();
  });

  it("rejects invite links, join links, and malformed inputs", () => {
    expect(parseLoginLink("teamclu://invite?token=abc")).toBeNull();
    expect(parseLoginLink("teamclu://join?token=abc")).toBeNull();
    expect(parseLoginLink("https://api.teamclu.cn/join/abc")).toBeNull();
    expect(parseLoginLink("teamclu://login?code=")).toBeNull();
    expect(parseLoginLink("bare-token-only")).toBeNull();
    expect(parseLoginLink("")).toBeNull();
  });
});

describe("previewLoginHandoff", () => {
  it("fetches read-only preview metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          provider: "betly",
          orgName: "Rock Gym",
          displayName: "Alice",
          role: "owner",
          willProvisionOrg: true,
          expiresAt: "2026-12-24T09:10:00.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const out = await previewLoginHandoff("https://api.teamclu.cn/", "code_1", fetchMock as typeof fetch);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.teamclu.cn/v1/auth/sso/handoff/preview?code=code_1",
    );
    expect(out.orgName).toBe("Rock Gym");
    expect(out.willProvisionOrg).toBe(true);
  });

  it("surfaces structured error code on 410", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: "handoff_expired", message: "expired" } }),
        { status: 410, headers: { "Content-Type": "application/json" } },
      ),
    );
    await expect(
      previewLoginHandoff("https://api.teamclu.cn", "old", fetchMock as typeof fetch),
    ).rejects.toMatchObject({
      name: "LoginLinkHttpError",
      status: 410,
      code: "handoff_expired",
    } satisfies Partial<LoginLinkHttpError>);
  });
});
