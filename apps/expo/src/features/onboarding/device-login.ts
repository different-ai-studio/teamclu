/**
 * 扫码登录 (#2322): a phone signs in by scanning the QR code the signed-in
 * desktop shows, then waits for the desktop to confirm. The phone ends up with
 * a session for the same account.
 *
 * Pure logic only — QR parsing, the two unauthenticated Cloud API calls, and
 * the claim → poll → adopt state machine. The scanner UI lives in
 * `screens/DeviceLoginScreen.tsx`; adopting the refresh token goes through the
 * onboarding controller's `signInWithDeviceLogin`, which reuses the identity
 * switch path (`adoptRefreshSession` → `setRefreshSession`).
 *
 * Contract: `docs/openapi/teamclu-api.v1.yaml`, `/v1/auth/device-login/*`.
 */

import { CloudApiError } from "../../lib/cloud-api/client";
import {
  normalizeServerEndpoint,
  probeServerEndpoint,
  type ProbeOutcome,
} from "../../lib/cloud-api/server-endpoint";

/** The one-time code is 32 random bytes in base64url (FC `isDeviceLoginSecret`). */
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The number-matching code the claim answers with: "10"–"99". */
const MATCH_CODE_PATTERN = /^[1-9][0-9]$/;

export type ParsedDeviceLoginPayload = {
  code: string;
  /** Canonical `http(s)` Cloud API base URL carried by the QR/link, or null. */
  server: string | null;
};

/**
 * Normalizes a `server` URL carried by a device-login QR payload or deep link.
 * Unlike interactive input in ServerSettingsSheet, an explicit `http://` or
 * `https://` scheme is required and embedded credentials are rejected.
 */
export function normalizeDeviceLoginServer(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  return normalizeServerEndpoint(trimmed);
}

/** Human-readable host (plus optional port/path) for confirmation prompts. */
export function displayDeviceLoginServer(server: string): string {
  try {
    const parsed = new URL(server);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return server.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }
}

/**
 * Parses a device-login QR payload or deep link into `{ code, server }`, or
 * null when `raw` is not a valid device-login link.
 *
 * Accepts any scheme (`teamclu://`, `com.teamclu://`, brand schemes) as long as
 * host/path is `device-login`, `https://<origin>/device-login?…`, and the bare
 * path expo-router hands `redirectSystemPath` (`device-login?code=…` or
 * `/device-login?code=…`). When `server` is omitted on a web URL payload,
 * falls back to that URL's origin.
 */
