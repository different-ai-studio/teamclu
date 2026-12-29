import { CRON_ENTRY_HEADER, prepareCronEntry } from "./app-environments/cron-entry.js";
import { entryBinding, readEntryRows } from "./app-environments/entry.js";
import { computeNextRun } from "./app-cron-schedule.js";
import { appCurrentPublicUrl } from "./apps-public-host.js";
import { CRON_SIGNED_HEADER_NAMES, loadAppCronSigningKey, newCronNonce, signedCronHeaders } from "./app-cron-signing.js";

/**
 * The tick: claim every job that is due, send its request, record what happened.
 *
 * Driven from outside on a one-minute heartbeat by compose sidecars in
 * self-host and Belayo Dokploy. A request-serving container can restart at any
 * time, so the scheduler stays outside the request process.
 *
 * Multi-environment jobs use the transactional claim below. For legacy jobs,
 * nothing here is transactional. It does not need to be: the only state that
 * must not be applied twice is the claim, and that is a compare-and-set on
 * `next_run_at` (see the migration). Everything after the claim is a request
 * and a log row, and both are safe to lose.
 */

/** How many due jobs one tick will claim. */
const MAX_JOBS_PER_TICK = 50;
/**
 * How many of them it sends at once.
 *
 * Sequential execution made the bound above meaningless: 50 jobs against a hung
 * app, each with a 60s timeout, is fifty minutes in one request — while the
 * heartbeat that started it gave up after 55 seconds and the NEXT tick was
 * already running. Worse, one slow job at the head of `next_run_at asc` delayed
 * every other app's job on the box behind it.
 */
const TICK_CONCURRENCY = 8;
/**
 * The tick's own wall clock.
 *
 * Whatever is left when this runs out is simply not claimed this minute; its
 * `next_run_at` is untouched, so the following tick picks it up. Overrunning
 * would stack ticks on top of each other, which is the one thing the
 * compare-and-set cannot make safe — it stops double EXECUTION, not pile-up.
 *
 * A job already running is bounded by what remains of this budget too (see
 * executeJob), so the whole tick lands within about a second of it. Both deploy
 * targets must allow at least that much in the sidecar curl budget.
 */
const MAX_TICK_MS = 45_000;
/** Execution rows kept per job. Trimmed on write; there is no sweeper. */
const RUNS_KEPT_PER_JOB = 20;

export type CronRunStatus = "success" | "failed" | "timeout";

export interface AppCronTickOutcome {
  jobId: string;
  status: CronRunStatus;
  responseStatus: number | null;
  error: string | null;
}

export interface AppCronTickResult {
  due: number;
  ran: number;
  outcomes: AppCronTickOutcome[];
}

export interface JobRow {
  environment_id?: string | null;
  claimId?: string;
  id: string;
  app_id: string;
  name: string;
  schedule_expr: string;
  timezone: string;
  method: string;
  path: string;
  headers: Record<string, unknown> | null;
  body: string | null;
  timeout_ms: number;
  next_run_at: string;
}

export const JOB_COLUMNS =
  "id, app_id, environment_id, name, schedule_expr, timezone, method, path, headers, body, timeout_ms, next_run_at";

export interface AppCronDeps {
  /** Service-role Supabase client. Injected so tests need no database. */
  client: any;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  limit?: number;
  /** Wall-clock budget for the whole tick. Tests use it to hit the deadline. */
  maxTickMs?: number;
}

/**
 * A header map the app is allowed to be sent.
 *
 * Hop-by-hop headers and `host` are dropped rather than rejected: they are
 * meaningless on a request this process constructs, and letting `host` through
 * would let a job address a different app on the same gateway.
 */
const FORBIDDEN_HEADERS = new Set([
  CRON_ENTRY_HEADER,
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "proxy-authorization",
]);

