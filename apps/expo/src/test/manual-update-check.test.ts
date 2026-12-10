import { afterEach, describe, expect, it } from "vitest";

import {
  isManualUpdateCheckAvailable,
  registerManualUpdateCheck,
  requestManualUpdateCheck,
} from "../features/updates/manual-update-check";

describe("manual update check", () => {
  let unregister: (() => void) | null = null;
  afterEach(() => {
    unregister?.();
    unregister = null;
  });

  it("is unsupported when no update prompt is mounted", async () => {
    expect(isManualUpdateCheckAvailable()).toBe(false);
    await expect(requestManualUpdateCheck()).resolves.toEqual({ kind: "unsupported" });
  });

  it("forwards to the registered prompt", async () => {
    unregister = registerManualUpdateCheck(async () => ({ kind: "available", version: "1.4.0" }));
    expect(isManualUpdateCheckAvailable()).toBe(true);
    await expect(requestManualUpdateCheck()).resolves.toEqual({ kind: "available", version: "1.4.0" });
  });

  it("reports a throwing check as failed", async () => {
    unregister = registerManualUpdateCheck(async () => {
      throw new Error("offline");
    });
    await expect(requestManualUpdateCheck()).resolves.toEqual({ kind: "failed" });
  });

  it("unregisters only its own handler", async () => {
    const first = registerManualUpdateCheck(async () => ({ kind: "upToDate" }));
    unregister = registerManualUpdateCheck(async () => ({ kind: "failed" }));
    first();
    expect(isManualUpdateCheckAvailable()).toBe(true);
  });
});