export function parseDeviceLoginPayload(
  raw: string | null | undefined,
): ParsedDeviceLoginPayload | null {
  const value = (raw ?? "").trim();
  if (!value) return null;

  // The desktop's QR code is `https://<api host>/device-login?…` (so WeChat /
  // the system camera land on a web page). App links are
  // `scheme://device-login?…`, `scheme:///device-login?…`, `scheme:device-login?…`
  // or a bare `device-login?…` / `/device-login?…`.
  const match =
    /^(?:(https?:\/\/[^/?#]+)\/|[a-z][a-z0-9+.-]*:(?:\/\/)?)?\/*device-login\/?(\?[^#]*)?(?:#.*)?$/i.exec(
      value,
    );
  if (!match || !match[2]) return null;

  let code: string | null = null;
  let explicitServer: string | null | undefined;

  for (const pair of match[2].slice(1).split("&")) {
    const eq = pair.indexOf("=");
    const key = eq < 0 ? pair : pair.slice(0, eq);
    if (key !== "code" && key !== "server") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(eq < 0 ? "" : pair.slice(eq + 1));
    } catch {
      return null;
    }
    if (key === "code" && code === null) {
      if (!CODE_PATTERN.test(decoded)) return null;
      code = decoded;
    } else if (key === "server" && explicitServer === undefined) {
      const trimmed = decoded.trim();
      if (!trimmed) {
        explicitServer = null;
      } else {
        const normalized = normalizeDeviceLoginServer(trimmed);
        if (!normalized) return null;
        explicitServer = normalized;
      }
    }
  }

  if (!code) return null;

  if (explicitServer) {
    return { code, server: explicitServer };
  }
  if (match[1]) {
    const origin = normalizeDeviceLoginServer(match[1]);
    if (!origin) return null;
    return { code, server: origin };
  }
  return { code, server: null };
}

/**
 * The `code` of a device-login QR payload or deep link, or null when `raw` is
 * anything else.
 */
export function parseDeviceLoginCode(raw: string | null | undefined): string | null {
  return parseDeviceLoginPayload(raw)?.code ?? null;
}

/** In-app route for a device-login link, for `+native-intent`; null otherwise. */
export function deviceLoginRouteForLink(link: string | null | undefined): string | null {
  const parsed = parseDeviceLoginPayload(link);
  if (!parsed) return null;
  const params = new URLSearchParams({ code: parsed.code });
  if (parsed.server) params.set("server", parsed.server);
  return `/device-login?${params.toString()}`;
}

// ── Cloud API ────────────────────────────────────────────────────────────────

export type DeviceLoginClaim = {
  claimToken: string;
  /**
   * Two digits ("10"–"99") the user types on the desktop to approve, so a
   * desktop cannot approve a phone it is not looking at (number matching).
   */
  matchCode: string;
  displayName: string | null;
  orgName: string | null;
  expiresAt: string;
};

export type DeviceLoginRedeemStatus = "claimed" | "denied" | "consumed" | "expired";

export type DeviceLoginRedeem = {
  status: DeviceLoginRedeemStatus;
  refreshToken: string | null;
};

export type DeviceLoginClient = {
  claim: (code: string, deviceLabel: string) => Promise<DeviceLoginClaim>;
  redeem: (claimToken: string) => Promise<DeviceLoginRedeem>;
};

/**
 * Both endpoints are `auth: none` — the phone has no session yet — so this
 * cannot use `createCloudApiClient`, which refuses to send without a bearer.
 * Errors surface as `CloudApiError` with the HTTP status, like that client.
 */
export function createDeviceLoginClient(args: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}): DeviceLoginClient {
  const baseUrl = args.baseUrl.replace(/\/+$/, "");
  const fetchImpl = args.fetchImpl ?? fetch;

  async function post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let payload: { error?: { message?: string; code?: unknown } } | null = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new CloudApiError(
        response.status,
        payload?.error?.message ?? "Cloud API request failed.",
        typeof payload?.error?.code === "string" ? payload.error.code : null,
      );
    }
    if (payload === null) throw new Error("Cloud API returned a non-JSON response.");
    return payload as T;
  }

  return {
    async claim(code, deviceLabel) {
      const body = await post<Partial<DeviceLoginClaim>>("/v1/auth/device-login/claim", {
        code,
        deviceLabel,
      });
      if (typeof body.claimToken !== "string") {
        throw new Error("Device login claim returned no claim token.");
      }
      // Fail closed: without the number the desktop cannot be asked to match it.
      if (typeof body.matchCode !== "string" || !MATCH_CODE_PATTERN.test(body.matchCode)) {
        throw new Error("Device login claim returned no match code.");
      }
      return {
        claimToken: body.claimToken,
        matchCode: body.matchCode,
        displayName: body.displayName ?? null,
        orgName: body.orgName ?? null,
        expiresAt: body.expiresAt ?? "",
      };
    },
    async redeem(claimToken) {
      const body = await post<Partial<DeviceLoginRedeem>>("/v1/auth/device-login/redeem", {
        claimToken,
      });
      const status = body.status;
      if (status !== "claimed" && status !== "denied" && status !== "consumed" && status !== "expired") {
        throw new Error("Device login redeem returned an unknown status.");
      }
      return { status, refreshToken: body.refreshToken ?? null };
    },
  };
}

// ── Claim → poll → adopt ─────────────────────────────────────────────────────

export type DeviceLoginOutcome =
  | { kind: "signedIn" }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

export const DEVICE_LOGIN_POLL_INTERVAL_MS = 1500;
/** Consecutive network failures tolerated while waiting before giving up. */
const MAX_CONSECUTIVE_POLL_ERRORS = 5;

function isNotFound(error: unknown): boolean {
  return error instanceof CloudApiError && (error.status === 404 || error.status === 410);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Device login failed.";
}

/**
 * Claims `code`, waits for the desktop's decision, and adopts the session on
 * approval — exactly once. Never throws; every ending is an outcome.
 *
 * `onClaimed` fires after a successful claim so the UI can show whose account
 * this is. `isCancelled` is checked between every step; once it returns true
 * nothing more is sent and nothing is adopted.
 */
