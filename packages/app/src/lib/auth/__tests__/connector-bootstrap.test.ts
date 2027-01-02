import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingConnectorBootstrap,
  drainPendingConnectorBootstrap,
  parseConnectorBootstrapList,
  peekPendingConnectorBootstrapKeys,
  setPendingConnectorBootstrap,
} from "@/lib/auth/connector-bootstrap";
import { redactObject } from "@/lib/diagnostics/diag-redact";
import {
  isOrgRequiredPack,
  isPartnerManagedPack,
  type CapabilityPack,
} from "@/lib/backend/cloud-api/capability-packs";

function betlyPack(): CapabilityPack {
  return {
    id: "pack-1",
    teamId: "team-1",
    slug: "betly-core",
    displayName: "Betly",
    summary: "Betly data and ticket tools",
    skills: [{ slug: "dynamic-query", version: 1 }],
    connectors: [
      {
        key: "betly-cli",
        npmPackage: "@betly/cli",
        lockedVersion: "0.2.0",
        detectBin: "betly",
        detectArgs: ["--version"],
        minVersion: "0.2.0",
        loginCheckArgs: ["whoami"],
        loginArgs: ["login"],
        bootstrapLoginArgs: ["login", "--from-grant-stdin"],
        runtimeEnv: { BETLY_NO_UPDATE_CHECK: "1" },
        loginMode: "browser",
        source: "npm",
        registryUrl: null,
      },
    ],
    installed: true,
    managedByPartner: "betly",
    installPolicy: "org_required",
    revision: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
  };
}

describe("connector-bootstrap (memory-only handoff grants)", () => {
  beforeEach(() => {
    clearPendingConnectorBootstrap();
  });

  it("parses valid items, never persists to localStorage, and clears on sign-out", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const items = parseConnectorBootstrapList([
      { connectorKey: "betly-cli", grant: "opaque-secret-1" },
      { connectorKey: "", grant: "ignored" },
      { connectorKey: "no-grant" },
    ]);
    expect(items).toEqual([{ connectorKey: "betly-cli", grant: "opaque-secret-1" }]);

    setPendingConnectorBootstrap(items, 1_000);
    expect(peekPendingConnectorBootstrapKeys(1_000)).toEqual(["betly-cli"]);
    expect(setItemSpy).not.toHaveBeenCalled();

    // Auto-expires after 5 minutes.
    expect(peekPendingConnectorBootstrapKeys(1_000 + 5 * 60 * 1000)).toEqual([]);

    setPendingConnectorBootstrap(items, 1_000);
    clearPendingConnectorBootstrap();
    expect(peekPendingConnectorBootstrapKeys(1_000)).toEqual([]);
    setItemSpy.mockRestore();
  });

  it("drains matching partner-managed connectors once and pops before daemon call", async () => {
    setPendingConnectorBootstrap([{ connectorKey: "betly-cli", grant: "grant-once" }], 1_000);

    const bootstrapLogin = vi.fn(async () => {
      // Grant must already be popped from memory before I/O completes.
      expect(peekPendingConnectorBootstrapKeys(1_000)).toEqual([]);
      return { authenticated: true, version: "0.2.0" };
    });

    const res = await drainPendingConnectorBootstrap({
      teamId: "team-1",
      packs: [betlyPack()],
      bootstrapLogin,
      nowMs: 1_000,
    });

    expect(bootstrapLogin).toHaveBeenCalledTimes(1);
    expect(res.succeeded).toEqual([
      { connectorKey: "betly-cli", packSlug: "betly-core", version: "0.2.0" },
    ]);
    expect(res.failed).toEqual([]);
  });

  it("ignores non-partner packs and scrubs grant from error messages on failure", async () => {
    const nonPartner: CapabilityPack = {
      ...betlyPack(),
      managedByPartner: null,
      installPolicy: "opt_in",
    };
    expect(isPartnerManagedPack(nonPartner)).toBe(false);
    expect(isOrgRequiredPack(betlyPack())).toBe(true);

    setPendingConnectorBootstrap([{ connectorKey: "betly-cli", grant: "super-secret-grant" }], 1_000);
    const nonPartnerRes = await drainPendingConnectorBootstrap({
      teamId: "team-1",
      packs: [nonPartner],
      bootstrapLogin: vi.fn(),
      nowMs: 1_000,
    });
    expect(nonPartnerRes.succeeded).toEqual([]);
    expect(peekPendingConnectorBootstrapKeys(1_000)).toEqual(["betly-cli"]);

    const failRes = await drainPendingConnectorBootstrap({
      teamId: "team-1",
      packs: [betlyPack()],
      bootstrapLogin: vi.fn(async () => {
        throw new Error("daemon rejected super-secret-grant");
      }),
      nowMs: 1_000,
    });
    expect(failRes.failed).toHaveLength(1);
    expect(failRes.failed[0]?.message).not.toContain("super-secret-grant");
    expect(failRes.failed[0]?.message).toContain("[redacted]");
    expect(peekPendingConnectorBootstrapKeys(1_000)).toEqual([]);
  });

  it("redacts connectorBootstrap and grant keys in diagnostics payloads", () => {
    const redacted = redactObject({
      connectorBootstrap: [{ connectorKey: "betly-cli", grant: "secret-123" }],
      grant: "direct-secret",
      connectorKey: "betly-cli",
    });
    expect(redacted.connectorBootstrap).toBe("[redacted]");
    expect(redacted.grant).toBe("[redacted]");
    expect(redacted.connectorKey).toBe("betly-cli");
  });
});
