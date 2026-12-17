import { describe, expect, it } from "vitest";
import { capabilityPacksVisible } from "@/lib/config/capability-packs-visibility";

describe("capabilityPacksVisible", () => {
  it("hides the surface for the copilot361 brand even when the flag is on", () => {
    expect(capabilityPacksVisible({ capabilityPacks: true }, "copilot361")).toBe(false);
    expect(capabilityPacksVisible({}, "copilot361")).toBe(false);
  });

  it("follows the flag for every other brand, and stays on when the flag is omitted", () => {
    expect(capabilityPacksVisible({ capabilityPacks: true }, "teamclu")).toBe(true);
    expect(capabilityPacksVisible({}, "teamclu")).toBe(true);
    expect(capabilityPacksVisible({}, "betly")).toBe(true);
    expect(capabilityPacksVisible({ capabilityPacks: false }, "teamclu")).toBe(false);
    expect(capabilityPacksVisible({ capabilityPacks: false }, "belayo")).toBe(false);
  });
});
