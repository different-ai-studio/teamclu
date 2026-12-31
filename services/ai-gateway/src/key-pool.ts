import { createHash } from "node:crypto";
import {
  DEFAULT_OPENCODE_GO_USAGE_URL,
  DEFAULT_USAGE_PROBE_INTERVAL_SECONDS,
  DEFAULT_USAGE_PROBE_SOFT_LIMIT_PERCENT,
  parseApiKeys,
  type Catalog,
  type Provider,
  type UsageMode,
  type UsageProbeKind,
} from "./catalog.js";

/**
 * Several accounts with one provider, and which of them can take a request
 * right now.
 *
 * A provider's `api_key_env` may list several keys (`parseApiKeys`). When one
 * of them is out of money, throttled or rejected, the request moves on to the
 * next key of the SAME provider — same model, same behaviour, so the caller
 * cannot tell — and the failing key sits out a cooldown so the requests after
 * it do not pay for the same failure again. Only when no key of a route can
 * serve does a `failover` tier move on to its next route (upstream.ts).
 *
 * State is in process memory. Several replicas each learn about a failing key
 * on their own, which costs one rejected call per replica — and a rejection for
 * quota or balance is fast and consumes no tokens. Not worth a shared store.
 */

export type FailureClass =
  /** Out of balance or quota. Does not clear on its own within a request. */
  | "exhausted"
  /** Throttled. Usually clears within seconds. */
  | "rate_limited"
  /** Key rejected: wrong, revoked, or the account was closed. */
  | "invalid";

export type KeyFailure = {
  class: FailureClass;
  /**
   * `key`: the whole account is out (a 402 balance, a 401). `model`: only this
   * model on it — providers meter rate limits and subscription quotas per
   * model, so one model at its limit says nothing about the others.
   */
  scope: "key" | "model";
  /** What the upstream suggested via Retry-After, if anything. */
  hintMs?: number;
};

/** Whose problem an upstream error response is. */
export type Verdict =
  /** This account's. Another key can serve. */
  | { kind: "key"; failure: KeyFailure }
  /**
   * This provider/model's. Another key will not help; a failover tier should
   * try its next route (5xx, unreachable host, content moderation).
   * `moderated` marks the provider's content filter, so the final answer can
   * say so in a shape clients recognise (`upstream_content_blocked`).
   */
  | { kind: "route"; moderated?: true }
  /** The request's. Nothing we switch to will accept it; pass it through. */
  | { kind: "caller" };

/**
 * Words that make a 429 a quota or balance problem rather than a throttle.
 * Measured and documented shapes it has to catch: OpenAI `insufficient_quota`,
 * `credit_balance_exhausted`, `*_spend_limit_exceeded`,
 * `organization_usage_limit_exceeded`; Codex `usage_limit_reached`; OpenCode
 * `GoUsageLimitError` / "weekly usage limit reached"; Moonshot
 * `exceeded_current_quota_error`. OpenAI's plain throttle ("Rate limit reached
 * for requests") must NOT match, which is why "limit reached" alone is not here.
 */
const QUOTA_TEXT = /quota|usage.?limit|balance|billing|credit|spend|insufficient/i;

/**
 * Output / response content moderation. Domestic providers (DeepSeek,
 * DashScope and their relays) often answer 400 with one of these strings when
 * the *completion* is blocked — not because the request was malformed. Another
 * vendor's filter may accept the same prompt, so a failover tier should move
 * on. Plain 400s ("missing field", bad JSON) must stay `caller`.
 *
 * Shapes observed or documented: "Output data may contain inappropriate
 * content.", OpenAI `content_filter` / `content_filter_error`, DashScope-style
 * `data_inspection_failed`, generic "sensitive content" refusals.
 *
 * Matched against the whole error body. A provider that echoes the caller's
 * input in a plain 400 could trip it when that input happens to contain one of
 * these phrases; the cost is one extra backstop call that fails the same way.
 *
 * Only pre-commit refusals are covered. A filter that fires after a 200 has
 * started streaming (OpenAI `finish_reason: "content_filter"`) is already the
 * caller's response.
 *
 * Clients recognise the same markers (`packages/app/src/lib/agent/
 * content-moderation.ts`, `apps/daemon/src/runtime/content_moderation.rs`);
 * keep the three in step.
 */
const MODERATION_TEXT =
  /inappropriate\s+content|content[_\s-]?filter|data[_\s-]?inspection|sensitive\s+content|moderation[_\s-]?(?:blocked|rejected|failed)/i;

