import type { DaemonUpdateResult } from "@teamclu/app/proto/teamclu_pb";

import type { DaemonUpdateArgs } from "../../lib/teamclu/runtime-rpc";
import type { ActorClientVersion } from "./actor-api";
import type { AgentManagementGrant } from "./agent-access-api";

/**
 * An agent's daemon version(s) and the owner-only self-update.
 *
 * Versions come from `GET /v1/actors/:id` `clientVersions` (the `daemon`
 * rows). Checking and installing are both the `DaemonUpdate` RPC, each spending
 * its own single-use `daemon:update` grant whose nonce is the RPC request id.
 */

export const DAEMON_UPDATE_SCOPE = "daemon:update";

export type DaemonUpdateStatus =
  | "up_to_date"
  | "update_available"
  | "started"
  | "in_progress"
  | "unsupported";

export type DaemonUpdateOutcome = {
  status: DaemonUpdateStatus;
  currentVersion: string;
  latestVersion: string;
  detail: string;
};

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "up_to_date",
  "update_available",
  "started",
  "in_progress",
  "unsupported",
]);

/** The daemon rows, most recently reported first. */
export function daemonClientVersions(
  versions: ReadonlyArray<ActorClientVersion>,
): ActorClientVersion[] {
  return versions
    .filter((v) => v.clientType === "daemon")
    .sort((a, b) => reportedAtMs(b) - reportedAtMs(a));
}

/** The highest daemon version across the agent's devices, or null. */
export function newestDaemonVersion(versions: ReadonlyArray<ActorClientVersion>): string | null {
  let newest: string | null = null;
  for (const row of versions) {
    if (row.clientType !== "daemon") continue;
    if (newest === null || compareVersions(row.version, newest) > 0) newest = row.version;
  }
  return newest;
}

function reportedAtMs(row: ActorClientVersion): number {
  return row.lastReportedAt ? Date.parse(row.lastReportedAt) || 0 : 0;
}

/**
 * Semver-ish comparison: numeric core (`1.2.10` > `1.2.9`), a release beats
 * its own prerelease, prerelease identifiers compare numerically when both
 * are numbers (`beta.10` > `beta.9`). A leading `v` is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  const length = Math.max(coreA.length, coreB.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (coreA[i] ?? 0) - (coreB[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  if (preA.length === 0 || preB.length === 0) {
    return preA.length === preB.length ? 0 : preA.length === 0 ? 1 : -1;
  }
  const preLength = Math.max(preA.length, preB.length);
  for (let i = 0; i < preLength; i += 1) {
    const x = preA[i];
    const y = preB[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return Math.sign(nx - ny);
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function splitVersion(value: string): [number[], string[]] {
  const trimmed = value.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const dash = trimmed.indexOf("-");
  const core = dash === -1 ? trimmed : trimmed.slice(0, dash);
  const pre = dash === -1 ? "" : trimmed.slice(dash + 1);
  return [
    core.split(".").map((part) => Number.parseInt(part, 10) || 0),
    pre ? pre.split(".") : [],
  ];
}

export function toDaemonUpdateOutcome(result: DaemonUpdateResult): DaemonUpdateOutcome {
  if (!KNOWN_STATUSES.has(result.status)) {
    throw new Error(`Unknown daemon update status: ${result.status || "(empty)"}`);
  }
  return {
    status: result.status as DaemonUpdateStatus,
    currentVersion: result.currentVersion,
    latestVersion: result.latestVersion,
    detail: result.detail,
  };
}

/**
 * Mints a fresh `daemon:update` grant and spends it on one `DaemonUpdate`
 * RPC. `install: false` only reports versions; `install: true` asks the
 * daemon to install the newer build and restart once idle.
 */
export async function requestDaemonUpdate(args: {
  agentId: string;
  teamId: string;
  install: boolean;
  mintGrant: (
    agentId: string,
    input: { teamId: string; scopes: string[] },
  ) => Promise<AgentManagementGrant>;
  rpc: { daemonUpdate: (args: DaemonUpdateArgs) => Promise<DaemonUpdateResult> };
  timeoutMs?: number;
}): Promise<DaemonUpdateOutcome> {
  const grant = await args.mintGrant(args.agentId, {
    teamId: args.teamId,
    scopes: [DAEMON_UPDATE_SCOPE],
  });
  const result = await args.rpc.daemonUpdate({
    targetActorId: args.agentId,
    grant: grant.grant,
    requestId: grant.nonce,
    requesterActorId: grant.requesterActorId,
    install: args.install,
    timeoutMs: args.timeoutMs,
  });
  return toDaemonUpdateOutcome(result);
}
