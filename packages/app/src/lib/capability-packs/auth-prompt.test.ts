import { describe, expect, test } from "vitest";
import type { CapabilityPackConnector } from "@/lib/backend/cloud-api/capability-packs";
import type { ConnectorProbe } from "@/lib/daemon/capability-connectors";
import { authStartConnector, connectorsNeedingAuth } from "./auth-prompt";

function connector(overrides: Partial<CapabilityPackConnector> = {}): CapabilityPackConnector {
  return {
    key: "wecom-cli",
    npmPackage: "@wecom/cli",
    lockedVersion: "1.3.4",
    detectBin: "wecom-cli",
    detectArgs: ["--version"],
    minVersion: "1.2.1",
    loginCheckArgs: ["auth", "show", "--status"],
    loginArgs: ["auth", "init"],
    loginMode: "qrcode",
    source: "npm",
    registryUrl: null,
    ...overrides,
  };
}

function probe(status: ConnectorProbe["status"]): ConnectorProbe {
  return { status, installedVersion: "1.3.4", updateAvailable: false, detail: null };
}

describe("connectorsNeedingAuth", () => {
  test("an installed pack that is signed out needs auth", () => {
    const cli = connector();
    expect(
      connectorsNeedingAuth(
        { installed: true, connectors: [cli] },
        { "wecom-cli": probe("not_logged_in") },
      ),
    ).toEqual([cli]);
  });

  test("a pack that is not installed on this machine has nothing to authorize", () => {
    expect(
      connectorsNeedingAuth(
        { installed: false, connectors: [connector()] },
        { "wecom-cli": probe("not_logged_in") },
      ),
    ).toEqual([]);
  });

  test("a connector with no sign-in, or one already available, is skipped", () => {
    const ready = connector({ key: "ready" });
    const plain = connector({ key: "plain", loginMode: "none", loginArgs: [], loginCheckArgs: [] });
    const pending = connector({ key: "pending", loginMode: "token", loginArgs: [] });
    expect(
      connectorsNeedingAuth(
        { installed: true, connectors: [ready, plain, pending] },
        {
          ready: probe("available"),
          plain: probe("not_logged_in"),
          pending: probe("not_logged_in"),
        },
      ),
    ).toEqual([pending]);
  });

  test("a probe that has not come back yet does not show the button", () => {
    expect(
      connectorsNeedingAuth({ installed: true, connectors: [connector()] }, {}),
    ).toEqual([]);
  });
});

describe("authStartConnector", () => {
  test("one interactive connector starts on the click that opened the panel", () => {
    const cli = connector();
    expect(authStartConnector([cli])).toBe(cli);
  });

  test("a token connector and a choice of several wait inside the panel", () => {
    const token = connector({ key: "token", loginMode: "token", loginArgs: [] });
    const other = connector({ key: "other", loginMode: "browser" });
    expect(authStartConnector([token])).toBeNull();
    expect(authStartConnector([token, other])).toBeNull();
    expect(authStartConnector([])).toBeNull();
  });
});
