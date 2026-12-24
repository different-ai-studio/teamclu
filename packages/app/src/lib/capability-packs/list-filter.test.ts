import { describe, expect, test } from "vitest";
import { capabilityPackMatchesQuery } from "./list-filter";

const pack = {
  displayName: "企业微信",
  slug: "wecom",
  summary: "企业微信官方 CLI",
};

describe("capabilityPackMatchesQuery", () => {
  test("matches the name, the slug, or the summary", () => {
    expect(capabilityPackMatchesQuery(pack, "")).toBe(true);
    expect(capabilityPackMatchesQuery(pack, " 企业 ")).toBe(true);
    expect(capabilityPackMatchesQuery(pack, "WECOM")).toBe(true);
    expect(capabilityPackMatchesQuery(pack, "cli")).toBe(true);
    expect(capabilityPackMatchesQuery(pack, "slack")).toBe(false);
  });
});