export function sanitizeCronHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim().toLowerCase();
    if (!name || FORBIDDEN_HEADERS.has(name)) continue;
    // A header name with a control character or separator would be rejected by
    // undici anyway, and throwing there would abort the whole tick.
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) continue;
    if (typeof value !== "string") continue;
    if (/[\r\n]/.test(value)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Whether this response is the login wall turning the job away.
 *
 * Worth telling apart from any other redirect: an app's own `/` → `/home` is a
 * perfectly good outcome, while a bounce to the login service means the job can
 * never succeed as configured and the fix is one tab away.
 */
function loginWallRedirect(status: number, location: string | null, env: NodeJS.ProcessEnv): boolean {
  if (status < 300 || status >= 400 || !location) return false;
  const domain = env.LOGIN_DOMAIN?.trim();
  if (!domain) return false;
  try {
    return new URL(location).host.toLowerCase() === domain.toLowerCase();
  } catch {
    return false;
  }
}

const LOGIN_WALL_ERROR =
  "该路径需要登录，而定时任务没有会话。去「应用权限」把它设为公开，再用自定义 header 自己校验。";

export async function runDueAppCronJobs(deps: AppCronDeps): Promise<AppCronTickResult> {
  const db = deps.client;
  const env = deps.env ?? process.env;
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? new Date();
  const limit = Math.min(deps.limit ?? MAX_JOBS_PER_TICK, MAX_JOBS_PER_TICK);

  // Apply eligibility before the batch limit so frozen environments
  // cannot starve later jobs. claimJob rechecks ownership and due time.
  const { data, error } = await db.rpc("due_environment_cron", {
    p_now: now.toISOString(), p_limit: limit,
  });
  if (error) throw error;

  const jobs: JobRow[] = data ?? [];
  const outcomes: AppCronTickOutcome[] = [];
  const deadline = Date.now() + (deps.maxTickMs ?? MAX_TICK_MS);

  // A fixed-size pool over a shared cursor: each worker takes the next job and
  // runs it, so a slow one occupies one lane instead of the whole tick.
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      if (Date.now() >= deadline) return;
      const job = jobs[cursor++];
      if (!job) return;
      const claimed = await claimJob(db, job, now);
      if (!claimed) continue; // Another tick took it. Not an error, not a run.
      outcomes.push(await executeJob(db, job, { env, doFetch, deadline }, claimed === true ? undefined : claimed));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(TICK_CONCURRENCY, jobs.length) }, () => worker()),
  );

  return { due: jobs.length, ran: outcomes.length, outcomes };
}

/**
 * The RPC owns the scheduled cursor and returns the canonical job. A manual
 * run supplies an authenticated admin and never advances the cursor.
 */
type CronClaim = { claimId: string; job: JobRow; entry: any };

async function claimEnvironment(db: any, job: JobRow, due: string | null, next: Date | null, userId?: string): Promise<CronClaim | boolean> {
  if (!job.environment_id) return true;
  const { data, error } = await db.rpc("claim_environment_cron", {
    p_app: job.app_id, p_environment: job.environment_id, p_job: job.id, p_due: due, p_next: next?.toISOString() ?? null, p_user: userId ?? null,
  });
  if (error || !data) return false;
  if (data.legacy === true) return true;
  if (!data.claimId || data.job?.id !== job.id || data.job.app_id !== job.app_id ||
      data.job.environment_id !== job.environment_id || !data.entry?.multi ||
      data.entry.id !== job.app_id || data.entry.app_environment_id !== job.environment_id) return false;
  return data;
}