export async function runDeviceLogin(args: {
  client: DeviceLoginClient;
  code: string;
  deviceLabel: string;
  adopt: (refreshToken: string) => Promise<void>;
  onClaimed?: (claim: DeviceLoginClaim) => void;
  isCancelled?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  now?: () => number;
}): Promise<DeviceLoginOutcome> {
  const isCancelled = args.isCancelled ?? (() => false);
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = args.intervalMs ?? DEVICE_LOGIN_POLL_INTERVAL_MS;
  const now = args.now ?? Date.now;

  let claim: DeviceLoginClaim;
  try {
    claim = await args.client.claim(args.code, args.deviceLabel);
  } catch (error) {
    if (isCancelled()) return { kind: "cancelled" };
    if (isNotFound(error)) return { kind: "expired" };
    if (error instanceof CloudApiError && error.status === 400) return { kind: "expired" };
    return { kind: "failed", message: messageOf(error) };
  }
  if (isCancelled()) return { kind: "cancelled" };
  args.onClaimed?.(claim);

  // A local backstop in case the server's answer never arrives as `expired`.
  const deadline = Date.parse(claim.expiresAt);
  let consecutiveErrors = 0;

  for (;;) {
    if (isCancelled()) return { kind: "cancelled" };
    let result: DeviceLoginRedeem;
    try {
      result = await args.client.redeem(claim.claimToken);
      consecutiveErrors = 0;
    } catch (error) {
      if (isCancelled()) return { kind: "cancelled" };
      if (isNotFound(error)) return { kind: "expired" };
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        return { kind: "failed", message: messageOf(error) };
      }
      await sleep(intervalMs);
      continue;
    }
    if (isCancelled()) return { kind: "cancelled" };

    switch (result.status) {
      case "denied":
        return { kind: "denied" };
      case "expired":
        return { kind: "expired" };
      case "consumed":
        if (!result.refreshToken) return { kind: "expired" };
        try {
          await args.adopt(result.refreshToken);
        } catch (error) {
          return { kind: "failed", message: messageOf(error) };
        }
        return { kind: "signedIn" };
      case "claimed":
        if (Number.isFinite(deadline) && now() > deadline) return { kind: "expired" };
        await sleep(intervalMs);
        continue;
    }
  }
}

// ── Screen flow ──────────────────────────────────────────────────────────────

export type DeviceLoginEndedOutcome = Exclude<DeviceLoginOutcome, { kind: "signedIn" | "cancelled" }>;

export type DeviceLoginServerProbeFailure = Exclude<ProbeOutcome, { kind: "reachable" }>;

function defaultServerProbeError(outcome: DeviceLoginServerProbeFailure): string {
  if (outcome.kind === "badStatus") {
    return `That server answered with HTTP ${outcome.status} — it doesn't look like a TeamClu Cloud API.`;
  }
  return `Can't reach that server: ${outcome.reason}`;
}

export type DeviceLoginPhase =
  /**
   * Opened by a link rather than the in-app scanner. A link can be planted by
   * someone else (login CSRF: their desktop's code would sign this phone into
   * *their* account, or point the app at another server), so nothing is claimed
   * or switched until the user says this is their own computer's code.
   */
  | { kind: "confirmLink"; code: string; server: string | null }
  | { kind: "scanning"; notice: "notDeviceLoginCode" | null }
  | { kind: "claiming" }
  | { kind: "waiting"; claim: DeviceLoginClaim }
  | { kind: "signingIn" }
  | { kind: "ended"; outcome: DeviceLoginEndedOutcome };

export type DeviceLoginFlow = {
  getPhase: () => DeviceLoginPhase;
  subscribe: (listener: () => void) => () => void;
  /** The in-app scanner read `data`. A device-login code is claimed at once. */
  scanned: (data: string) => void;
  /** The user confirmed a linked code is theirs: claim it. */
  confirmLink: () => void;
  /** Back to the scanner from an ended run (or a declined link). */
  scanAgain: () => void;
  /** Leaving the screen: stop polling, adopt nothing. */
  dispose: () => void;
};

