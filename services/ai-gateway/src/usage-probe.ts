import {
  DEFAULT_OPENCODE_GO_USAGE_URL,
  DEFAULT_USAGE_PROBE_INTERVAL_SECONDS,
  type Catalog,
} from "./catalog.js";
import type { KeyPools, KeyUsageSnapshot, UsageWindowSnapshot } from "./key-pool.js";

const PROBE_TIMEOUT_MS = 8_000;

function parseWindow(raw: unknown): UsageWindowSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const percent = Number(r.percent);
  if (!Number.isFinite(percent)) return undefined;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const status = typeof r.status === "string" && r.status.trim() ? r.status.trim() : "ok";
  const resetsAt = typeof r.resetsAt === "string" && r.resetsAt.trim() ? r.resetsAt.trim() : null;
  return { status, percent: clamped, resetsAt };
}

/**
 * Parse the live OpenCode Go `/usage` payload:
 * ```json
 * {
 *   "usage": {
 *     "rolling": { "status": "ok", "percent": 0,  "resetsAt": "..." },
 *     "weekly":  { "status": "ok", "percent": 47, "resetsAt": "..." },
 *     "monthly": { "status": "ok", "percent": 75, "resetsAt": "..." }
 *   }
 * }
 * ```
 */
export function parseOpenCodeGoUsageResponse(body: unknown, checkedAtIso: string): KeyUsageSnapshot {
  const root =
    body && typeof body === "object" && !Array.isArray(body)
      ? ((body as Record<string, unknown>).usage as Record<string, unknown> | undefined)
      : undefined;

  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return {
      maxPercent: 0,
      exhaustedResetsAt: null,
      checkedAt: checkedAtIso,
      error: "unexpected usage payload shape",
    };
  }

  const rolling = parseWindow(root.rolling);
  const weekly = parseWindow(root.weekly);
  const monthly = parseWindow(root.monthly);
  const windows = [rolling, weekly, monthly].filter((w): w is UsageWindowSnapshot => Boolean(w));

  if (windows.length === 0) {
    return {
      maxPercent: 0,
      exhaustedResetsAt: null,
      checkedAt: checkedAtIso,
      error: "usage payload contained no windows",
    };
  }

  const maxPercent = Math.max(...windows.map((w) => w.percent));
  const exhaustedResets = windows
    .filter((w) => (w.percent >= 100 || (w.status !== "ok" && w.status !== "active")) && w.resetsAt)
    .map((w) => ({ iso: w.resetsAt!, ms: Date.parse(w.resetsAt!) }))
    .filter((r) => Number.isFinite(r.ms))
    .sort((a, b) => a.ms - b.ms);

  return {
    ...(rolling ? { rolling } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    maxPercent,
    exhaustedResetsAt: exhaustedResets[0]?.iso ?? null,
    checkedAt: checkedAtIso,
    error: null,
  };
}

export async function probeOpenCodeGoUsage(
  apiKey: string,
  opts: {
    url?: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
  } = {},
): Promise<KeyUsageSnapshot> {
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  const url = opts.url ?? DEFAULT_OPENCODE_GO_USAGE_URL;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await doFetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        maxPercent: 0,
        exhaustedResetsAt: null,
        checkedAt,
        error: `HTTP ${res.status}`,
      };
    }
    const json = (await res.json()) as unknown;
    return parseOpenCodeGoUsageResponse(json, checkedAt);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      maxPercent: 0,
      exhaustedResetsAt: null,
      checkedAt,
      error: msg.slice(0, 160),
    };
  } finally {
    clearTimeout(timer);
  }
}

export type UsageProbeHandle = {
  pollOnce: () => Promise<void>;
  stop: () => void;
};

/**
 * Start background usage probes for every provider that declares `usage_probe`
 * in `catalog.yaml`. Never blocks inference requests; probe failures stay
 * non-fatal and fall back to passive error classification in `key-pool.ts`.
 */
export function startUsageProbes(
  catalog: Catalog,
  pools: KeyPools,
  opts: { fetchImpl?: typeof fetch; now?: () => number; immediate?: boolean } = {},
): UsageProbeHandle {
  const timers: ReturnType<typeof setInterval>[] = [];
  const probedProviders = Object.entries(catalog.providers).filter(([, p]) => Boolean(p.usage_probe));

  const pollProvider = async (providerId: string) => {
    const provider = catalog.providers[providerId];
    const probe = provider?.usage_probe;
    if (!probe || probe.kind !== "opencode_go") return;
    const keys = pools.keysForProvider(providerId);
    await Promise.all(
      keys.map(async (key) => {
        const snap = await probeOpenCodeGoUsage(key.secret, {
          url: probe.url ?? DEFAULT_OPENCODE_GO_USAGE_URL,
          fetchImpl: opts.fetchImpl,
          now: opts.now,
        });
        pools.updateUsage(providerId, key.id, snap);
      }),
    );
  };

  const pollOnce = async () => {
    await Promise.all(probedProviders.map(([id]) => pollProvider(id)));
  };

  for (const [providerId, provider] of probedProviders) {
    const intervalMs =
      (provider.usage_probe?.interval_seconds ?? DEFAULT_USAGE_PROBE_INTERVAL_SECONDS) * 1000;
    const timer = setInterval(() => {
      void pollProvider(providerId).catch((e) => {
        console.warn(`[usage-probe] ${providerId} poll failed: ${(e as Error)?.message ?? e}`);
      });
    }, intervalMs);
    timer.unref?.();
    timers.push(timer);
  }

  if (probedProviders.length > 0 && opts.immediate !== false) {
    void pollOnce().catch((e) => {
      console.warn(`[usage-probe] initial poll failed: ${(e as Error)?.message ?? e}`);
    });
  }

  return {
    pollOnce,
    stop: () => {
      for (const t of timers) clearInterval(t);
      timers.length = 0;
    },
  };
}