async function claimJob(db: any, job: JobRow, now: Date): Promise<boolean | CronClaim> {
  let next: Date | null = null;
  let scheduleError: string | null = null;
  try {
    next = computeNextRun(job.schedule_expr, job.timezone, now);
  } catch (e) {
    // A stored expression that no longer parses (hand-edited row, or a field
    // this version stopped accepting). Park the job rather than retrying it
    // every minute forever; the null next_run_at reads as "never again" and the
    // failed run row says why.
    scheduleError = e instanceof Error ? e.message : String(e);
  }

  const claim = await claimEnvironment(db, job, job.next_run_at, next);
  if (claim !== true) return scheduleError ? false : claim;
  const { data, error } = await db
    .from("app_cron_jobs")
    .update({
      next_run_at: next ? next.toISOString() : null,
      last_run_at: now.toISOString(),
      updated_at: now.toISOString(),
    })
    .eq("id", job.id)
    .eq("app_id", job.app_id)
    .eq("enabled", true)
    .eq("next_run_at", job.next_run_at)
    .select("id");
  // Cutover or deletion owns the app. No cursor advanced, no dispatch.
  if (error?.code === "55P03" || (error?.code === "55000" && error.message === "lifecycle_conflict")) return false;
  if (error) throw error;
  if (!data || data.length === 0) return false;

  if (scheduleError) {
    await recordRun(db, job, {
      startedAt: now,
      finishedAt: now,
      status: "failed",
      responseStatus: null,
      error: `schedule is not valid: ${scheduleError}`,
    });
    return false;
  }
  return true;
}

/**
 * Send one job's request and write its history row.
 *
 * Exported because "run it now" from the control panel is the same thing minus
 * the schedule: same URL construction, same login-wall detection, same record.
 * Sharing it is what keeps a manual run from succeeding in a way the scheduled
 * one would not.
 */
export async function executeAppCronJob(
  db: any,
  job: JobRow,
  ctx: { env?: NodeJS.ProcessEnv; doFetch?: typeof fetch; userId?: string },
): Promise<AppCronTickOutcome> {
  const claim = await claimEnvironment(db, job, null, null, ctx.userId);
  if (!claim) return { jobId: job.id, status: "failed", responseStatus: null, error: "无法确认定时任务的环境绑定。" };
  return executeJob(db, job, {
    env: ctx.env ?? process.env,
    doFetch: ctx.doFetch ?? fetch,
    // A manual run is one request in its own invocation — there is no tick to
    // share, so the job's own timeout is the whole budget.
    deadline: Date.now() + job.timeout_ms,
  }, claim === true ? undefined : claim);
}