/**
 * The scanner screen's state machine, kept free of React so it can be tested.
 * `initialCode` (from a deep link or the landing page's 打开 App button) starts
 * at `confirmLink`; a scanned code claims immediately. When a QR/link carries a
 * `server` different from `currentServer()` and `adoptServer` is provided, the
 * flow probes `/v1/config/public`, persists & rebuilds the server stack, then
 * claims against that server.
 */
export function createDeviceLoginFlow(args: {
  client: DeviceLoginClient;
  deviceLabel: string;
  adopt: (refreshToken: string) => Promise<void>;
  initialCode?: string | null;
  initialServer?: string | null;
  currentServer?: () => string | null;
  probeServer?: (server: string) => Promise<ProbeOutcome>;
  adoptServer?: (server: string) => Promise<void>;
  createClient?: (baseUrl: string) => DeviceLoginClient;
  formatServerError?: (outcome: DeviceLoginServerProbeFailure) => string;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
}): DeviceLoginFlow {
  const initialServer = normalizeDeviceLoginServer(args.initialServer);
  let activeClient = args.client;
  let phase: DeviceLoginPhase = args.initialCode
    ? { kind: "confirmLink", code: args.initialCode, server: initialServer }
    : { kind: "scanning", notice: null };
  // Bumped on every start, scan-again and dispose, so a superseded run goes quiet.
  let run = 0;
  let lastRejected: string | null = null;
  const listeners = new Set<() => void>();

  const set = (next: DeviceLoginPhase) => {
    phase = next;
    for (const listener of listeners) listener();
  };

  const start = (code: string, server: string | null) => {
    const mine = ++run;
    const isCancelled = () => run !== mine;
    set({ kind: "claiming" });
    void (async () => {
      const targetServer = normalizeDeviceLoginServer(server);
      const current = normalizeDeviceLoginServer(args.currentServer?.());
      if (targetServer && args.adoptServer && targetServer !== current) {
        const probe = await (args.probeServer ?? probeServerEndpoint)(targetServer);
        if (isCancelled()) return;
        if (probe.kind !== "reachable") {
          const message = args.formatServerError
            ? args.formatServerError(probe)
            : defaultServerProbeError(probe);
          set({ kind: "ended", outcome: { kind: "failed", message } });
          return;
        }
        try {
          await args.adoptServer(targetServer);
        } catch (error) {
          if (!isCancelled()) {
            set({ kind: "ended", outcome: { kind: "failed", message: messageOf(error) } });
          }
          return;
        }
        if (isCancelled()) return;
        activeClient = (
          args.createClient ?? ((baseUrl: string) => createDeviceLoginClient({ baseUrl }))
        )(targetServer);
      }

      const outcome = await runDeviceLogin({
        client: activeClient,
        code,
        deviceLabel: args.deviceLabel,
        isCancelled,
        sleep: args.sleep,
        intervalMs: args.intervalMs,
        onClaimed: (claim) => {
          if (!isCancelled()) set({ kind: "waiting", claim });
        },
        adopt: async (refreshToken) => {
          if (!isCancelled()) set({ kind: "signingIn" });
          // On success the onboarding route leaves `needsAuth` and the route
          // file redirects away from the screen.
          await args.adopt(refreshToken);
        },
      });
      if (isCancelled() || outcome.kind === "signedIn" || outcome.kind === "cancelled") return;
      set({ kind: "ended", outcome });
    })();
  };

  return {
    getPhase: () => phase,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scanned(data) {
      // The scanner reports the same code many times a second; a one-time
      // code must be claimed once.
      if (phase.kind !== "scanning") return;
      const parsed = parseDeviceLoginPayload(data);
      if (parsed) {
        start(parsed.code, parsed.server);
        return;
      }
      if (lastRejected === data) return;
      lastRejected = data;
      set({ kind: "scanning", notice: "notDeviceLoginCode" });
    },
    confirmLink() {
      if (phase.kind !== "confirmLink") return;
      start(phase.code, phase.server);
    },
    scanAgain() {
      run += 1;
      lastRejected = null;
      set({ kind: "scanning", notice: null });
    },
    dispose() {
      // Only silences the run in flight; subscriptions are the store's own
      // business (StrictMode re-runs effects after a dispose).
      run += 1;
    },
  };
}
