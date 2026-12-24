import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { ApiError } from "../http-utils.js";

export type AppSqlOperationIdentity = { appId: string; callerUserId: string; operationId: string };

export const APP_SQL_PROFILE_LIMIT = 4;
const CANCEL_CONNECTIONS = 2;
const PROFILE_LOCK_NAMESPACE = 0x7463716c;
const CANCEL_CHANNEL = "teamclu_app_sql_cancel_v1";
const CANCEL_LOOKUP_MS = 850;
const CANCEL_ACK_MS = 850;
const CANCEL_ACK_SUFFIX = "_c";
const GENERATION = /^[A-Za-z0-9_-]{22}$/;
const OPERATION_TAG = /^([A-Za-z0-9_-]{22})(_c)?$/;
const PROOF = /^[A-Za-z0-9_-]{43}$/;

function busy() {
  return new ApiError(409, "app_sql_busy", "the SQL workbench is at capacity");
}

function unavailable() {
  return new ApiError(503, "app_sql_unavailable", "SQL workbench coordination is unavailable");
}

function cancelled() {
  return new ApiError(409, "query_cancelled", "the query was cancelled");
}

function operationPrefix(key: string, id: AppSqlOperationIdentity) {
  const tag = createHmac("sha256", key)
    .update(JSON.stringify([id.appId, id.callerUserId, id.operationId]))
    .digest("base64url").slice(0, 24);
  return `tcsql_${tag}_`;
}

function signCancellation(key: string, name: string) {
  return createHmac("sha256", key).update(`cancel-v1:${name}`).digest("base64url");
}

function connectControl(controlUrl: string, max: number) {
  const url = new URL(controlUrl);
  url.searchParams.delete("options");
  url.searchParams.set("application_name", "teamclu-app-sql-control");
  url.searchParams.set("statement_timeout", "1000");
  url.searchParams.set("idle_in_transaction_session_timeout", "15000");
  return postgres(url.href, {
    max,
    prepare: false,
    fetch_types: false,
    connect_timeout: 2,
    idle_timeout: 10,
    onnotice: () => {},
  });
}

type ActiveOperation = { cancel: () => void; proof: Buffer };
type Profile = {
  client: ReturnType<typeof connectControl>;
  listener?: ReturnType<typeof connectControl>;
  listening?: Promise<void>;
  active: Map<string, ActiveOperation>;
  running: number;
  cancelling: number;
};

function receiveCancellation(profile: Profile, message: string) {
  const [generation, signature, extra] = message.split(":");
  if (extra !== undefined || !GENERATION.test(generation) || !PROOF.test(signature)) return;
  const operation = profile.active.get(generation);
  if (operation && timingSafeEqual(operation.proof, Buffer.from(signature, "ascii"))) {
    operation.cancel();
  }
}

async function lookupOperationTag(profile: Profile, prefix: string) {
  const [active] = await profile.client<{ name: string }[]>`
    select application_name as name
      from pg_catalog.pg_stat_activity
     where datname = pg_catalog.current_database() and usename = session_user
       and backend_type = 'client backend'
       and pg_catalog.starts_with(application_name, ${prefix})
     limit 1`;
  return active?.name;
}

async function findOperation(profile: Profile, prefix: string) {
  const deadline = performance.now() + CANCEL_LOOKUP_MS;
  // The cancel request may arrive before the operation advertises readiness.
  do {
    const tag = await lookupOperationTag(profile, prefix);
    const operation = tag && OPERATION_TAG.exec(tag.slice(prefix.length));
    if (operation) return { generation: operation[1], acknowledged: Boolean(operation[2]) };
    await sleep(50);
  } while (performance.now() < deadline);
  throw new ApiError(404, "operation_not_running", "the operation is not running");
}

function ensureListener(profile: Profile, controlUrl: string): Promise<void> {
  if (!profile.listening) {
    const listener = connectControl(controlUrl, 1);
    profile.listener = listener;
    profile.listening = listener.listen(CANCEL_CHANNEL, (message) => receiveCancellation(profile, message))
      .then(() => undefined)
      .catch(async (error) => {
        await listener.end({ timeout: 0 });
        profile.listener = undefined;
        profile.listening = undefined;
        throw error;
      });
  }
  return profile.listening;
}

/** A Cloud API replica's local connections and cancellation handlers. Locks
 * and operation discovery are shared by every replica using this control DB. */