async function executeJob(
  db: any,
  job: JobRow,
  ctx: { env: NodeJS.ProcessEnv; doFetch: typeof fetch; deadline: number },
  claim?: CronClaim,
): Promise<AppCronTickOutcome> {
  if (claim) job = { ...claim.job, claimId: claim.claimId };
  const startedAt = new Date();

  // The due time has already advanced. A failed binding read belongs to
  // this run, and must not abort the tick or expose database diagnostics.
  let base: string | null;
  let entryEnvironmentId: string | null;
  let app;
  try {
    const result = claim ? { data: claim.entry, error: null } : await readEntryRows(db, "id, slug, fc_status, app_code, function_naming_mode, uses_app_code_domain",
      q => q.eq("id", job.app_id).maybeSingle());
    if (result.error) throw result.error;
    app = result.data;
    if (app && ["uninstalling", "uninstall_failed", "uninstalled"].includes(app.fc_status)) {
      return finish(db, job, { startedAt, finishedAt: new Date(), status: "failed", responseStatus: null, error: "应用已下线，未执行定时任务。" });
    }
    if (app?.multi_environment_enabled_at && !claim) throw new Error("Missing claim");
    const binding = claim ? {environmentId: job.environment_id, environmentCode: app.code} : app ? entryBinding(app) : {};
    if (job.environment_id && job.environment_id !== binding.environmentId) throw new Error("Wrong job binding");
    entryEnvironmentId = binding.environmentId ?? null;
    base = app ? appCurrentPublicUrl({
      ...binding, functionNamingMode: app.function_naming_mode, id: app.id, slug: app.slug,
      appCode: app.app_code, usesAppCodeDomain: app.uses_app_code_domain,
    }, ctx.env) : null;
  } catch {
    return finish(db, job, {
      startedAt, finishedAt: new Date(), status: "failed", responseStatus: null,
      error: "无法确认应用环境，未执行定时任务。",
    });
  }
  if (!base) {
    return finish(db, job, {
      startedAt,
      finishedAt: new Date(),
      status: "failed",
      responseStatus: null,
      error: app
        ? "这个部署没有配置应用域名（APPS_PUBLIC_DOMAIN），定时任务没有可以请求的地址。"
        : "应用不存在",
    });
  }

  const url = `${base}${job.path.startsWith("/") ? job.path : `/${job.path}`}`;
  const method = job.method.toUpperCase();
  // A body on GET/HEAD is not a request undici will send, and asking for one is
  // a configuration mistake rather than something to fail on.
  const body = method === "GET" || method === "HEAD" ? undefined : (job.body ?? undefined);
  const headers = sanitizeCronHeaders(job.headers);
  let signingKey: string | null;
  try {
    signingKey = await loadAppCronSigningKey(db, job.app_id, ctx.env, entryEnvironmentId, !!claim);
    if (claim && !signingKey) throw new Error("Missing signing key");
    if (signingKey) {
      // Sign the URL-encoded path and query before binding the dispatch to it.
      for (const name of CRON_SIGNED_HEADER_NAMES) delete headers[name];
      const sent = new URL(url);
      Object.assign(headers, signedCronHeaders({
        key: signingKey, jobId: job.id, timestamp: Math.floor(Date.now() / 1000),
        nonce: newCronNonce(), method, path: sent.pathname + sent.search, body,
      }));
      if (claim) {
        // Never override a site's explicitly configured login policy.
        const scoped = claim.entry.initial_environment_id && claim.entry.initial_environment_id !== job.environment_id
          && claim.entry.auth_mode === "none";
        if (scoped) {
          // Consume at the gateway, where the serving binding is checked again.
          await prepareCronEntry(claim.claimId, job.app_id, job.environment_id!, sent, method, headers, body);
        } else {
          const { data, error } = await db.rpc("consume_environment_cron", {
            p_claim: claim.claimId, p_app: job.app_id, p_environment: job.environment_id, p_job: job.id,
          });
          if (error || data !== true) throw new Error("Invalid claim");
        }
      }
    }
  } catch {
    return finish(db, job, { startedAt, finishedAt: new Date(), status: "failed", responseStatus: null,
      error: "无法验证定时任务签名密钥，未发送请求。" });
  }
  const controller = new AbortController();
  // Bounded by whatever is LEFT of the tick, not just by the job's own setting.
  //
  // The deadline above only stops new jobs being claimed; a job already in
  // flight can outlive it by its full timeout. That is survivable on self-host,
  // where the sidecar's curl gives up but the container keeps writing the run
  // row — and fatal on Function Compute, which kills the invocation at the
  // function timeout with the row unwritten. The job would then show no history
  // at all for that minute, which reads as "never ran" rather than "timed out".
  //
  // A floor of one second so a tick that is already past its deadline still
  // gives the job a real attempt rather than aborting before the connection.
  const budgetMs = Math.max(1000, Math.min(job.timeout_ms, ctx.deadline - Date.now()));
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const res = await ctx.doFetch(url, {
      method,
      headers,
      body,
      // Manual, so the login wall's 302 is visible instead of being followed to
      // a login page that answers 200.
      redirect: "manual",
      signal: controller.signal,
    });

    const location = res.headers.get("location");
    if (loginWallRedirect(res.status, location, ctx.env)) {
      return finish(db, job, {
        startedAt,
        finishedAt: new Date(),
        status: "failed",
        responseStatus: res.status,
        error: LOGIN_WALL_ERROR,
      });
    }

    const ok = res.status >= 200 && res.status < 400;
    const reason = ok ? null : await appErrorSummary(res);
    return finish(db, job, {
      startedAt,
      finishedAt: new Date(),
      status: ok ? "success" : "failed",
      responseStatus: res.status,
      error: ok ? null : `应用返回 ${res.status}${reason ? `：${reason}` : ""}`,
    });
  } catch (e) {
    const aborted = e instanceof Error && e.name === "AbortError";
    return finish(db, job, {
      startedAt,
      finishedAt: new Date(),
      status: aborted ? "timeout" : "failed",
      responseStatus: null,
      error: aborted
        ? `超过 ${budgetMs}ms 没有响应`
        : e instanceof Error
          ? e.message
          : String(e),
    });
  } finally {
    clearTimeout(timer);
  }
}

