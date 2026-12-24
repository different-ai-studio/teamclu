import { create } from "@bufbuild/protobuf";
import { DaemonUpdateResultSchema } from "@teamclu/app/proto/teamclu_pb";
import { describe, expect, it, vi } from "vitest";

import type { ActorClientVersion } from "../features/actors/actor-api";
import {
  compareVersions,
  daemonClientVersions,
  newestDaemonVersion,
  requestDaemonUpdate,
} from "../features/actors/daemon-update";

function row(partial: Partial<ActorClientVersion>): ActorClientVersion {
  return {
    clientType: "daemon",
    version: "0.1.0",
    deviceId: "d",
    build: null,
    lastReportedAt: null,
    ...partial,
  };
}

describe("daemon versions", () => {
  it("keeps daemon rows, most recently reported first", () => {
    const rows = daemonClientVersions([
      row({ deviceId: "old", lastReportedAt: "2026-12-01T00:00:00Z" }),
      row({ clientType: "ios", deviceId: "phone" }),
      row({ deviceId: "new", lastReportedAt: "2026-12-10T00:00:00Z" }),
    ]);
    expect(rows.map((r) => r.deviceId)).toEqual(["new", "old"]);
  });

  it("picks the highest daemon version", () => {
    expect(
      newestDaemonVersion([
        row({ version: "0.9.10" }),
        row({ version: "0.9.9" }),
        row({ clientType: "desktop", version: "9.0.0" }),
      ]),
    ).toBe("0.9.10");
    expect(newestDaemonVersion([row({ clientType: "ios" })])).toBeNull();
  });

  it("compares semver-ish versions", () => {
    expect(compareVersions("1.2.10", "1.2.9")).toBe(1);
    expect(compareVersions("v1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.0", "1.2.0-beta.3")).toBe(1);
    expect(compareVersions("1.2.0-beta.10", "1.2.0-beta.9")).toBe(1);
    expect(compareVersions("1.2.0-beta.1", "1.3.0")).toBe(-1);
  });
});

describe("requestDaemonUpdate", () => {
  it("mints a daemon:update grant and spends it on one RPC with the nonce", async () => {
    const mintGrant = vi.fn().mockResolvedValue({
      grant: "grant-token",
      expiresAt: null,
      nonce: "nonce-1",
      requesterActorId: "m1",
      targetAgentId: "agent-1",
      scopes: ["daemon:update"],
    });
    const daemonUpdate = vi.fn().mockResolvedValue(
      create(DaemonUpdateResultSchema, {
        currentVersion: "0.9.0",
        latestVersion: "0.9.1",
        status: "update_available",
      }),
    );

    const outcome = await requestDaemonUpdate({
      agentId: "agent-1",
      teamId: "team-1",
      install: false,
      mintGrant,
      rpc: { daemonUpdate },
    });

    expect(mintGrant).toHaveBeenCalledWith("agent-1", {
      teamId: "team-1",
      scopes: ["daemon:update"],
    });
    expect(daemonUpdate).toHaveBeenCalledWith({
      targetActorId: "agent-1",
      grant: "grant-token",
      requestId: "nonce-1",
      requesterActorId: "m1",
      install: false,
      timeoutMs: undefined,
    });
    expect(outcome).toEqual({
      status: "update_available",
      currentVersion: "0.9.0",
      latestVersion: "0.9.1",
      detail: "",
    });
  });

  it("does not call the daemon when the grant is refused", async () => {
    const daemonUpdate = vi.fn();
    await expect(
      requestDaemonUpdate({
        agentId: "agent-1",
        teamId: "team-1",
        install: true,
        mintGrant: vi.fn().mockRejectedValue(new Error("only the agent's owner")),
        rpc: { daemonUpdate },
      }),
    ).rejects.toThrow("only the agent's owner");
    expect(daemonUpdate).not.toHaveBeenCalled();
  });

  it("rejects an unknown status", async () => {
    await expect(
      requestDaemonUpdate({
        agentId: "agent-1",
        teamId: "team-1",
        install: false,
        mintGrant: vi.fn().mockResolvedValue({
          grant: "g",
          expiresAt: null,
          nonce: "n",
          requesterActorId: "m1",
          targetAgentId: "agent-1",
          scopes: [],
        }),
        rpc: {
          daemonUpdate: vi.fn().mockResolvedValue(
            create(DaemonUpdateResultSchema, { status: "exploded" }),
          ),
        },
      }),
    ).rejects.toThrow("Unknown daemon update status");
  });
});