/** A 400/403 whose body is a provider content-moderation refusal. */
export function isModerationBlock(status: number, text: string): boolean {
  return (status === 400 || status === 403) && MODERATION_TEXT.test(text);
}

/** A Retry-After this long is not a throttle, whatever the body says. */
const LONG_RETRY_MS = 5 * 60_000;

const ENTITLEMENT_TEXT = /\bEntitlementError\b|subscription\s+required/i;
const UPSTREAM_SESSION_HEADER_TEXT = /\bMissingSessionID\b|missing\s+x-opencode-session/i;

export function classifyUpstream(status: number, headers: Headers, text: string): Verdict {
  if (status >= 500) return { kind: "route" };
  const hintMs = retryAfterMs(headers.get("retry-after"));
  if (status === 401) return { kind: "key", failure: { class: "invalid", scope: "key" } };
  // DeepSeek's "Insufficient Balance". The account, not the model, is empty.
  if (status === 402) return { kind: "key", failure: { class: "exhausted", scope: "key", hintMs } };
  // OpenCode Go returns 403 EntitlementError when a key has no active Go
  // subscription; bench the key so another key or failover backstop can serve.
  if (status === 403 && ENTITLEMENT_TEXT.test(text)) {
    return { kind: "key", failure: { class: "exhausted", scope: "key", hintMs } };
  }
  if (status === 429) {
    const exhausted = QUOTA_TEXT.test(text) || (hintMs !== undefined && hintMs >= LONG_RETRY_MS);
    return {
      kind: "key",
      failure: { class: exhausted ? "exhausted" : "rate_limited", scope: "model", hintMs },
    };
  }
  // OpenCode Go requires x-opencode-session; if a route ever rejects a request
  // for missing provider-specific session metadata, fail over rather than
  // surfacing a 400 to every user.
  if (status === 400 && UPSTREAM_SESSION_HEADER_TEXT.test(text)) {
    return { kind: "route" };
  }
  // Content moderation on 400/403 is the provider's filter, not a bad request.
  // Region blocks and permission denials without these words stay with the caller.
  if (isModerationBlock(status, text)) return { kind: "route", moderated: true };
  return { kind: "caller" };
}

/** Retry-After in ms: delta-seconds or an HTTP date. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const MIN_COOLDOWN_MS = 1_000;
const THROTTLE_DEFAULT_MS = 10_000;
const THROTTLE_MAX_MS = 60_000;
const EXHAUSTED_FIRST_MS = 60_000;
const EXHAUSTED_MAX_MS = 30 * 60_000;

/**
 * How long a key sits out, given this is failure number `strikes` of the same
 * class in a row.
 *
 * Exhausted and rejected keys back off 1, 2, 4 … minutes up to 30, and a
 * Retry-After only ever SHORTENS that. Honouring a long one is the trap: when
 * OpenCode's Go endpoint had an outage it answered every account with 429 and
 * a Retry-After of 10+ hours (opencode issue #47613), which would have benched
 * the whole pool long after the service came back. Probing a key that really
 * is empty costs one fast rejected call per window; that is the cheaper error.
 *
 * Throttles use the hint as given, bounded to a minute.
 */