/** How much of a failing response body is read to explain it. */
const ERROR_BODY_READ_LIMIT = 4096;
/** How much of that explanation is kept on the run row. */
const ERROR_SUMMARY_LIMIT = 200;

/**
 * What the app said about a failure, when it said it as JSON.
 *
 * "应用返回 503" alone told the operator nothing: the app had answered
 * `{"code":"SCHEDULE_CONFIG_MISSING","message":"定时任务凭据尚未配置"}`, which is
 * the whole diagnosis. Only a JSON body's `code` / `message` / `error` is taken —
 * an HTML error page is noise, and free text could be anything the app chose to
 * print. Never throws; an unreadable body is simply no summary.
 */
async function appErrorSummary(res: Response): Promise<string | null> {
  try {
    const type = res.headers.get("content-type") ?? "";
    if (!/\bjson\b/i.test(type) || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < ERROR_BODY_READ_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    const text = Buffer.concat(chunks).toString("utf8", 0, Math.min(size, ERROR_BODY_READ_LIMIT));
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    const nested = parsed.error && typeof parsed.error === "object" ? parsed.error : null;
    const code = pick(parsed.code) ?? pick(nested?.code);
    const message = pick(parsed.message) ?? pick(nested?.message) ?? pick(parsed.error);
    const summary = [code, message && message !== code ? message : null].filter(Boolean).join(" ");
    return summary ? summary.replace(/\s+/g, " ").slice(0, ERROR_SUMMARY_LIMIT) : null;
  } catch {
    return null;
  }
}

interface RunRecord {
  startedAt: Date;
  finishedAt: Date;
  status: CronRunStatus;
  responseStatus: number | null;
  error: string | null;
}

async function finish(db: any, job: JobRow, record: RunRecord): Promise<AppCronTickOutcome> {
  await recordRun(db, job, record);
  return {
    jobId: job.id,
    status: record.status,
    responseStatus: record.responseStatus,
    error: record.error,
  };
}

async function recordRun(db: any, job: JobRow, record: RunRecord): Promise<void> {
  const { error } = await db.from("app_cron_runs").insert({
    job_id: job.id,
    ...(job.environment_id && {environment_id: job.environment_id, claim_id: job.claimId}),
    app_id: job.app_id,
    started_at: record.startedAt.toISOString(),
    finished_at: record.finishedAt.toISOString(),
    status: record.status,
    response_status: record.responseStatus,
    duration_ms: record.finishedAt.getTime() - record.startedAt.getTime(),
    // Long stack traces and HTML error pages are not what a history row is
    // for, and an unbounded column is how one job's failure fills the table.
    error: record.error ? record.error.slice(0, 1000) : null,
  });
  if (error) throw error;
  await trimRuns(db, job.id);
}

/**
 * Keep the newest N rows for this job.
 *
 * A trim on write rather than a scheduled sweep: the sweep would need a
 * scheduler, and the only scheduler in this system is the thing being trimmed.
 * Failure is swallowed — a history row too many is not worth turning a
 * successful run into a failed tick.
 */
async function trimRuns(db: any, jobId: string): Promise<void> {
  try {
    const { data, error } = await db
      .from("app_cron_runs")
      .select("id")
      .eq("job_id", jobId)
      .order("started_at", { ascending: false })
      .range(RUNS_KEPT_PER_JOB, RUNS_KEPT_PER_JOB + 200);
    if (error || !data || data.length === 0) return;
    await db
      .from("app_cron_runs")
      .delete()
      .in("id", data.map((r: { id: string }) => r.id));
  } catch {
    // Retention is best effort.
  }
}
