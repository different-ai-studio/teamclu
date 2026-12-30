import { fcRetention } from "../app-environments/fc-retention.js";
import type { AppRuntimeRepository } from "../repository-contract.js";
import { parseEnvironmentOverride } from "../app-permission.js";
import { validEnvironmentBranch } from "../app-environments/create.js";
import { isBindingRevision } from "../app-environments/access.js";
import { cleanupStagedAppArchives } from "../app-platform/deps.js";
import { validateAppCopyInput } from "../app-copy/service.js";
import { APP_FC_QUERY_KEYS } from "../provisioning/app-fc-observability.js";
import { MAX_APP_SQL_BODY_BYTES } from "../provisioning/app-data-sql-contract.js";
import { makeUndeployStore, runAppUndeployTick } from "../app-undeploy-runner.js";
import { makeAppUndeployDeps } from "../provisioning/app-undeploy-config.js";
import { ApiError, decodeBody } from "../http-utils.js";
import { parseLimit, requireString } from "../routing-utils.js";
import { runDueAppCronJobs } from "../app-cron-runner.js";
import { createServiceRoleClient } from "../supabase.js";
import { isRateLimited } from "../rate-limit.js";
import { mintAppEmbedToken } from "../apps-embed-token.js";
import type { ForgeHeartbeat } from "../app-platform/hooks.js";

/**
 * Object paths travel as base64url, the same trick the data browser plays with
 * `:rowKey` (see the note above those routes): a file path contains slashes,
 * and a slash cannot survive a single path segment. Encoding it keeps one
 * route shape for `a.txt` and for `reports/2026/q3.csv`.
 */
function decodeFilePath(raw: string): string {
  let decoded: string;
  try {
    decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    throw new ApiError(400, "validation_failed", "file path is not valid base64url");
  }
  if (!decoded) throw new ApiError(400, "validation_failed", "file path is empty");
  return decoded;
}

/**
 * Drop credentials out of a repo URL before it is stored.
 *
 * `https://x:ghp_…@github.com/owner/repo.git` is a working git address and the
 * obvious way to import a private repo, so people paste it. What they do not
 * expect is that it lands in `apps.git_remote_url` — a column `GET /v1/apps/:id`
 * hands to every member who can see the app, and which nothing ever redacts.
 * One paste turns a personal access token into team-readable data.
 *
 * The credential still reaches the clone: the desktop sends the address the
 * user typed straight to its local daemon for that one call. What stops here is
 * the copy that would outlive it.
 *
 * Scheme decides how much goes:
 * - **http(s)** — the whole userinfo. Nothing there is an address; an anonymous
 *   clone needs none of it, and every form GitHub documents (`token@`,
 *   `user:token@`) is a secret.
 * - **ssh / git** — the password half only. `git@` IS the address for those,
 *   and dropping it produces a URL that cannot connect.
 * - **scp-like `git@host:path`** — untouched, for the same reason.
 */
export function stripUrlCredentials(url: string): string {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd < 0) return url;
  const scheme = url.slice(0, schemeEnd);
  const rest = url.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd);
  const tail = authorityEnd < 0 ? "" : rest.slice(authorityEnd);
  // Last `@`, not the first: a password is supposed to percent-encode one, and
  // a lenient split on the first would cut a host off a sloppy-but-working URL.
  const at = authority.lastIndexOf("@");
  if (at < 0) return url;
  const userinfo = authority.slice(0, at);
  const host = authority.slice(at + 1);
  const lower = scheme.toLowerCase();
  const keep = lower === "ssh" || lower === "git" ? userinfo.split(":")[0] : "";
  return `${scheme}://${keep ? `${keep}@` : ""}${host}${tail}`;
}

/**
 * Normalize the optional repo URL an app is imported from.
 *
 * The daemon validates it again before handing it to `git clone` — that check
 * is the security boundary, since it is the one next to the process spawn. This
 * one exists so a typo is a 400 at create time instead of a row that can never
 * be seeded. Same allowlist: http(s) / ssh / git://, or scp-like `git@host:path`.
 *
 * Credentials are stripped here rather than rejected: refusing the paste would
 * be a dead end for a private repo on a machine with no credential helper, and
 * the address is still perfectly usable without them.
 */
function normalizeGitRemoteUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ApiError(400, "validation_failed", "gitRemoteUrl must be a string");
  }
  const url = raw.trim();
  if (!url) return null;
  const schemed = /^(https?|ssh|git):\/\/[^\s]+$/.test(url);
  const scpLike = /^[^\s:/@]+@[^\s:/@]+:[^\s]+$/.test(url);
  if (!schemed && !scpLike) {
    throw new ApiError(
      400,
      "validation_failed",
      "gitRemoteUrl must be an http(s), ssh or git:// address",
    );
  }
  return stripUrlCredentials(url);
}

/**
 * What the heartbeat route runs with. `forgeHeartbeat` is the forge
 * integration's own background work (src/lib/forge/), handed in by the
 * composition root; absent, the heartbeat runs the platform's jobs only.
 */
export function appTickDeps(overrides: Record<string, unknown> = {}): any {
  return {
    createServiceRoleClient,
    makeAppUndeployDeps,
    forgeHeartbeat: null as ForgeHeartbeat | null,
    now: () => new Date(),
    ...overrides,
  };
}

function appUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length !== 36 || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ApiError(400, "validation_failed", `${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function requireAppCopyWorker(available: (() => boolean) | undefined): void {
  if (available?.() !== true) {
    throw new ApiError(503, "app_copy_unavailable", "App copying is currently unavailable.");
  }
}

// Keep the target outside provider payloads (including strict SQL and Cron
// contracts). Never reuse the gateway's environmentId or mutate a shared repo.
function environmentRequest(handler: (ctx: any) => Promise<any>) {
  return async (ctx: any) => {
    // Hono's compatibility query map keeps only the last repeated value.
    const query = ctx.event?.rawQueryString != null ? new URLSearchParams(ctx.event.rawQueryString) : ctx.query;
    const ids = query?.getAll?.("appEnvironmentId") ?? [];
    let json = ctx.json;
    if (json && Object.hasOwn(json, "appEnvironmentId")) {
      const { appEnvironmentId, ...payload } = json;
      ids.push(appEnvironmentId);
      json = payload;
    }
    if (query?.has?.("gatewayEnvironmentId") || (json && Object.hasOwn(json, "gatewayEnvironmentId"))) {
      throw new ApiError(400, "validation_failed", "A gateway cannot select an application environment");
    }
    if (!ids.length) return handler(ctx);
    if (query?.has?.("environmentId") || (json && Object.hasOwn(json, "environmentId"))) {
      throw new ApiError(400, "validation_failed", "Use appEnvironmentId alone to select an application environment");
    }
    if (ids.length !== 1) throw new ApiError(400, "validation_failed", "Specify appEnvironmentId once");
    const id = appUuid(ids[0], "appEnvironmentId");
    if (typeof ctx.repository.withAppEnvironment !== "function") {
      throw new ApiError(503, "app_environment_unavailable", "App environment targeting unavailable");
    }
    return handler({ ...ctx, json, repository: ctx.repository.withAppEnvironment(id) });
  };
}

function runtimePath(ctx: any) {
  for (const key of ["appEnvironmentId", "environmentId", "gatewayEnvironmentId"]) {
    if (ctx.query?.has(key) || (ctx.json && Object.hasOwn(ctx.json, key))) {
      throw new ApiError(400, "validation_failed", "Runtime scope is determined by the route and token");
    }
  }
  return ctx.params.appEnvironmentId === undefined ? undefined : appUuid(ctx.params.appEnvironmentId, "appEnvironmentId");
}

export function registerApps(router, tickDeps: any = appTickDeps()) {
  const forgeHeartbeat: ForgeHeartbeat | null = tickDeps.forgeHeartbeat ?? null;
  router.get("/v1/apps", async (ctx) => {
    const teamId = ctx.query.get("teamId");
    requireString(teamId, "teamId");
    const limit = parseLimit(ctx.query.get("limit"));
    const cursor = decodeAppListCursor(ctx.query.get("cursor"));
    // A repository without pages (older test doubles) answers one page, as
    // this route always did.
    if (typeof ctx.repository.listAppsPage !== "function") {
      const items = await ctx.repository.listApps({ teamId, limit });
      return { body: { items, nextCursor: null } };
    }
    const page = await ctx.repository.listAppsPage({ teamId, limit, cursor });
    return { body: { items: page.items, nextCursor: page.nextCursor ?? null } };
  });

  router.post("/v1/apps", async (ctx) => {
    const body = ctx.json ?? {};
    requireString(body.teamId, "teamId");
    requireString(body.name, "name");
    requireString(body.type, "type");
    if (body.grantActorIds !== undefined
        && (!Array.isArray(body.grantActorIds) || body.grantActorIds.some((id) => typeof id !== "string"))) {
      throw new ApiError(400, "validation_failed", "grantActorIds must be an array of actor ids");
    }
    const out = await ctx.repository.createApp({
      ...body,
      gitRemoteUrl: normalizeGitRemoteUrl(body.gitRemoteUrl),
    });
    return { statusCode: 201, body: out };
  });

  router.get("/v1/apps/:appId", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const flags = new URLSearchParams(ctx.event.rawQueryString).getAll("includeOriginSecurity");
    if (flags.length > 1 || (flags.length && !["true", "false"].includes(flags[0]))) {
      throw new ApiError(400, "validation_failed", "Expected one boolean includeOriginSecurity");
    }
    const out = flags[0] === "false"
      ? await ctx.repository.getApp(appId, { includeOriginSecurity: false })
      : await ctx.repository.getApp(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/copy-targets", async (ctx) => {
    requireAppCopyWorker(tickDeps.appCopyAvailable);
    const appId = appUuid(ctx.params.appId, "appId");
    const cursor = ctx.query.get("cursor");
    const page = await ctx.repository.listAppCopyTargets(appId, {
      cursor: cursor === null ? null : appUuid(cursor, "cursor"),
      limit: parseLimit(ctx.query.get("limit")),
    });
    return { body: page };
  });

  router.post("/v1/apps/:appId/copies", async (ctx) => {
    requireAppCopyWorker(tickDeps.appCopyAvailable);
    const appId = appUuid(ctx.params.appId, "appId");
    const body = ctx.json ?? {};
    const query = ctx.event?.rawQueryString != null ? new URLSearchParams(ctx.event.rawQueryString) : ctx.query;
    const ids = query.getAll("appEnvironmentId");
    if (Object.hasOwn(body, "appEnvironmentId")) ids.push(body.appEnvironmentId);
    if (ids.length > 1 || ["environmentId", "gatewayEnvironmentId"].some(k => query.has(k) || Object.hasOwn(body, k))) {
      throw new ApiError(400, "validation_failed", "Specify appEnvironmentId once");
    }
    const input = {
      ...(ids.length ? { appEnvironmentId: appUuid(ids[0], "appEnvironmentId") } : {}),
      targetTeamId: appUuid(body.targetTeamId, "targetTeamId"),
      name: body.name,
      sharedContentConfirmed: body.sharedContentConfirmed,
      idempotencyKey: ctx.getHeader("Idempotency-Key"),
    };
    validateAppCopyInput(input);
    return { statusCode: 202, body: await ctx.repository.startAppCopy(appId, input) };
  });

  router.get("/v1/apps/:appId/copies/:copyId", async (ctx) => {
    const appId = appUuid(ctx.params.appId, "appId");
    const copyId = appUuid(ctx.params.copyId, "copyId");
    const out = await ctx.repository.getAppCopy(appId, copyId);
    if (!out) throw new ApiError(404, "not_found", "copy job not found");
    return { body: out };
  });

  router.get("/v1/apps/:appId/auth-info", environmentRequest(async (ctx) => {
    return { body: await ctx.repository.getAppAuthInfo(decodeURIComponent(ctx.params.appId)) };
  }));

  router.patch("/v1/apps/:appId", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    const out = await ctx.repository.updateApp(appId, body);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  function validateLifecycleInput(ctx: any, purge = false) {
    const body = ctx.json ?? {};
    if (ctx.event?.rawQueryString || ctx.query?.toString()
        || typeof body !== "object" || Array.isArray(body)
        || (purge ? Object.keys(body).length !== 2 || typeof body.revision !== "string"
          || !/^[a-f0-9]{64}$/.test(body.revision) : Object.keys(body).length !== 0)) {
      throw new ApiError(400, "validation_failed", "Use only path IDs and the exact batch confirmation");
    }
    return purge ? { operationId: appUuid(body.operationId, "operationId"), revision: body.revision } : undefined;
  }

  router.delete("/v1/apps/:appId", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    validateLifecycleInput(ctx);
    const ok = await ctx.repository.deleteApp(appId);
    if (!ok) throw new ApiError(404, "not_found", "app not found");
    return { body: ok === true ? { ok: true } : ok };
  });

  function recycle(action: "delete" | "restore" | "purge") {
    return async (ctx: any) => {
      const confirmation = validateLifecycleInput(ctx, action === "purge");
      return { body: await ctx.repository.recycleApp({
        appId: appUuid(ctx.params.appId, "appId"),
        appEnvironmentId: ctx.params.appEnvironmentId ? appUuid(ctx.params.appEnvironmentId, "appEnvironmentId") : null,
        action, confirmation,
      }) };
    };
  }
  router.delete("/v1/apps/:appId/environments/:appEnvironmentId", recycle("delete"));
  for (const prefix of ["/v1/apps/:appId", "/v1/apps/:appId/environments/:appEnvironmentId"]) {
    router.post(prefix + "/restore", recycle("restore"));
    router.post(prefix + "/purge", recycle("purge"));
  }

  router.post("/v1/apps/:appId/undeploy", environmentRequest(async (ctx) => {
    const out = await ctx.repository.undeployApp(decodeURIComponent(ctx.params.appId));
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { statusCode: out.operation?.status === "succeeded" ? 200 : 202, body: out };
  }));

  router.post("/v1/apps/:appId/deploy/preflight", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.preflightAppDeploy(appId, ctx.json ?? {});
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/deploy/preflight", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.cancelAppDeployPreflight(appId, ctx.json ?? {});
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/deploy", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    const out = await ctx.repository.deployApp(appId, body);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { statusCode: 202, body: out };
  }));

  router.post("/v1/apps/:appId/deploy/finalize", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    const out = await ctx.repository.finalizeDeploy(appId, body);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // ── An app's main session and visitor actions (spec 2026-11-29) ──────────
  router.get("/v1/apps/:appId/agent", environmentRequest(async (ctx) => {
    const out = await ctx.repository.getAppMainSession(decodeURIComponent(ctx.params.appId));
    if (!out) throw new ApiError(404, "not_found", "this app has no main session");
    return { body: out };
  }));

  router.put("/v1/apps/:appId/agent", environmentRequest(async (ctx) => {
    const body = ctx.json ?? {};
    const out = await ctx.repository.enableAppMainSession(decodeURIComponent(ctx.params.appId), {
      sessionId: requireString(body.sessionId, "sessionId"),
      agentActorId: requireString(body.agentActorId, "agentActorId"),
      worktreePath: typeof body.worktreePath === "string" && body.worktreePath ? body.worktreePath : null,
    });
    return { body: out };
  }));

  // Server actions on or off (spec 2026-11-29 §11.4). Needs admin; takes
  // effect at once, the token is already in the app's env.
  router.put("/v1/apps/:appId/agent/server-actions", environmentRequest(async (ctx) => {
    const body = ctx.json ?? {};
    if (typeof body.enabled !== "boolean") {
      throw new ApiError(400, "validation_failed", "enabled must be true or false");
    }
    const out = await ctx.repository.setAppServerActions(decodeURIComponent(ctx.params.appId), body.enabled);
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/agent", environmentRequest(async (ctx) => {
    const out = await ctx.repository.disableAppMainSession(decodeURIComponent(ctx.params.appId));
    return { body: out };
  }));

  router.get("/v1/apps/:appId/actions", environmentRequest(async (ctx) => {
    const out = await ctx.repository.listAppActions(decodeURIComponent(ctx.params.appId), {
      status: ctx.query?.get("status") || null,
      limit: parseLimit(ctx.query?.get("limit")),
    });
    return { body: out };
  }));

  router.get("/v1/apps/:appId/actions/:actionId", environmentRequest(async (ctx) => {
    const out = await ctx.repository.getAppAction(
      decodeURIComponent(ctx.params.appId),
      decodeURIComponent(ctx.params.actionId),
    );
    if (!out) throw new ApiError(404, "not_found", "no such action");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/actions/:actionId/ack", environmentRequest(async (ctx) => {
    const body = ctx.json ?? {};
    const out = await ctx.repository.ackAppAction(
      decodeURIComponent(ctx.params.appId),
      decodeURIComponent(ctx.params.actionId),
      {
        status: requireString(body.status, "status"),
        reply: typeof body.reply === "string" ? body.reply : null,
        result: body.result,
      },
    );
    return { body: out };
  }));

  router.get("/v1/apps/:appId/sessions", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const items = await ctx.repository.listAppSessions(appId);
    return { body: { items } };
  });

  router.get("/v1/apps/:appId/runtime-info", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const language = ctx.query?.get("language") ?? undefined;
    if (language && !["node", "python", "go", "php", "java"].includes(language)) {
      throw new ApiError(400, "validation_failed", "language must be node, python, go, php, or java");
    }
    const out = await ctx.repository.getAppRuntimeInfo(appId, language);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // The deployed function's own output. Read-only and scoped to one app by the
  // repository, which names the function from the app row — the caller never
  // gets to say which function's logs it wants.
  router.get("/v1/apps/:appId/logs", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.getAppLogs(appId, {
      sinceMinutes: ctx.query.get("sinceMinutes"),
      limit: ctx.query.get("limit"),
      kind: ctx.query.get("kind"),
      contains: ctx.query.get("contains"),
      requestId: ctx.query.get("requestId"),
    });
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/fc-observability", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const query = Object.fromEntries(APP_FC_QUERY_KEYS.map((key) => [key, ctx.query.get(key)]));
    const out = await ctx.repository.getAppFcObservability(appId, query);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // --- App data browser (design 2026-08-27-app-data-browser) ---
  //
  // `:table` and `:rowKey` are never interpolated into SQL by the repo: the
  // table is looked up in the app schema's information_schema first and the
  // statement is built from the catalog's own strings. `:rowKey` is the opaque
  // base64url form of the row's primary-key values, which is what lets a
  // composite key (and a value containing a slash) survive a path segment.

  router.get("/v1/apps/:appId/data/tables", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.listAppDataTables(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/data/sql", {
    noStore: true, rawBody: true, maxBodyBytes: MAX_APP_SQL_BODY_BYTES,
  }, environmentRequest(async (ctx) => {
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(ctx.rawBody));
    } catch {
      throw new ApiError(400, "invalid_json", "Request body must be valid UTF-8 JSON");
    }
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.runAppDataSql(appId, input);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/data/sql/:operationId/cancel", {
    noStore: true, rawBody: true, maxBodyBytes: 1024,
  }, environmentRequest(async (ctx) => {
    const out = await ctx.repository.cancelAppDataSql(
      decodeURIComponent(ctx.params.appId), decodeURIComponent(ctx.params.operationId),
    );
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { statusCode: 202, body: out };
  }));

  router.get("/v1/apps/:appId/data/tables/:table/details", { noStore: true }, environmentRequest(async (ctx) => {
    const out = await ctx.repository.getAppDataTableDetails(
      decodeURIComponent(ctx.params.appId), decodeURIComponent(ctx.params.table),
    );
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/data/tables/:table/rows", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const table = decodeURIComponent(ctx.params.table);
    const out = await ctx.repository.readAppDataRows(appId, table, {
      after: ctx.query.get("after"),
      direction: ctx.query.get("direction"),
      limit: ctx.query.get("limit"),
      filterColumn: ctx.query.get("filterColumn"),
      filterOp: ctx.query.get("filterOp"),
      filterValue: ctx.query.get("filterValue"),
    });
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/data/tables/:table/rows", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const table = decodeURIComponent(ctx.params.table);
    const out = await ctx.repository.insertAppDataRow(appId, table, ctx.json ?? {});
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { statusCode: 201, body: out };
  }));

  router.patch("/v1/apps/:appId/data/tables/:table/rows/:rowKey", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const table = decodeURIComponent(ctx.params.table);
    const rowKey = decodeURIComponent(ctx.params.rowKey);
    const out = await ctx.repository.updateAppDataRow(appId, table, rowKey, ctx.json ?? {});
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/data/tables/:table/rows/:rowKey", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const table = decodeURIComponent(ctx.params.table);
    const rowKey = decodeURIComponent(ctx.params.rowKey);
    const out = await ctx.repository.deleteAppDataRow(appId, table, rowKey);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/diagnostics/rds", { noStore: true }, environmentRequest(async (ctx) => {
    const out = await ctx.repository.getAppRdsDiagnostics(decodeURIComponent(ctx.params.appId), {
      from: ctx.query.get("from"),
      to: ctx.query.get("to"),
    });
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/membership", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.getAppMembership(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  });

  // List declared chat views synced from teamclu.app.json (#2816).
  router.get("/v1/apps/:appId/views", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const app = await ctx.repository.getApp(appId);
    if (!app) throw new ApiError(404, "not_found", "app not found");
    const items = typeof ctx.repository.listAppViews === "function"
      ? await ctx.repository.listAppViews(appId)
      : [];
    return { body: { items } };
  });

  // Runtime enable/disable switch for a declared chat view without redeploying (#2816).
  router.patch("/v1/apps/:appId/views/:viewId", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const viewId = decodeURIComponent(ctx.params.viewId).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(viewId)) {
      throw new ApiError(400, "validation_failed", "invalid viewId");
    }
    const body = ctx.json ?? {};
    if (typeof body.enabled !== "boolean") {
      throw new ApiError(400, "validation_failed", "enabled must be a boolean");
    }
    const app = await ctx.repository.getApp(appId);
    if (!app) throw new ApiError(404, "not_found", "app not found");
    const canManage =
      (app as any).canManageDeployment === true ||
      ((app as any).canManageDeployment === undefined &&
        ((app as any).relationship === "owner" || (app as any).relationship === "admin"));
    if (!canManage) {
      throw new ApiError(403, "forbidden", "app admin required to toggle chat views");
    }
    if (typeof ctx.repository.setAppViewEnabled !== "function") {
      throw new ApiError(501, "not_implemented", "app views store unavailable");
    }
    const updated = await ctx.repository.setAppViewEnabled(appId, viewId, body.enabled);
    if (!updated) throw new ApiError(404, "not_found", "app view not found");
    return { body: updated };
  });

  // Viewer-scoped short-lived embed token for the single-instance App Side Panel (#2816).
  router.post("/v1/apps/:appId/views/:viewId/embed-token", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const viewId = decodeURIComponent(ctx.params.viewId).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(viewId)) {
      throw new ApiError(400, "validation_failed", "invalid viewId");
    }
    const membership = await ctx.repository.getAppMembership(appId);
    if (!membership) throw new ApiError(404, "not_found", "app not found");
    const app = await ctx.repository.getApp(appId);
    if (!app) throw new ApiError(404, "not_found", "app not found");
    const registeredView =
      typeof ctx.repository.getAppView === "function"
        ? await ctx.repository.getAppView(appId, viewId)
        : null;
    if (registeredView && !registeredView.enabled) {
      throw new ApiError(403, "view_disabled", "this chat view is currently disabled");
    }
    const body = ctx.json ?? {};
    const pathPrefix =
      typeof body.pathPrefix === "string" && body.pathPrefix.startsWith("/")
        ? body.pathPrefix
        : "/";
    const minted = mintAppEmbedToken({
      sub: String(membership.userId ?? ctx.user?.id ?? ""),
      email: String(ctx.user?.email ?? ""),
      orgId: String((app as any).orgId ?? (app as any).org_id ?? ""),
      appId,
      viewId,
      pathPrefix,
      roles: Array.isArray((membership as any).roles) ? (membership as any).roles : [],
    });
    return { body: { token: minted.token, expiresAt: minted.expiresAt, appId, viewId } };
  });

  router.get("/v1/apps/:appId/custom-domain", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.getAppCustomDomain(appId);
    // Admin only: the DNS records carry the verification token. Everyone else
    // reads the domain and its state off the app row.
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.put("/v1/apps/:appId/custom-domain", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    const out = await ctx.repository.setAppCustomDomain(appId, body.domain);
    // Null means "not visible, or not yours to change". 404 either way, like
    // every other app mutation — telling the two apart leaks app existence.
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/custom-domain/verify", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.verifyAppCustomDomain(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/custom-domain", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.deleteAppCustomDomain(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/access", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const items = await ctx.repository.listAppAccess(appId);
    if (items === null) throw new ApiError(404, "not_found", "app not found");
    return { body: { items } };
  });

  function management(operation: "list" | "reserve" | "patch" | "defaults") {
    return async (ctx: any) => {
      const input = { ...ctx.json };
      const allowed = {
        list: [], reserve: ["name", "branch", "createFromSha", "idempotencyKey"],
        patch: ["name", "branch", "expectedBindingRevision"], defaults: ["defaultEnvironmentId", "defaultWorkEnvironmentId"],
      }[operation] as string[];
      const keys = Object.keys(input);
      if (ctx.query.toString()
          || (operation !== "list" && !keys.length)
          || keys.some(k => !allowed.includes(k) || typeof input[k] !== "string"
            || !input[k].trim() || input[k] !== input[k].trim() || input[k].includes("\0"))
          || (operation === "reserve" && (!input.name || !input.branch || !input.idempotencyKey))
          || (input.name && Buffer.byteLength(input.name, "utf8") > 255)
          || (input.idempotencyKey && Buffer.byteLength(input.idempotencyKey, "utf8") > 255)
          || (operation === "patch" && (input.branch
            ? !isBindingRevision(input.expectedBindingRevision) : keys.includes("expectedBindingRevision")))
          || (input.branch && !validEnvironmentBranch(input.branch))
          || (input.createFromSha && !/^[a-f0-9]{40}$/.test(input.createFromSha))) {
        throw new ApiError(400, "validation_failed", "Invalid environment request");
      }
      if (operation === "patch") input.appEnvironmentId = appUuid(ctx.params.appEnvironmentId, "appEnvironmentId");
      if (operation === "defaults") for (const k of keys) input[k] = appUuid(input[k], k);
      const appId = appUuid(ctx.params.appId, "appId");
      const result = await ctx.repository.manageAppEnvironment({ appId, operation, input });
      return { body: operation === "list" || operation === "defaults" ? { ...result, appId } : result };
    };
  }
  const workPath = "/v1/apps/:appId/sessions/:sessionId/work-binding";
  router.get(workPath, { noStore: true }, async (ctx) => {
    if (ctx.query.toString()) throw new ApiError(400, "validation_failed", "Unexpected work selector");
    return { body: await ctx.repository.appWorkBinding(
      appUuid(ctx.params.appId, "appId"), appUuid(ctx.params.sessionId, "sessionId"),
    ) };
  });
  router.put(workPath, async (ctx) => {
    const body = ctx.json ?? {};
    // Only UUID and decimal string values are legal, so a colon can only
    // separate a key from a value. JSON.parse alone collapses duplicate keys.
    const keys = Object.keys(body);
    const raw = decodeBody(ctx.event);
    if (ctx.query.toString() || (raw && (raw.match(/:/g)?.length ?? 0) !== keys.length)
        || keys.some(k => k !== "appEnvironmentId" && k !== "expectedBindingRevision")) {
      throw new ApiError(400, "validation_failed", "Unexpected work selector");
    }
    if (!Object.hasOwn(body, "appEnvironmentId")) {
      throw new ApiError(409, "app_environment_required", "Specify appEnvironmentId");
    }
    if (!isBindingRevision(body.expectedBindingRevision)) {
      throw new ApiError(400, "validation_failed", "Expected a binding revision");
    }
    return { body: await ctx.repository.appWorkBinding(
      appUuid(ctx.params.appId, "appId"), appUuid(ctx.params.sessionId, "sessionId"),
      { appEnvironmentId: appUuid(body.appEnvironmentId, "appEnvironmentId"), expectedBindingRevision: body.expectedBindingRevision },
    ) };
  });
  router.get("/v1/apps/:appId/request-targets", {noStore:true}, async ctx => {
    if (ctx.query.toString() || ctx.event?.rawQueryString || decodeBody(ctx.event)) {
      throw new ApiError(400,"validation_failed","Unexpected request target selector");
    }
    return {body:await ctx.repository.listAppRequestTargets(appUuid(ctx.params.appId,"appId"))};
  });
  const requests = "/v1/apps/:appId/environments/:appEnvironmentId/requests";
  function changeTarget(ctx, keys: string[]) {
    const body = ctx.json ?? {};
    if (ctx.query.toString() || ctx.event?.rawQueryString || (!keys.length && decodeBody(ctx.event))
        || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== keys.length
        || keys.some(k => !Object.hasOwn(body,k))) badChange();
    return {appId: appUuid(ctx.params.appId, "appId"),
      appEnvironmentId: appUuid(ctx.params.appEnvironmentId, "appEnvironmentId")};
  }
  function badChange(): never {
    throw new ApiError(400, "validation_failed", "Invalid change request");
  }
  for (const action of ["issue","verify","revoke","execute"] as const) {
    router.post(requests + "/:requestId/session/" + action, {noStore:true}, async ctx => {
      const keys = ["agentId","sessionId","deviceId","hostGenerationId"];
      const execute = action === "issue" && ctx.json?.purpose === "execute";
      if (execute) keys.push("purpose");
      const target = changeTarget(ctx,action === "revoke" ? ["executionId"]
        : action !== "issue" ? [...keys,"executionId","grant"] : keys);
      const requestId = appUuid(ctx.params.requestId,"requestId");
      if (action === "revoke") {
        return {body:await ctx.repository.promotionSession({...target,requestId,action,
          executionId:appUuid(ctx.json.executionId,"executionId")})};
      }
      const {deviceId,hostGenerationId,grant} = ctx.json;
      if ([deviceId,hostGenerationId].some(s => typeof s !== "string" ||
          !s.trim() || s.trim() !== s || s.length > 256 || /[\u0000-\u001f\u007f]/.test(s))) badChange();
      const host = {agentId:appUuid(ctx.json.agentId,"agentId"),sessionId:appUuid(ctx.json.sessionId,"sessionId"),
        deviceId,hostGenerationId};
      if (action === "issue") return {body:await ctx.repository.promotionSession({...target,requestId,action,...host,...(execute && {purpose:"execute" as const})})};
      if (typeof grant !== "string" || !grant || grant.length > 8192) badChange();
      return {body:await ctx.repository.promotionSession({...target,requestId,action,...host,
        executionId:appUuid(ctx.json.executionId,"executionId"),grant})};
    });
  }
  router.get(requests, {noStore:true}, async ctx => ({
    body: await ctx.repository.appChangeRequest({...changeTarget(ctx,[]), action:"list"}),
  }));
  router.get(requests + "/:requestId", {noStore:true}, async ctx => ({
    body: await ctx.repository.appChangeRequest({...changeTarget(ctx,[]), action:"detail",
      requestId:appUuid(ctx.params.requestId,"requestId")}),
  }));
  router.post(requests, {noStore:true}, async ctx => {
    const target = changeTarget(ctx,["kind","sourceEnvironmentId","releaseId","markdown","idempotencyKey"]);
    const {kind,markdown,idempotencyKey} = ctx.json;
    const sourceEnvironmentId = appUuid(ctx.json.sourceEnvironmentId,"sourceEnvironmentId");
    if (kind !== "promotion" || sourceEnvironmentId === target.appEnvironmentId ||
        typeof markdown !== "string" || !markdown.trim() || markdown.length > 16000 || markdown.includes("\0") ||
        typeof idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(idempotencyKey)) badChange();
    return {body: await ctx.repository.appChangeRequest({...target,action:"submit",kind,sourceEnvironmentId,
      releaseId:appUuid(ctx.json.releaseId,"releaseId"),markdown,idempotencyKey})};
  });
  router.post(requests + "/:requestId/decision", {noStore:true}, async ctx => {
    const target = changeTarget(ctx,["decision","reason"]);
    const {decision,reason} = ctx.json;
    if (!["approve","reject","cancel"].includes(decision) || typeof reason !== "string"
        || reason.length > 2000 || reason.includes("\0")) badChange();
    return {body:await ctx.repository.appChangeRequest({...target,action:"decide",
      requestId:appUuid(ctx.params.requestId,"requestId"),decision,reason})};
  });
  router.put(requests + "/policy", {noStore:true}, async ctx => {
    const target = changeTarget(ctx,["mode","expectedRevision","sourceEnvironmentIds"]);
    const {mode,expectedRevision} = ctx.json;
    if (!["direct","promotion_only","approval_required"].includes(mode) ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) badChange();
    const ids = (key:string) => {
      if (!Array.isArray(ctx.json[key])) badChange();
      const values = ctx.json[key].map(value => appUuid(value,key));
      if (new Set(values).size !== values.length) badChange();
      return values;
    };
    return {body:await ctx.repository.appChangeRequest({...target,action:"policy",mode,expectedRevision,
      sourceEnvironmentIds:ids("sourceEnvironmentIds")})};
  });
  const rollbackPath = "/v1/apps/:appId/environments/:appEnvironmentId/deployments/:deploymentId/rollback";
  for (const preview of [true, false]) {
    router.post(rollbackPath + (preview ? "-preview" : ""), { noStore: true }, async (ctx) => {
      const body = ctx.json ?? {};
      const keys = preview ? [] : ["requestId", "expectedGeneration", "expectedServingId", "previewDigest", "reason"];
      if (ctx.query.toString() || ctx.event?.rawQueryString || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== keys.length || keys.some(k => !Object.hasOwn(body, k))) {
        throw new ApiError(400, "validation_failed", "Unexpected rollback selector");
      }
      const target = { appId: appUuid(ctx.params.appId, "appId"),
        appEnvironmentId: appUuid(ctx.params.appEnvironmentId, "appEnvironmentId") };
      const deploymentId = appUuid(ctx.params.deploymentId, "deploymentId");
      if (preview) return { body: await ctx.repository.previewEnvironmentRollback(target, deploymentId) };
      if (!isBindingRevision(body.expectedGeneration) || typeof body.previewDigest !== "string" ||
          !/^[0-9a-f]{64}$/.test(body.previewDigest) || typeof body.reason !== "string" ||
          !body.reason.trim() || body.reason.length > 500 || /[\x00-\x1f\x7f]/.test(body.reason)) {
        throw new ApiError(400, "validation_failed", "Invalid rollback confirmation");
      }
      return { body: await ctx.repository.rollbackEnvironmentDeployment(target, deploymentId, {
        expectedGeneration: body.expectedGeneration, previewDigest: body.previewDigest, reason: body.reason,
        requestId: appUuid(body.requestId, "requestId"), expectedServingId: appUuid(body.expectedServingId, "expectedServingId"),
      }) };
    });
  }
  router.get("/v1/apps/:appId/environments/:appEnvironmentId/deployments", { noStore: true }, async (ctx) => {
    const query = ctx.event?.rawQueryString != null ? new URLSearchParams(ctx.event.rawQueryString) : ctx.query;
    const limit = query.get("limit") ?? "20";
    const cursor = query.get("cursor");
    if (query.getAll("limit").length > 1 || query.getAll("cursor").length > 1 ||
        [...query.keys()].some(key => key !== "limit" && key !== "cursor") ||
        !/^([1-9][0-9]?|100)$/.test(limit) || decodeBody(ctx.event)) {
      throw new ApiError(400, "validation_failed", "Invalid deployment history query");
    }
    const target = { appId: appUuid(ctx.params.appId, "appId"),
      appEnvironmentId: appUuid(ctx.params.appEnvironmentId, "appEnvironmentId") };
    return { body: await ctx.repository.listEnvironmentDeployments(
      target, Number(limit), cursor === null ? null : appUuid(cursor, "cursor"),
    ) };
  });
  router.get("/v1/apps/:appId/environment-recycle-bin", { noStore: true }, async (ctx) => {
    if (ctx.query.toString()) throw new ApiError(400, "validation_failed", "Unexpected recycle selector");
    const appId = appUuid(ctx.params.appId, "appId");
    const { items, atCapacity } = await ctx.repository.listEnvironmentRecycleBin(appId);
    return { body: { appId, items, atCapacity } };
  });
  router.get("/v1/apps/:appId/environment-branches", { noStore: true }, async (ctx) => {
    const query = ctx.event?.rawQueryString != null ? new URLSearchParams(ctx.event.rawQueryString) : ctx.query;
    const cursors = query.getAll("cursor");
    if (cursors.length > 1 || [...query.keys()].some(key => key !== "cursor")
        || (cursors.length && !/^[1-9][0-9]{0,6}$/.test(cursors[0]))) {
      throw new ApiError(400, "validation_failed", "Invalid branch query");
    }
    const appId = appUuid(ctx.params.appId, "appId");
    return { body: await ctx.repository.listEnvironmentBranches(appId, cursors[0]) };
  });
  router.get("/v1/apps/:appId/environments", { noStore: true }, management("list"));
  router.post("/v1/apps/:appId/environments", management("reserve"));
  router.patch("/v1/apps/:appId/environments/:appEnvironmentId", management("patch"));
  router.patch("/v1/apps/:appId/environment-defaults", management("defaults"));

  router.get("/v1/apps/:appId/environment-permissions", { noStore: true }, async (ctx) => {
    if (ctx.query.toString()) throw new ApiError(400, "validation_failed", "Unexpected permission selector");
    const items = await ctx.repository.listAppEnvironmentPermissions(appUuid(ctx.params.appId, "appId"));
    return { body: { items } };
  });

  router.put("/v1/apps/:appId/environments/:appEnvironmentId/permissions/:memberId", async (ctx) => {
    const body = ctx.json ?? {};
    if (ctx.query.toString() || Object.keys(body).some(k => k !== "level" && k !== "expectedRevision")
        || !isBindingRevision(body.expectedRevision)) {
      throw new ApiError(400, "validation_failed", "Specify only level and expectedRevision");
    }
    const result = await ctx.repository.setAppEnvironmentPermission({
      appId: appUuid(ctx.params.appId, "appId"),
      appEnvironmentId: appUuid(ctx.params.appEnvironmentId, "appEnvironmentId"),
      memberId: appUuid(ctx.params.memberId, "memberId"),
      level: parseEnvironmentOverride(body.level),
      expectedRevision: body.expectedRevision,
    });
    return { body: result };
  });

  router.put("/v1/apps/:appId/access/:memberId", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const memberId = decodeURIComponent(ctx.params.memberId);
    const body = ctx.json ?? {};
    requireString(body.permissionLevel, "permissionLevel");
    const out = await ctx.repository.setAppAccess(appId, memberId, body.permissionLevel);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  });

  router.delete("/v1/apps/:appId/access/:memberId", async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const memberId = decodeURIComponent(ctx.params.memberId);
    const ok = await ctx.repository.removeAppAccess(appId, memberId);
    if (!ok) throw new ApiError(404, "not_found", "app not found");
    return { body: { ok: true } };
  });


  // --- App file storage (design 2026-09-09-app-storage-design §7) ---
  //
  // Seven routes for people, gated on app_member_access exactly as the data
  // browser is, and one for the app itself. That last one is the only route in
  // this file that does not run under a user JWT; it is marked `app-token` and
  // the repository method it calls is the entire authorization check.

  router.get("/v1/apps/:appId/storage/usage", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.getAppStorageUsage(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/storage/usage/refresh", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.refreshAppStorageUsage(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // `delimiter=/` browses ONE level: everything deeper collapses into `folders`.
  // Without it the listing is fully recursive, which is what the control panel's
  // count wants and what a browser must not do.
  router.get("/v1/apps/:appId/storage/objects", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.listAppFiles(appId, {
      prefix: ctx.query.get("prefix"),
      after: ctx.query.get("after"),
      limit: parseLimit(ctx.query.get("limit")),
      delimiter: ctx.query.get("delimiter"),
    });
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // Deleting a folder is deleting every key under a prefix. `write`, like a
  // single file — a folder is not a different kind of object, and emptying the
  // WHOLE app is the separate admin-only purge below.
  router.delete("/v1/apps/:appId/storage/folder", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const prefix = ctx.query.get("prefix") ?? "";
    const out = await ctx.repository.deleteAppFolder(appId, prefix);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/storage/objects/:key/url", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const path = decodeFilePath(decodeURIComponent(ctx.params.key));
    const out = await ctx.repository.createAppFileDownloadUrl(appId, path);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/storage/sign-upload", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    requireString(body.path, "path");
    const out = await ctx.repository.createAppFileUploadUrl(appId, {
      path: body.path,
      contentType: typeof body.contentType === "string" ? body.contentType : null,
    });
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/storage/objects/:key", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const path = decodeFilePath(decodeURIComponent(ctx.params.key));
    const out = await ctx.repository.deleteAppFile(appId, path);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.post("/v1/apps/:appId/storage/purge", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.purgeAppFiles(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.put("/v1/apps/:appId/storage/quota", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const raw = (ctx.json ?? {}).quotaBytes;
    if (raw !== null && typeof raw !== "number") {
      throw new ApiError(400, "validation_failed", "quotaBytes must be a number or null");
    }
    const out = await ctx.repository.setAppStorageQuota(appId, raw);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  // --- App environment (design 2026-09-10-app-control-panel §9) ---
  //
  // `:key` is an ordinary path segment: env names are letters, digits and
  // underscores, so unlike a file path or a table row key there is nothing here
  // that needs encoding to survive one.

  const scopedEnv = "/v1/apps/:appId/environments/:appEnvironmentId";
  router.get(scopedEnv + "/variable-copy-candidates", { noStore: true }, async (ctx) => {
    if (ctx.query.toString()) throw new ApiError(400, "validation_failed", "Unexpected selector");
    return { body: await ctx.repository.environmentVariableCopy(
      appUuid(ctx.params.appId, "appId"), appUuid(ctx.params.appEnvironmentId, "appEnvironmentId"),
    ) };
  });
  router.post(scopedEnv + "/env/:key/copy", async (ctx) => {
    const destinationId = appUuid(ctx.params.appEnvironmentId, "appEnvironmentId");
    const body = ctx.json ?? {};
    const sourceId = appUuid(body.sourceAppEnvironmentId, "sourceAppEnvironmentId");
    const { version } = body;
    const key = ctx.params.key;
    if (ctx.query.toString() || sourceId === destinationId || Object.keys(body).length !== 2 ||
        !/^[a-z_][a-z0-9_]{0,127}$/i.test(key) || typeof version !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(version) ||
        !Number.isFinite(Date.parse(version))) {
      throw new ApiError(400, "validation_failed", "Invalid variable copy request");
    }
    return { body: await ctx.repository.environmentVariableCopy(
      appUuid(ctx.params.appId, "appId"), sourceId, { destinationId, key, version },
    ) };
  });

  router.get("/v1/apps/:appId/env", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const out = await ctx.repository.listAppEnv(appId);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.put("/v1/apps/:appId/env/:key", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const key = decodeURIComponent(ctx.params.key);
    const body = ctx.json ?? {};
    // Present-but-empty is a legitimate value (an env var set to ""), so the
    // check is for the field's absence, not its truthiness.
    if (typeof body.value !== "string") {
      throw new ApiError(400, "validation_failed", "value is required");
    }
    const out = await ctx.repository.putAppEnv(appId, key, body);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/env/:key", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const key = decodeURIComponent(ctx.params.key);
    const ok = await ctx.repository.deleteAppEnv(appId, key);
    if (!ok) throw new ApiError(404, "not_found", "env variable not found");
    return { body: { ok: true } };
  }));

  // --- App scheduled tasks (design 2026-09-10-app-control-panel §5/§6) ---
  //
  // Reads are open to anyone the app has named; every write is `admin`, and the
  // repository is the only place that decides which is which. A null return is
  // 404 for the same reason every other app route does it: telling "you may
  // not" apart from "it does not exist" leaks which apps exist.

  router.get("/v1/apps/:appId/cron-jobs", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const items = await ctx.repository.listAppCronJobs(appId);
    if (items === null) throw new ApiError(404, "not_found", "app not found");
    return { body: { items } };
  }));

  router.post("/v1/apps/:appId/cron-jobs", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const body = ctx.json ?? {};
    requireString(body.name, "name");
    requireString(body.schedule, "schedule");
    const out = await ctx.repository.createAppCronJob(appId, body);
    if (!out) throw new ApiError(404, "not_found", "app not found");
    return { statusCode: 201, body: out };
  }));

  router.patch("/v1/apps/:appId/cron-jobs/:jobId", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const jobId = decodeURIComponent(ctx.params.jobId);
    const out = await ctx.repository.updateAppCronJob(appId, jobId, ctx.json ?? {});
    if (!out) throw new ApiError(404, "not_found", "cron job not found");
    return { body: out };
  }));

  router.delete("/v1/apps/:appId/cron-jobs/:jobId", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const jobId = decodeURIComponent(ctx.params.jobId);
    const ok = await ctx.repository.deleteAppCronJob(appId, jobId);
    if (!ok) throw new ApiError(404, "not_found", "cron job not found");
    return { body: { ok: true } };
  }));

  // Runs the job's request immediately and answers with the outcome. The
  // schedule is untouched — see runAppCronJobNow.
  router.post("/v1/apps/:appId/cron-jobs/:jobId/run", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const jobId = decodeURIComponent(ctx.params.jobId);
    const out = await ctx.repository.runAppCronJobNow(appId, jobId);
    if (!out) throw new ApiError(404, "not_found", "cron job not found");
    return { body: out };
  }));

  router.get("/v1/apps/:appId/cron-jobs/:jobId/runs", environmentRequest(async (ctx) => {
    const appId = decodeURIComponent(ctx.params.appId);
    const jobId = decodeURIComponent(ctx.params.jobId);
    // parseLimit's own default is the 50-row list default, which is not this
    // endpoint's: only 20 runs per job are ever kept. It still validates the
    // value when one is given, so garbage is a 400 rather than a silent clamp.
    const rawLimit = ctx.query.get("limit");
    const items = await ctx.repository.listAppCronRuns(
      appId,
      jobId,
      rawLimit ? parseLimit(rawLimit) : 20,
    );
    if (items === null) throw new ApiError(404, "not_found", "app not found");
    return { body: { items } };
  }));

  // The one-minute heartbeat. Both container targets drive this same path from
  // a compose sidecar, so a job behaves identically wherever it runs.
  // `auth: "cron-tick"` is the whole
  // authentication: a constant-time compare against APP_CRON_SECRET, which
  // fails closed when the variable is unset.
  router.post("/v1/internal/app-cron/tick", { auth: "cron-tick" }, async () => {
    // Same heartbeat in both deploy targets; raw service client by design.
    const client = tickDeps.createServiceRoleClient();
    // Background jobs share the existing 55-second heartbeat request window.
    const started = Date.now();
    // Copy has independent leases and provider deadlines. Running it alongside
    // the existing work preserves the cron/undeploy/forge sequence and budgets.
    const copy = tickDeps.appCopyTick?.(started + 54_000).catch(() => {
      console.warn("App copy heartbeat could not advance its jobs.");
    });
    // The forge's first slot (deploy key expiry) runs before the platform's jobs.
    const forgeBefore = forgeHeartbeat?.before ? await forgeHeartbeat.before(client, started) : {};
    const cleanup = await runAppUndeployTick({
      store: makeUndeployStore(client, tickDeps.purgeHostedRepository),
      deps: (profile: string | null) => ({
        ...tickDeps.makeAppUndeployDeps(profile),
        deleteStagedArchives: (appId, signal, resources) => cleanupStagedAppArchives(client, appId, signal, resources, true),
      }),
      maxTickMs: 25_000,
    });
    const out = await runDueAppCronJobs({ client, maxTickMs: Math.max(0, 45_000 - (Date.now() - started)) });
    // The forge's repair pass rides the same heartbeat, in whatever is left of the window.
    const forgeAfter = forgeHeartbeat?.after
      ? await forgeHeartbeat.after(client, started, tickDeps.now?.() ?? new Date())
      : {};
    await copy;
    await fcRetention(client).runFcGcTick(started + 54_500).catch(() => {
      console.warn("FC version retention scan incomplete.");
    });
    return { body: { ...out, cleanup, ...forgeBefore, ...forgeAfter } };
  });

  // An app's backend posting an action into its main session (spec
  // 2026-11-29 §11). Like storage/sts below: `auth: "app-token"` hands over a
  // service-role repository and authenticates NOTHING; the repository's
  // token check is the whole gate. Rate-limited per app, not per visitor —
  // there is no visitor.
  const postRuntimeAction = async (ctx: any) => {
    const target = runtimePath(ctx);
    const appId = decodeURIComponent(ctx.params.appId);
    const token = bearerOf(ctx.getHeader("authorization"));
    if (!token) throw new ApiError(401, "unauthorized", "app action token required");
    if (isRateLimited(`app-server-action:${appId}:${target ?? "initial"}`, SERVER_ACTIONS_PER_MINUTE)) {
      throw new ApiError(429, "rate_limited", "too many server actions; try again in a minute");
    }
    const body = ctx.json;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError(400, "invalid_body", "a JSON object");
    }
    const { outcome, action } = await (ctx.repository as AppRuntimeRepository).postAppServerAction(appId, token, body, target);
    switch (outcome) {
      case "created":
      case "duplicate":
        return { statusCode: 202, body: action };
      case "no_main_session":
        throw new ApiError(409, "no_main_session", "this app has no agent to answer actions");
      case "agent_disabled":
        throw new ApiError(409, "agent_disabled", "this app's agent is turned off");
      case "server_actions_off":
        throw new ApiError(403, "server_actions_off", "server actions are turned off for this app");
      case "daily_cap":
        throw new ApiError(429, "daily_cap", "this app has taken all the actions it may today");
    }
    throw new ApiError(500, "internal_error", "unknown outcome");
  };
  router.post("/v1/apps/:appId/server-actions", { auth: "app-token" }, postRuntimeAction);
  router.post("/v1/apps/:appId/environments/:appEnvironmentId/server-actions", { auth: "app-token" }, postRuntimeAction);

  const getRuntimeAction = async (ctx: any) => {
    const target = runtimePath(ctx);
    const appId = decodeURIComponent(ctx.params.appId);
    const actionId = decodeURIComponent(ctx.params.actionId);
    const token = bearerOf(ctx.getHeader("authorization"));
    if (!token) throw new ApiError(401, "unauthorized", "app action token required");
    if (!UUID_RE.test(actionId)) throw new ApiError(404, "not_found", "no such action");
    const out = await (ctx.repository as AppRuntimeRepository).getAppServerAction(appId, token, actionId, target);
    if (!out) throw new ApiError(404, "not_found", "no such action");
    return { body: out };
  };
  router.get("/v1/apps/:appId/server-actions/:actionId", { auth: "app-token" }, getRuntimeAction);
  router.get("/v1/apps/:appId/environments/:appEnvironmentId/server-actions/:actionId", { auth: "app-token" }, getRuntimeAction);

  // The deployed app asking for its own credentials. `auth: "app-token"` gets a
  // service-role repository and authenticates NOTHING - mintAppStorageCredentials
  // does the constant-time token compare, and a mismatch is indistinguishable
  // from an unknown app on purpose.
  const runtimeSts = async (ctx: any) => {
    const target = runtimePath(ctx);
    const appId = decodeURIComponent(ctx.params.appId);
    const header = ctx.getHeader("authorization") ?? "";
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? "";
    if (!token) throw new ApiError(401, "unauthorized", "app storage token required");
    const out = await (ctx.repository as AppRuntimeRepository).mintAppStorageCredentials(appId, token, target);
    if (!out) throw new ApiError(401, "unauthorized", "app storage token is not valid");
    return { body: out.credentials };
  };
  router.post("/v1/apps/:appId/storage/sts", { auth: "app-token" }, runtimeSts);
  router.post("/v1/apps/:appId/environments/:appEnvironmentId/storage/sts", { auth: "app-token" }, runtimeSts);

}

/** `GET /v1/apps`'s cursor: the last row's raw `created_at` and `id`. */
export function decodeAppListCursor(value: string | null) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.createdAt !== "string") {
      throw new Error("not an app cursor");
    }
    return { createdAt: parsed.createdAt as string, id: typeof parsed.id === "string" ? parsed.id : null };
  } catch (cause) {
    throw new ApiError(400, "validation_failed", "Invalid cursor", { cause });
  }
}

const SERVER_ACTIONS_PER_MINUTE = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bearerOf(header: string | undefined | null): string {
  return /^Bearer\s+(.+)$/i.exec(header ?? "")?.[1]?.trim() ?? "";
}
