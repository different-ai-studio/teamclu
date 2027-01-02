import { Hono } from "hono";
import type { Config } from "./config.js";
import type { Catalog } from "./catalog.js";
import { pickRoute } from "./catalog.js";
import { TokenCache, bearer } from "./auth.js";
import { resolveActor, recordUsage, getBalance, getLowBalanceThreshold, type Sql } from "./db.js";
import {
  acceptChatCompletion, computeCredits, countImages, estimateTokens, generatedBytes,
  prepareImageUpstream, pricePerImage, prepareUpstream, readImageUsage, readUsage, teeSseUsage,
  type UpstreamUsage,
} from "./proxy.js";
import { pickImageRoute } from "./catalog.js";
import { KeyPools } from "./key-pool.js";
import { callUpstream } from "./upstream.js";
import { creditLedger, teamCreditTotals, usageReport, type UsageRange } from "./report.js";
import {
  backfillSignupGrants,
  pruneUsage,
  reconcile,
  release,
  reserve,
  settle,
  topUp,
  orgCredits,
  orgOwnsTeam,
  claimLowBalanceAlerts,
  ackLowBalanceAlerts,
  releaseLowBalanceAlerts,
  DEFAULT_LOW_BALANCE_CREDITS,
  SIGNUP_GRANT_CREDITS,
} from "./credits.js";

export type Deps = {
  cfg: Config;
  catalog: Catalog;
  sql: Sql;
  tokens: TokenCache;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Built from `catalog` + `env` when absent; tests pass one with a fake clock. */
  pools?: KeyPools;
};

const err = (code: string, message: string, status: number) =>
  ({ error: { code, message } }) as const;

/** Upper bound on one images request. The upstream's own cap is 10. */
const MAX_IMAGES = 10;

// What `ai_usage_logs.status_code` records for a chat request that did not run
// to completion. The client saw a 200 either way; these say how it really went.
// They also keep `usage_source = 'estimated'` usable as the "an upstream stopped
// reporting usage" alarm: a member pressing stop is routine, and 499 is how a
// query leaves those rows out.
const CLIENT_CLOSED_REQUEST = 499;
const UPSTREAM_CUT_SHORT = 502;

const RANGES = new Set(["day", "week", "month", "year"]);
const parseRange = (v: string | undefined): UsageRange =>
  (RANGES.has(v ?? "") ? v : "month") as UsageRange;

/**
 * Output ceiling to size a hold with when the request names none. Takes the
 * largest across the tier's routes: the hold has to cover whichever backend the
 * request actually lands on.
 */
function defaultMaxOutput(catalog: Catalog, publicId: string): number {
  const tier = catalog.public_models[publicId];
  if (!tier) return 16_000;
  const caps = tier.routes.map(
    (r) => catalog.backend_models[r.backend]?.default_max_output_tokens ?? 16_000,
  );
  return caps.length ? Math.max(...caps) : 16_000;
}