export function makeAppSqlCoordinator() {
  const profiles = new Map<string, Profile>();

  function profileFor(url: string, key: string) {
    if (Buffer.byteLength(key) < 32) throw unavailable();
    const saved = profiles.get(url);
    if (saved) return saved;
    try {
      const client = connectControl(url, APP_SQL_PROFILE_LIMIT + CANCEL_CONNECTIONS);
      const profile = { client, active: new Map<string, ActiveOperation>(), running: 0, cancelling: 0 };
      profiles.set(url, profile);
      return profile;
    } catch {
      throw unavailable();
    }
  }

  async function withAppSqlOperation<T>(
    controlUrl: string,
    key: string,
    identity: AppSqlOperationIdentity,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const profile = profileFor(controlUrl, key);
    if (profile.running >= APP_SQL_PROFILE_LIMIT) throw busy();
    profile.running++;
    const controller = new AbortController();
    const generation = randomBytes(16).toString("base64url");
    const name = operationPrefix(key, identity) + generation;
    const appLock = createHash("sha256").update(`teamclu-app-sql:${identity.appId}`).digest().readBigInt64BE().toString();
    let task: Promise<T> | undefined;
    try {
      await ensureListener(profile, controlUrl);
      const result = await profile.client.begin("read only", async (tx) => {
        const [app] = await tx<{ tracking: boolean; locked: boolean }[]>`
          select pg_catalog.current_setting('track_activities') = 'on' as tracking,
                 pg_catalog.pg_try_advisory_xact_lock(${appLock}::bigint) as locked`;
        if (!app.tracking) throw unavailable();
        if (!app.locked) throw busy();
        // Retry each slot individually. SELECT with a LIMIT can evaluate a
        // lock-taking function more than once, keeping unwanted locks held.
        let admitted = false;
        for (let slot = 0; !admitted && slot < APP_SQL_PROFILE_LIMIT; slot++) {
          const [limit] = await tx<{ locked: boolean }[]>`
            select pg_catalog.pg_try_advisory_xact_lock(${PROFILE_LOCK_NAMESPACE}::int, ${slot}::int) as locked`;
          admitted = limit.locked;
        }
        if (!admitted) throw busy();
        let acknowledgement: Promise<unknown> | undefined;
        profile.active.set(generation, {
          proof: Buffer.from(signCancellation(key, name), "ascii"),
          cancel: () => {
            if (controller.signal.aborted) return;
            controller.abort(cancelled());
            // Publish the acknowledgement on the lease transaction. Its tag
            // resets automatically when the executor has finished cleaning up.
            acknowledgement = tx`select pg_catalog.set_config('application_name', ${name + CANCEL_ACK_SUFFIX}, true)`
              .catch(() => {});
          },
        });
        try {
          // Advertise readiness only after admission and LISTEN are complete.
          await tx`select pg_catalog.set_config('application_name', ${name}, true)`;
          task = Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return run(controller.signal);
          });
          const value = await task;
          controller.signal.throwIfAborted();
          return { value };
        } finally {
          profile.active.delete(generation);
          await acknowledgement;
        }
      });
      return result.value;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof ApiError) throw error;
      // A broken lease connection invalidates the slot. Stop its executor
      // promptly and let it finish cancellation/cleanup before returning.
      const failure = unavailable();
      controller.abort(failure);
      await task?.catch(() => {});
      throw failure;
    } finally {
      profile.active.delete(generation);
      profile.running--;
    }
  }

  async function cancelAppSqlOperation(controlUrl: string, key: string, identity: AppSqlOperationIdentity): Promise<void> {
    const profile = profileFor(controlUrl, key);
    if (profile.cancelling >= CANCEL_CONNECTIONS) throw busy();
    profile.cancelling++;
    try {
      const prefix = operationPrefix(key, identity);
      const { generation, acknowledged } = await findOperation(profile, prefix);
      if (acknowledged) return;
      const name = prefix + generation;
      const notification = `${generation}:${signCancellation(key, name)}`;
      const deadline = performance.now() + CANCEL_ACK_MS;
      // NOTIFY delivery is best effort during a LISTEN reconnect. Retry only
      // the original generation until its holder acknowledges or ends.
      do {
        await profile.client.notify(CANCEL_CHANNEL, notification);
        await sleep(100);
        const tag = await lookupOperationTag(profile, name);
        if (!tag || tag === name + CANCEL_ACK_SUFFIX) return;
      } while (performance.now() < deadline);
      throw unavailable();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw unavailable();
    } finally {
      profile.cancelling--;
    }
  }

  async function close() {
    const active = [...profiles.values()];
    profiles.clear();
    await Promise.all(active.flatMap((profile) => [
      profile.client.end({ timeout: 0 }),
      profile.listener?.end({ timeout: 0 }),
    ]));
  }

  return { withAppSqlOperation, cancelAppSqlOperation, close };
}

export const { withAppSqlOperation, cancelAppSqlOperation } = makeAppSqlCoordinator();