export function cooldownMs(failure: KeyFailure, strikes: number): number {
  if (failure.class === "rate_limited") {
    return clamp(failure.hintMs ?? THROTTLE_DEFAULT_MS, MIN_COOLDOWN_MS, THROTTLE_MAX_MS);
  }
  const backoff = Math.min(EXHAUSTED_FIRST_MS * 2 ** Math.min(strikes - 1, 10), EXHAUSTED_MAX_MS);
  return Math.max(MIN_COOLDOWN_MS, Math.min(backoff, failure.hintMs ?? Infinity));
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export type PooledKey = {
  providerId: string;
  /** sha256 prefix: stable when keys are reordered, and says nothing about the key. */
  id: string;
  /** The last four characters, which is how provider consoles list keys. */
  hint: string;
  /** Priority: lower is tried first. */
  position: number;
  secret: string;
};

type Cooldown = {
  class: FailureClass;
  until: number;
  strikes: number;
  status: number;
  error: string;
  at: number;
  probe?: boolean;
};

type Stats = { ok: number; failed: number; lastUsedAt: number | null };

export type UsageWindowSnapshot = {
  status: string;
  percent: number;
  resetsAt: string | null;
};

export type KeyUsageSnapshot = {
  rolling?: UsageWindowSnapshot;
  weekly?: UsageWindowSnapshot;
  monthly?: UsageWindowSnapshot;
  maxPercent: number;
  exhaustedResetsAt: string | null;
  checkedAt: string;
  error: string | null;
};

export type ProviderTierRouteRef = {
  tierId: string;
  tierName: string;
  kind: "chat" | "image";
  routing: "priority" | "weighted" | "failover";
  position: number;
  weight?: number;
};

export type ProviderBackendSummary = {
  backendId: string;
  upstreamModel: string;
  routes: ProviderTierRouteRef[];
};

export type ProviderUsageProbeSummary = {
  kind: UsageProbeKind;
  url: string;
  intervalSeconds: number;
  softLimitPercent: number;
};

const WHOLE_KEY = "*";
const MAX_PROBE_COOLDOWN_MS = 31 * 24 * 60 * 60 * 1000;

export class KeyPools {
  private readonly keys = new Map<string, PooledKey[]>();
  private readonly providers = new Map<string, Provider>();
  private readonly providerBackends = new Map<string, ProviderBackendSummary[]>();
  /** `provider \0 keyId \0 model-or-*` → the cooldown on that slot. */
  private readonly cooldowns = new Map<string, Cooldown>();
  private readonly stats = new Map<string, Stats>();
  /** `provider \0 keyId` → latest background usage probe snapshot. */
  private readonly usages = new Map<string, KeyUsageSnapshot>();

  constructor(catalog: Catalog, env: NodeJS.ProcessEnv, private readonly now: () => number = Date.now) {
    const routesByBackend = new Map<string, ProviderTierRouteRef[]>();
    const addTierRoutes = (
      kind: "chat" | "image",
      models: Record<string, { name: string; routing: "priority" | "weighted" | "failover"; routes: { backend: string; weight?: number }[] }>,
    ) => {
      for (const [tierId, tier] of Object.entries(models)) {
        tier.routes.forEach((r, position) => {
          const list = routesByBackend.get(r.backend) ?? [];
          list.push({
            tierId,
            tierName: tier.name,
            kind,
            routing: tier.routing,
            position,
            ...(r.weight !== undefined ? { weight: r.weight } : {}),
          });
          routesByBackend.set(r.backend, list);
        });
      }
    };
    addTierRoutes("chat", catalog.public_models);
    addTierRoutes("image", catalog.image_models ?? {});

    for (const [backendId, backend] of Object.entries(catalog.backend_models)) {
      const list = this.providerBackends.get(backend.provider) ?? [];
      list.push({
        backendId,
        upstreamModel: backend.upstream_model,
        routes: routesByBackend.get(backendId) ?? [],
      });
      this.providerBackends.set(backend.provider, list);
    }

    for (const [providerId, p] of Object.entries(catalog.providers)) {
      this.providers.set(providerId, p);
      this.keys.set(
        providerId,
        parseApiKeys(env[p.api_key_env]).map((secret, position) => ({
          providerId,
          id: createHash("sha256").update(secret).digest("hex").slice(0, 8),
          hint: `…${secret.slice(-4)}`,
          position,
          secret,
        })),
      );
    }
  }

  keysForProvider(providerId: string): PooledKey[] {
    return this.keys.get(providerId) ?? [];
  }

  getUsage(providerId: string, keyId: string): KeyUsageSnapshot | null {
    return this.usages.get(`${providerId}\0${keyId}`) ?? null;
  }

  /**
   * Record the latest background quota probe for one key.
   *
   * - Preserves last-known window readings when a transient probe error occurs
   *   so operators still see the watermark alongside the probe error.
   * - When any window reaches 100% or reports a non-ok status, benches the key
   *   until `exhaustedResetsAt` so requests skip straight to a cooler key.
   * - When a subsequent probe shows the quota has reset (< 100% and ok), clears
   *   any probe-originated cooldown immediately.
   */
  updateUsage(providerId: string, keyId: string, next: KeyUsageSnapshot): void {
    const mapKey = `${providerId}\0${keyId}`;
    const prev = this.usages.get(mapKey);
    const merged: KeyUsageSnapshot =
      next.error && prev
        ? {
            ...prev,
            checkedAt: next.checkedAt,
            error: next.error,
          }
        : next;
    this.usages.set(mapKey, merged);

    if (next.error) return;

    const windows = [next.rolling, next.weekly, next.monthly].filter(
      (w): w is UsageWindowSnapshot => Boolean(w),
    );
    const exhaustedWindows = windows.filter(
      (w) => w.percent >= 100 || (w.status !== "ok" && w.status !== "active"),
    );

    const slot = `${providerId}\0${keyId}\0${WHOLE_KEY}`;
    const now = this.now();
    if (exhaustedWindows.length > 0) {
      const parsedReset = next.exhaustedResetsAt ? Date.parse(next.exhaustedResetsAt) : NaN;
      const until =
        Number.isFinite(parsedReset) && parsedReset > now
          ? Math.min(parsedReset, now + MAX_PROBE_COOLDOWN_MS)
          : now + EXHAUSTED_FIRST_MS;
      const existing = this.cooldowns.get(slot);
      this.cooldowns.set(slot, {
        class: "exhausted",
        until,
        strikes: existing?.probe ? existing.strikes : (existing?.strikes ?? 0) + 1,
        status: 429,
        error: `usage probe: quota reached (${next.maxPercent}%)`,
        at: now,
        probe: true,
      });
    } else {
      const existing = this.cooldowns.get(slot);
      if (existing?.probe) {
        this.cooldowns.delete(slot);
      }
    }
  }

  /**
   * Keys to try for this model, in the order to try them.
   *
   * Without `usage_probe`, healthy keys follow priority order to keep prompt
   * caches warm on one account. When `usage_probe` is configured and live
   * watermarks are present, cooler keys (< soft_limit_percent) are tried first
   * in ascending watermark order (tie-breaking by priority), followed by
   * draining keys (>= soft_limit_percent).
   */
  candidates(providerId: string, model: string): PooledKey[] {
    const now = this.now();
    const healthy: PooledKey[] = [];
    const throttled: { key: PooledKey; until: number }[] = [];
    for (const key of this.keys.get(providerId) ?? []) {
      const active = this.active(key, model, now);
      if (!active.length) healthy.push(key);
      else if (active.every((c) => c.class === "rate_limited")) {
        throttled.push({ key, until: Math.max(...active.map((c) => c.until)) });
      }
    }
    if (healthy.length) {
      const probe = this.providers.get(providerId)?.usage_probe;
      if (probe && healthy.length > 1) {
        const softLimit = probe.soft_limit_percent ?? DEFAULT_USAGE_PROBE_SOFT_LIMIT_PERCENT;
        const hasSnapshot = healthy.some((k) => {
          const u = this.usages.get(`${providerId}\0${k.id}`);
          return Boolean(u && !u.error);
        });
        if (hasSnapshot) {
          const watermarkOf = (k: PooledKey) => {
            const u = this.usages.get(`${providerId}\0${k.id}`);
            return u && !u.error ? u.maxPercent : 0;
          };
          const cool = healthy
            .filter((k) => watermarkOf(k) < softLimit)
            .sort((a, b) => watermarkOf(a) - watermarkOf(b) || a.position - b.position);
          const draining = healthy
            .filter((k) => watermarkOf(k) >= softLimit)
            .sort((a, b) => watermarkOf(a) - watermarkOf(b) || a.position - b.position);
          return [...cool, ...draining];
        }
      }
      return healthy;
    }
    // Nothing healthy. A throttled key is still worth trying — the alternative
    // is refusing outright, and with a pool of one that would turn a single
    // 429 into a blackout of the whole tier. An exhausted or rejected key is
    // not: it would only fail again.
    return throttled.sort((a, b) => a.until - b.until).map((t) => t.key);
  }

  /**
   * Why a provider cannot serve this model: when the soonest key comes back,
   * and whether every configured key is out because it was REJECTED (used to
   * pick the operator-facing 503 message when no fallback route can serve).
   */
  unavailability(providerId: string, model: string): { retryAfterMs: number; onlyInvalid: boolean } {
    const now = this.now();
    const providerKeys = this.keys.get(providerId) ?? [];
    if (!providerKeys.length) return { retryAfterMs: 0, onlyInvalid: false };
    let soonest = Infinity;
    let onlyInvalid = true;
    for (const key of providerKeys) {
      const active = this.active(key, model, now);
      if (!active.length || active.some((c) => c.class !== "invalid")) onlyInvalid = false;
      if (active.length) soonest = Math.min(soonest, Math.max(...active.map((c) => c.until)));
    }
    return { retryAfterMs: Number.isFinite(soonest) ? soonest - now : 0, onlyInvalid };
  }

  succeeded(key: PooledKey, model: string): void {
    // Proof the account works: clears a whole-key cooldown, and this model's.
    // Another model's quota cooldown stands — it is metered separately.
    this.cooldowns.delete(this.slot(key, WHOLE_KEY));
    this.cooldowns.delete(this.slot(key, model));
    this.bump(key, "ok");
  }

  failed(key: PooledKey, model: string, failure: KeyFailure, detail: { status: number; error: string }): Cooldown {
    const slot = this.slot(key, failure.scope === "key" ? WHOLE_KEY : model);
    const prev = this.cooldowns.get(slot);
    const strikes = prev?.class === failure.class ? prev.strikes + 1 : 1;
    const now = this.now();
    const cooldown: Cooldown = {
      class: failure.class,
      until: now + cooldownMs(failure, strikes),
      strikes,
      status: detail.status,
      error: detail.error.slice(0, 300),
      at: now,
    };
    this.cooldowns.set(slot, cooldown);
    this.bump(key, "failed");
    return cooldown;
  }

  /**
   * Put keys back into service now — after topping an account up, rather than
   * waiting out its backoff. `null` for a provider the catalog does not have.
   */
  reset(providerId: string, keyId?: string): number | null {
    if (!this.keys.has(providerId)) return null;
    const prefix = keyId ? `${providerId}\0${keyId}\0` : `${providerId}\0`;
    let cleared = 0;
    for (const slot of [...this.cooldowns.keys()]) {
      if (slot.startsWith(prefix)) {
        this.cooldowns.delete(slot);
        cleared++;
      }
    }
    return cleared;
  }

  /** Everything an operator needs to see, and never a secret. */
  snapshot() {
    const now = this.now();
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return [...this.keys].map(([providerId, keys]) => {
      const provider = this.providers.get(providerId);
      const probe = provider?.usage_probe;
      const softLimit = probe?.soft_limit_percent ?? DEFAULT_USAGE_PROBE_SOFT_LIMIT_PERCENT;
      const usageProbe: ProviderUsageProbeSummary | null = probe
        ? {
            kind: probe.kind,
            url: probe.url ?? DEFAULT_OPENCODE_GO_USAGE_URL,
            intervalSeconds: probe.interval_seconds ?? DEFAULT_USAGE_PROBE_INTERVAL_SECONDS,
            softLimitPercent: softLimit,
          }
        : null;
      return {
        providerId,
        apiBase: provider?.api_base ?? "",
        apiKeyEnv: provider?.api_key_env ?? "",
        usageMode: (provider?.usage_mode ?? "always") as UsageMode,
        usageProbe,
        backends: this.providerBackends.get(providerId) ?? [],
        keys: keys.map((key) => {
          const prefix = `${providerId}\0${key.id}\0`;
          const s = this.stats.get(prefix) ?? { ok: 0, failed: 0, lastUsedAt: null };
          const usage = this.usages.get(`${providerId}\0${key.id}`) ?? null;
          const cooldownList = [...this.cooldowns]
            .filter(([slot]) => slot.startsWith(prefix))
            .map(([slot, c]) => {
              const model = slot.slice(prefix.length);
              return {
                model: model === WHOLE_KEY ? null : model,
                class: c.class,
                // An expired cooldown is kept for its strike count: the key is
                // back in rotation, on probation until it serves.
                active: c.until > now,
                until: iso(c.until),
                strikes: c.strikes,
                status: c.status,
                error: c.error,
                at: iso(c.at),
              };
            });
          const hasActiveCooldown = cooldownList.some((c) => c.active);
          const draining = Boolean(
            probe && !hasActiveCooldown && usage && !usage.error && usage.maxPercent >= softLimit,
          );
          return {
            id: key.id,
            hint: key.hint,
            position: key.position,
            ok: s.ok,
            failed: s.failed,
            lastUsedAt: iso(s.lastUsedAt),
            draining,
            usage,
            cooldowns: cooldownList,
          };
        }),
      };
    });
  }

  private active(key: PooledKey, model: string, now: number): Cooldown[] {
    return [this.cooldowns.get(this.slot(key, WHOLE_KEY)), this.cooldowns.get(this.slot(key, model))]
      .filter((c): c is Cooldown => !!c && c.until > now);
  }

  private slot(key: PooledKey, model: string): string {
    return `${key.providerId}\0${key.id}\0${model}`;
  }

  private bump(key: PooledKey, outcome: "ok" | "failed"): void {
    const k = `${key.providerId}\0${key.id}\0`;
    const s = this.stats.get(k) ?? { ok: 0, failed: 0, lastUsedAt: null };
    s[outcome]++;
    s.lastUsedAt = this.now();
    this.stats.set(k, s);
  }
}