export function createApp(deps: Deps) {
  const { cfg, catalog, sql, tokens } = deps;
  const env = deps.env ?? process.env;
  const doFetch = deps.fetchImpl ?? fetch;
  const pools = deps.pools ?? new KeyPools(catalog, env);
  const app = new Hono();

  app.get("/healthz", (c) => c.json({ ok: true }));

  // ── caller identity + membership ─────────────────────────────────────────
  // The :teamId in the path is untrusted. A token proves who you are; only the
  // actors lookup proves you may spend this team's credits (design §6.2).
  const authed = async (c: any) => {
    const token = bearer(c.req.header("authorization"));
    if (!token) return { error: c.json(err("unauthorized", "bearer token required", 401), 401) };
    let sub: string;
    try {
      sub = await tokens.resolve(token);
    } catch {
      return { error: c.json(err("invalid_token", "invalid or expired access token", 401), 401) };
    }
    const teamId = c.req.param("teamId");
    if (!/^[0-9a-f-]{36}$/i.test(teamId)) {
      return { error: c.json(err("invalid_request", "teamId must be a uuid", 400), 400) };
    }
    const actor = await resolveActor(sql, teamId, sub);
    if (!actor) {
      return { error: c.json(err("not_a_team_member", "caller is not a member of this team", 403), 403) };
    }
    return { teamId, actor };
  };

  app.get("/v1/teams/:teamId/models", async (c) => {
    const a = await authed(c);
    if ("error" in a) return a.error;
    return c.json({
      object: "list",
      data: Object.entries(catalog.public_models).map(([id, m]) => ({
        id,
        name: m.name,
        description: m.description ?? null,
        // Exact, not an estimate: we set the tier price ourselves, so the
        // billing screen can convert credits to tokens without hedging (§12.3).
        pricing: {
          inputPer1mCredits: m.pricing.input_per_1m_credits,
          outputPer1mCredits: m.pricing.output_per_1m_credits,
        },
      })),
    });
  });

  app.get("/v1/teams/:teamId/credits/usage", async (c) => {
    const a = await authed(c);
    if ("error" in a) return a.error;
    const anchor = c.req.query("date") ? new Date(`${c.req.query("date")}T00:00:00+08:00`) : undefined;
    return c.json(await usageReport(sql, a.teamId, parseRange(c.req.query("range")), anchor));
  });

  app.get("/v1/teams/:teamId/credits/balance", async (c) => {
    const a = await authed(c);
    if ("error" in a) return a.error;
    const threshold = await getLowBalanceThreshold(sql, a.teamId, DEFAULT_LOW_BALANCE_CREDITS);
    const balanceCredits = await getBalance(sql, a.teamId);
    return c.json({
      teamId: a.teamId,
      balanceCredits,
      lowBalanceThresholdCredits: threshold,
      lowBalance: balanceCredits < threshold,
    });
  });

  app.post("/v1/teams/:teamId/chat/completions", async (c) => {
    const a = await authed(c);
    if ("error" in a) return a.error;
    const started = Date.now();

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(err("invalid_request", "body must be JSON", 400), 400);
    }

    const publicId = String(body.model ?? "");
    const tier = catalog.public_models[publicId];
    if (!tier) {
      // Never fall back to `default`: a client sent the wrong id and would
      // otherwise sit on the wrong tier indefinitely with no signal (§4.3.2).
      return c.json(
        err("model_not_allowed", `unknown model "${publicId}"`, 403),
        403,
      );
    }

    // Conservative hold: the tier's own price against an upper bound on the
    // request. Input is estimated from raw byte length rather than tokenised —
    // over-estimating is free (the hold is released) while under-estimating
    // lets a request through that the balance cannot cover.
    //
    // Output is estimated at the full ceiling because reasoning tokens count
    // toward completion_tokens and can consume the entire budget on their own.
    const wantsStream = body.stream === true;
    //
    // Bytes, not `.length`: that counts UTF-16 units, so a CJK character — three
    // bytes, and most of a token upstream — weighed the same as one ASCII
    // letter, and a Chinese prompt reserved about half of what it went on to
    // cost. This number is also what an interrupted request is charged for its
    // input (see `log` below), so reading low there was a discount, not just a
    // thin hold.
    const estInput = estimateTokens(Buffer.byteLength(JSON.stringify(body.messages ?? "")));
    const estOutput = Number(body.max_tokens ?? 0) || defaultMaxOutput(catalog, publicId);
    const hold = computeCredits(tier.pricing, estInput, estOutput);

    let reservationId: string | null = null;
    if (cfg.creditsEnforced) {
      const held = await reserve(sql, {
        teamId: a.teamId,
        actorId: a.actor.id,
        actorType: a.actor.actorType,
        holdCredits: hold,
      });
      if (!held.ok) {
        // Distinct codes on purpose: `insufficient_credits` stops the whole
        // team and is fixed by topping up, `quota_exceeded` stops one member
        // and is fixed by raising their limit. Collapsing them into one
        // message sends people to the wrong remedy.
        return c.json(err(held.code, held.message, 402), 402);
      }
      reservationId = held.reservationId;
    }
    const clientAskedForUsage =
      (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
    const inboundSessionId =
      c.req.header("x-opencode-session") ??
      c.req.header("x-session-id") ??
      c.req.header("x-teamclu-session-id") ??
      null;

    const up = await callUpstream({
      pools,
      failover: tier.routing === "failover",
      routeCount: tier.routing === "failover" ? tier.routes.length : 1,
      pick: (attempt) => pickRoute(catalog, publicId, attempt),
      prepare: (route, apiKey) =>
        prepareUpstream(
          catalog,
          route.provider,
          route.backendId,
          route.backend,
          body,
          apiKey,
          c.req.raw.signal,
          { teamId: a.teamId, actorId: a.actor.id, sessionId: inboundSessionId },
        ),
      fetch: doFetch,
      signal: c.req.raw.signal,
      // Held until the first usable delta. An empty 200 is a failed attempt,
      // so a failover tier can still move to its next route.
      accept: (res) => acceptChatCompletion(res, wantsStream, c.req.raw.signal),
    });
    if (!up.ok) {
      // Nothing is settled for a call that produced no tokens, but the hold has
      // to go back: charging or holding against a failed call is money the
      // customer never spent.
      await release(sql, reservationId).catch(() => {});
      return up.response;
    }
    const { res, route: picked, prepared } = up;

    // `reported` is the upstream's own count. Without one — it never sent a
    // usage frame, or the stream was cut before the frame arrived — the charge
    // is estimated: the hold's input estimate plus whatever was generated. It
    // used to be zero, which priced "hang up before the last chunk" at free.
    //
    // An estimate never charges past the hold; the upstream's count may, and
    // the ledger tolerates that overshoot by design.
    const billedCredits = (reported: UpstreamUsage | null, generated: number) => {
      const u = reported ?? {
        inputTokens: estInput,
        cachedInputTokens: 0,
        outputTokens: estimateTokens(generated),
      };
      const priced = computeCredits(tier.pricing, u.inputTokens, u.outputTokens);
      return reported ? priced : Math.min(priced, hold);
    };
    const log = async (reported: UpstreamUsage | null, generated: number, statusCode: number) => {
      const u = reported ?? {
        inputTokens: estInput,
        cachedInputTokens: 0,
        outputTokens: estimateTokens(generated),
      };
      const credits = billedCredits(reported, generated);
      const usageLogId = await recordUsage(sql, {
        teamId: a.teamId,
        actorId: a.actor.id,
        publicModelId: publicId,
        backendModelId: picked.backendId,
        providerId: picked.backend.provider,
        inputTokens: u.inputTokens,
        cachedInputTokens: u.cachedInputTokens,
        outputTokens: u.outputTokens,
        credits,
        usageSource: reported ? "upstream" : "estimated",
        statusCode,
        stream: wantsStream,
        latencyMs: Date.now() - started,
        requestId: c.req.header("x-request-id") ?? null,
      });
      if (!cfg.creditsEnforced) return;
      // No usage row means the charge cannot be attributed, so release the
      // hold rather than debit something the ledger cannot point at.
      if (usageLogId) {
        await settle(sql, {
          reservationId,
          teamId: a.teamId,
          actorId: a.actor.id,
          credits,
          usageLogId,
        }).catch((e) => console.error("[credits] settle failed", e));
      } else {
        await release(sql, reservationId).catch(() => {});
      }
    };

    const clientGone = () => c.req.raw.signal.aborted;

    if (!wantsStream || !res.body) {
      const json = await res.json().catch(() => null);
      const reported = readUsage(json);
      const generated = generatedBytes(json);
      const credits = billedCredits(reported, generated);
      void log(reported, generated, clientGone() ? CLIENT_CLOSED_REQUEST : res.status);
      c.header("x-teamclu-credits", String(credits));
      return c.json(json as any, res.status as any);
    }

    let seen: UpstreamUsage | null = null;
    const stream = teeSseUsage(res.body, {
      dropUsageOnlyFrame: prepared.injectedUsageOption && !clientAskedForUsage,
      onUsage: (u) => { seen = u; },
      // Settled from the stream's one exit, not from a flush(): a flush only
      // runs on a clean close, so a client that hung up — or an upstream that
      // reset — skipped it, and the request was neither metered nor charged.
      // The hold just expired ten minutes later.
      //
      // A client abort reaches us two ways, as a cancel on this body and as an
      // abort of the upstream fetch, in no fixed order; the second shows up as
      // `errored`, so the request's own signal is what tells it from a reset.
      onEnd: ({ outcome, generatedBytes: generated }) => {
        const statusCode =
          outcome === "complete" ? res.status
          : outcome === "cancelled" || clientGone() ? CLIENT_CLOSED_REQUEST
          : UPSTREAM_CUT_SHORT;
        void log(seen, generated, statusCode);
      },
      // Same number `log` will persist. Computed here so the daemon can read it
      // off this response; the SSE comment is ignored by the model client.
      trailer: (generated) => `: teamclu-credits ${billedCredits(seen, generated)}\n\n`,
    });
    return new Response(stream, {
      status: res.status,
      headers: {
        "Content-Type": res.headers.get("content-type") ?? "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  });


  // ── images ───────────────────────────────────────────────────────────────
  // A SEPARATE route, and not a stylistic choice: the upstream refuses an image
  // model on chat/completions ("gpt-image-2 is only supported on
  // /v1/images/generations and /v1/images/edits"), the bodies share no shape,
  // and `prepareUpstream` hardcodes the chat path.
  //
  // Everything downstream of the price is reused verbatim — `authed`, reserve /
  // settle / release, `recordUsage` — so images ride the same ledger as chat
  // rather than growing a second one.
  app.post("/v1/teams/:teamId/images/generations", async (c) => {
    const a = await authed(c);
    if ("error" in a) return a.error;
    const started = Date.now();

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(err("invalid_request", "body must be JSON", 400), 400);
    }

    const publicId = String(body.model ?? "");
    const tier = catalog.image_models[publicId];
    // Same stance as chat: never fall back to a default tier. A client on the
    // wrong id should hear about it rather than silently bill somewhere else.
    if (!tier) {
      return c.json(err("model_not_allowed", `unknown image model "${publicId}"`, 403), 403);
    }

    const size = body.size === undefined ? undefined : String(body.size);
    const quality = body.quality === undefined ? undefined : String(body.quality);
    const unit = pricePerImage(tier.pricing, size, quality);
    if (unit === null) {
      return c.json(
        err(
          "unpriced_image_variant",
          `no price for size "${size}"${quality ? ` at quality "${quality}"` : ""}`,
          400,
        ),
        400,
      );
    }

    const requested = Number(body.n ?? 1);
    const n = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, MAX_IMAGES) : 1;
    body.n = n;

    // Deterministic, unlike chat: the hold is exactly n × unit, so there is no
    // estimate to over- or under-shoot. Settlement only ever adjusts it DOWN,
    // when the upstream returns fewer images than asked for.
    let reservationId: string | null = null;
    if (cfg.creditsEnforced) {
      const held = await reserve(sql, {
        teamId: a.teamId,
        actorId: a.actor.id,
        actorType: a.actor.actorType,
        holdCredits: n * unit,
      });
      if (!held.ok) return c.json(err(held.code, held.message, 402), 402);
      reservationId = held.reservationId;
    }

    // An image has no streaming first byte to prove the upstream is alive, and
    // a hung one would otherwise hold credits until the 10-minute sweep. One
    // budget for the whole call, however many keys it goes through.
    const timeout = AbortSignal.timeout(cfg.imageTimeoutMs);
    const signal = AbortSignal.any([c.req.raw.signal, timeout]);
    const up = await callUpstream({
      pools,
      // No route failover for images: the only image backend has no stand-in.
      // Keys still rotate.
      failover: false,
      routeCount: 1,
      pick: (attempt) => pickImageRoute(catalog, publicId, attempt),
      prepare: (route, apiKey) => prepareImageUpstream(catalog, route.provider, route.backend, body, apiKey, signal),
      fetch: doFetch,
      signal,
    });
    if (!up.ok) {
      // Like chat: the caller branches on the provider's own errors (content
      // moderation especially). Nothing is charged for an image that was never
      // produced.
      await release(sql, reservationId).catch(() => {});
      const e = up.transportError;
      if (e && (e.name === "TimeoutError" || timeout.aborted)) {
        return c.json(err("upstream_error", "image generation timed out", 504), 504);
      }
      return up.response;
    }
    const { res, route: picked } = up;

    const json = await res.json().catch(() => null);
    // Bill what was DELIVERED. A partial result (moderation dropped one of n)
    // settles lower and the reservation absorbs the difference — no refund path
    // needed. Zero images with a 200 is charged as zero.
    const delivered = countImages(json);
    const credits = delivered * unit;
    const usage = readImageUsage(json);

    const usageLogId = await recordUsage(sql, {
      teamId: a.teamId,
      actorId: a.actor.id,
      publicModelId: publicId,
      backendModelId: picked.backendId,
      providerId: picked.backend.provider,
      // Recorded for margin analysis only; the bill is `credits` above.
      inputTokens: usage?.inputTokens ?? 0,
      cachedInputTokens: 0,
      outputTokens: usage?.outputTokens ?? 0,
      credits,
      usageSource: "fixed",
      imageCount: delivered,
      statusCode: res.status,
      stream: false,
      latencyMs: Date.now() - started,
      requestId: c.req.header("x-request-id") ?? null,
    });

    if (cfg.creditsEnforced) {
      if (usageLogId && credits > 0) {
        await settle(sql, {
          reservationId, teamId: a.teamId, actorId: a.actor.id, credits, usageLogId,
        }).catch((e) => console.error("[credits] image settle failed", e));
      } else {
        await release(sql, reservationId).catch(() => {});
      }
    }
    return c.json(json as any, res.status as any);
  });

  // ── internal (FC service token) ──────────────────────────────────────────
  // Entirely separate from the JWT path: no end-user token ever reaches these.
  const internal = new Hono();
  internal.use("*", async (c, next) => {
    const t = bearer(c.req.header("authorization"));
    if (!t || t !== cfg.serviceToken) {
      return c.json(err("unauthorized", "service token required", 401), 401);
    }
    await next();
  });
  // FC has no end-user JWT when it assembles workspace-config, so the tier
  // catalogue is served here too (design §6.4).
  internal.get("/models", (c) =>
    c.json({
      object: "list",
      data: Object.entries(catalog.public_models).map(([id, m]) => ({
        id,
        name: m.name,
        pricing: {
          inputPer1mCredits: m.pricing.input_per_1m_credits,
          outputPer1mCredits: m.pricing.output_per_1m_credits,
        },
      })),
    }),
  );
  // Provider keys + read-only catalog metadata + live usage watermarks
  // (key-pool.ts / usage-probe.ts). What an operator screen reads. This process
  // only — each replica keeps its own view.
  internal.get("/provider-pools", (c) =>
    c.json({ providers: pools.snapshot(), readOnlyConfig: true }),
  );

  // Put benched keys back into service now, e.g. right after funding the
  // account, instead of waiting out the backoff. `keyId` narrows it to one key.
  internal.post("/provider-pools/:providerId/reset", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { keyId?: string } | null;
    const cleared = pools.reset(c.req.param("providerId"), body?.keyId);
    if (cleared === null) {
      return c.json(err("not_found", `unknown provider "${c.req.param("providerId")}"`, 404), 404);
    }
    return c.json({ cleared });
  });

  // Balance + this month's spend for every team at once. What an operator
  // screen ranks teams by; the per-team endpoints cannot answer it without one
  // request per team.
  internal.get("/credits/teams", async (c) => {
    const limit = Number(c.req.query("limit") ?? 2000);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return c.json(err("invalid_request", "limit must be a positive integer", 400), 400);
    }
    return c.json(await teamCreditTotals(sql, { limit }));
  });

  internal.get("/teams/:teamId/credits/summary", async (c) => {
    const teamId = c.req.param("teamId");
    const threshold = await getLowBalanceThreshold(sql, teamId, DEFAULT_LOW_BALANCE_CREDITS);
    const balanceCredits = await getBalance(sql, teamId);
    return c.json({
      teamId,
      balanceCredits,
      lowBalanceThresholdCredits: threshold,
      lowBalance: balanceCredits < threshold,
    });
  });

  internal.post("/credits/low-balance-alerts/claim", async (c) => {
    const limit = Number(c.req.query("limit") ?? 50);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json(err("invalid_request", "limit must be an integer from 1 to 200", 400), 400);
    }
    return c.json({ items: await claimLowBalanceAlerts(sql, limit) });
  });

  internal.post("/credits/low-balance-alerts/ack", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { teamIds?: unknown } | null;
    const teamIds = Array.isArray(body?.teamIds)
      ? body.teamIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return c.json({ acked: await ackLowBalanceAlerts(sql, teamIds) });
  });

  internal.post("/credits/low-balance-alerts/release", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { teamIds?: unknown } | null;
    const teamIds = Array.isArray(body?.teamIds)
      ? body.teamIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    return c.json({ released: await releaseLowBalanceAlerts(sql, teamIds) });
  });

  // Adding credits. FC calls this for manual top-ups today and for payment
  // webhooks later; the gateway stays the ledger's only writer either way.
  const applyTopUp = async (c: any, teamId: string) => {
    const body = (await c.req.json().catch(() => null)) as {
      amountCredits?: number;
      kind?: string;
      idempotencyKey?: string;
      note?: string;
    } | null;
    const amount = Number(body?.amountCredits);
    if (!Number.isSafeInteger(amount) || amount === 0) {
      return c.json(err("invalid_request", "amountCredits must be a non-zero integer", 400), 400);
    }
    // Required, not optional: without it a retried delivery credits twice, and
    // a payment provider retrying is normal rather than exceptional.
    if (!body?.idempotencyKey) {
      return c.json(err("invalid_request", "idempotencyKey is required", 400), 400);
    }
    const kind = (body?.kind ?? "top_up") as "top_up" | "grant" | "adjustment" | "refund";
    if (!["top_up", "grant", "adjustment", "refund"].includes(kind)) {
      return c.json(err("invalid_request", `unknown kind "${kind}"`, 400), 400);
    }
    // The SIGN belongs to the kind, and this endpoint used to demand a positive
    // amount for every one of them — which made §4.9.5 unreachable: the design
    // says a refund is a negative ledger row and a balance may legally go
    // below zero (which is why the table carries no non-negative CHECK), but
    // the only writer refused to write one. A real refund webhook 400'd here,
    // threw in FC, and had Stripe retrying for three days.
    //
    // Checked per kind rather than dropped entirely: a POSITIVE refund, or a
    // negative top_up, is a bug in the caller, and money paths should not
    // quietly accept a sign they cannot mean.
    if ((kind === "top_up" || kind === "grant") && amount < 0) {
      return c.json(err("invalid_request", `${kind} must be positive`, 400), 400);
    }
    if (kind === "refund" && amount > 0) {
      return c.json(err("invalid_request", "refund must be negative", 400), 400);
    }
    const result = await topUp(sql, {
      teamId,
      amountCredits: amount,
      kind,
      idempotencyKey: body.idempotencyKey,
      note: body.note ?? null,
    });
    // 200 either way: a duplicate delivery is a success from the caller's side,
    // and `applied` says which happened.
    return c.json({ teamId, ...result });
  };
  internal.post("/teams/:teamId/credits/top-up", (c) => applyTopUp(c, c.req.param("teamId")));

  // The gate on turning enforcement on (§4.8.1). Idempotent, so it can be run
  // ahead of time, re-run after new teams appear, and re-run if it half-fails.
  internal.post("/credits/backfill", async (c) => {
    const amount = Number(c.req.query("amountCredits") ?? SIGNUP_GRANT_CREDITS);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return c.json(err("invalid_request", "amountCredits must be a positive integer", 400), 400);
    }
    return c.json(await backfillSignupGrants(sql, amount));
  });

  internal.get("/teams/:teamId/credits/usage", async (c) => {
    const anchor = c.req.query("date") ? new Date(`${c.req.query("date")}T00:00:00+08:00`) : undefined;
    return c.json(await usageReport(sql, c.req.param("teamId"), parseRange(c.req.query("range")), anchor));
  });

  // Top-up history. FC has already checked that the caller owns the team —
  // the internal surface is not where membership is decided.
  internal.get("/teams/:teamId/credits/ledger", async (c) =>
    c.json({ items: await creditLedger(sql, c.req.param("teamId"), Number(c.req.query("limit") ?? 50)) }),
  );

  internal.get("/teams/:teamId/quotas", async (c) => {
    const rows = await sql<any[]>`
      select actor_id, limit_credits::text as limit_credits
        from amux.member_credit_quota where team_id = ${c.req.param("teamId")}::uuid`;
    const [settings] = await sql<any[]>`
      select period, default_limit_credits::text as default_limit_credits, low_balance_credits::text as low_balance_credits
        from amux.team_credit_settings where team_id = ${c.req.param("teamId")}::uuid`;
    return c.json({
      period: settings?.period ?? "month",
      defaultLimitCredits: settings?.default_limit_credits === undefined || settings?.default_limit_credits === null
        ? null : Number(settings.default_limit_credits),
      lowBalanceCredits: settings?.low_balance_credits === undefined || settings?.low_balance_credits === null
        ? null : Number(settings.low_balance_credits),
      members: rows.map((r) => ({
        actorId: r.actor_id,
        limitCredits: r.limit_credits === null ? null : Number(r.limit_credits),
      })),
    });
  });

  internal.put("/teams/:teamId/quotas", async (c) => {
    const teamId = c.req.param("teamId");
    const body = (await c.req.json().catch(() => null)) as {
      period?: string;
      defaultLimitCredits?: number | null;
      lowBalanceCredits?: number | null;
      members?: Array<{ actorId: string; limitCredits: number | null }>;
    } | null;
    if (body?.period && body.period !== "week" && body.period !== "month") {
      return c.json(err("invalid_request", 'period must be "week" or "month"', 400), 400);
    }
    await sql.begin(async (tx) => {
      if (body?.period || body?.defaultLimitCredits !== undefined || body?.lowBalanceCredits !== undefined) {
        await tx`
          insert into amux.team_credit_settings
            (team_id, period, default_limit_credits, low_balance_credits)
          values (${teamId}::uuid, ${body?.period ?? "month"},
                  ${body?.defaultLimitCredits ?? null}, ${body?.lowBalanceCredits ?? null})
          on conflict (team_id) do update set
            period = coalesce(${body?.period ?? null}, amux.team_credit_settings.period),
            default_limit_credits = ${body?.defaultLimitCredits ?? null},
            low_balance_credits = ${body?.lowBalanceCredits ?? null},
            updated_at = now()`;
      }
      for (const m of body?.members ?? []) {
        await tx`
          insert into amux.member_credit_quota (team_id, actor_id, limit_credits)
          values (${teamId}::uuid, ${m.actorId}::uuid, ${m.limitCredits})
          on conflict (team_id, actor_id) do update
            set limit_credits = ${m.limitCredits}, updated_at = now()`;
      }
    });
    return c.json({ ok: true });
  });

  // On-demand audit; also runs on a timer (see server.ts).
  internal.get("/credits/reconcile", async (c) => {
    const findings = await reconcile(sql);
    return c.json({ ok: findings.length === 0, findings });
  });

  internal.post("/usage/prune", async (c) => {
    const months = Number(c.req.query("months") ?? 13);
    if (!Number.isSafeInteger(months) || months < 1) {
      return c.json(err("invalid_request", "months must be a positive integer", 400), 400);
    }
    return c.json({ deleted: await pruneUsage(sql, months) });
  });
  // ── platform (internal platform token) ───────────────────────────────────
  // A separate credential from the FC service token so it can be rotated or
  // revoked on its own, and so holding it reaches only these org-level credit
  // routes, never /internal. Unset = the surface is off (401 for everyone).
  const UUID = /^[0-9a-f-]{36}$/i;
  const platform = new Hono();
  platform.use("*", async (c, next) => {
    const t = bearer(c.req.header("authorization"));
    if (!cfg.platformToken || !t || t !== cfg.platformToken) {
      return c.json(err("unauthorized", "platform token required", 401), 401);
    }
    await next();
  });
  // The platform addresses customers by org, but credits are ledgered
  // per team, so a read sums an org's teams and a write must name the team.
  // Naming it (rather than defaulting to the oldest) keeps money from landing
  // on a team the caller did not mean when an org has several.
  platform.get("/orgs/:orgId/credits/summary", async (c) => {
    const orgId = c.req.param("orgId");
    if (!UUID.test(orgId)) return c.json(err("invalid_request", "orgId must be a uuid", 400), 400);
    const r = await orgCredits(sql, orgId);
    if (r.teams.length === 0) return c.json(err("not_found", "org has no teams", 404), 404);
    return c.json(r);
  });
  // Body is the team top-up body plus a required `teamId` belonging to the org.
  platform.post("/orgs/:orgId/credits/top-up", async (c) => {
    const orgId = c.req.param("orgId");
    if (!UUID.test(orgId)) return c.json(err("invalid_request", "orgId must be a uuid", 400), 400);
    const raw = (await c.req.raw.clone().json().catch(() => null)) as { teamId?: string } | null;
    const teamId = raw?.teamId;
    if (!teamId || !UUID.test(teamId)) {
      return c.json(err("invalid_request", "teamId (uuid) is required", 400), 400);
    }
    if (!(await orgOwnsTeam(sql, orgId, teamId))) {
      return c.json(err("not_found", "team does not belong to this org", 404), 404);
    }
    return applyTopUp(c, teamId);
  });

  app.route("/internal", internal);
  app.route("/platform", platform);

  return app;
}
