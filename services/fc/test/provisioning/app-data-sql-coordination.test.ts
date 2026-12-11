import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import {
  APP_SQL_PROFILE_LIMIT,
  makeAppSqlCoordinator,
  type AppSqlOperationIdentity,
} from "../../src/lib/provisioning/app-data-sql-coordination.js";

// Point only at a disposable PostgreSQL instance. This suite exercises actual
// advisory locks and LISTEN/NOTIFY across independent connection pools.
const url = process.env.TEAMCLU_APP_SQL_TEST_URL;
const key = "test-control-secret-for-a-disposable-postgres";
const options = { skip: !url && "requires TEAMCLU_APP_SQL_TEST_URL", timeout: 12_000 };

function identity(): AppSqlOperationIdentity {
  return { appId: randomUUID(), callerUserId: randomUUID(), operationId: randomUUID() };
}

function replicas(t: TestContext) {
  const owner = makeAppSqlCoordinator();
  const other = makeAppSqlCoordinator();
  t.after(() => Promise.all([owner.close(), other.close()]));
  return { owner, other };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function hold(t: TestContext, coordinator: ReturnType<typeof makeAppSqlCoordinator>, id: AppSqlOperationIdentity) {
  const entered = deferred();
  const stopped = deferred();
  const release = deferred();
  const done = coordinator.withAppSqlOperation(url!, key, id, async (signal) => {
    entered.resolve();
    const stoppedBySignal = () => stopped.resolve();
    signal.addEventListener("abort", stoppedBySignal, { once: true });
    try {
      await release.promise;
      return "finished";
    } finally {
      signal.removeEventListener("abort", stoppedBySignal);
    }
  });
  void done.catch((error) => entered.reject(error));
  t.after(() => release.resolve());
  return { entered: entered.promise, stopped: stopped.promise, release: release.resolve, done };
}

function hasCode(code: string) {
  return (error: unknown) => (error as { code?: string })?.code === code;
}

function controlName(id: AppSqlOperationIdentity) {
  const tag = createHmac("sha256", key).update(JSON.stringify([id.appId, id.callerUserId, id.operationId]))
    .digest("base64url").slice(0, 24);
  return `tcsql_${tag}_${randomBytes(16).toString("base64url")}`;
}

test("coordinator rejects an absent signing key before attempting to connect", async (t) => {
  const { owner } = replicas(t);
  await assert.rejects(owner.withAppSqlOperation("postgres://unused", "", identity(), async () => {
    assert.fail("operation must never enter");
  }), hasCode("app_sql_unavailable"));
});

test("same app is serialized across replicas until the running operation has cleaned up", options, async (t) => {
  const { owner, other } = replicas(t);
  const id = identity();
  const active = hold(t, owner, id);
  await active.entered;
  try {
    const queued = { ...identity(), appId: id.appId };
    await assert.rejects(other.withAppSqlOperation(url!, key, queued, async () => {
      assert.fail("second operation must never enter");
    }), hasCode("app_sql_busy"));
  } finally {
    active.release();
  }
  assert.equal(await active.done, "finished");
  assert.equal(await other.withAppSqlOperation(url!, key, id, async () => "ready"), "ready");
});

test("profile cap is enforced across replicas for different apps", options, async (t) => {
  const { owner, other } = replicas(t);
  const active = Array.from({ length: APP_SQL_PROFILE_LIMIT }, () => hold(t, owner, identity()));
  try {
    await Promise.all(active.map(({ entered }) => entered));
    await assert.rejects(other.withAppSqlOperation(url!, key, identity(), async () => {
      assert.fail("operation above the shared cap must never enter");
    }), hasCode("app_sql_busy"));
  } finally {
    active.forEach(({ release }) => release());
  }
  await Promise.all(active.map(({ done }) => done));
});

test("cancellation is bound to the exact app, caller and operation across replicas", options, async (t) => {
  const { owner, other } = replicas(t);
  const id = identity();
  const active = hold(t, owner, id);
  const unrelated = hold(t, other, identity());
  try {
    await Promise.all([active.entered, unrelated.entered]);
    const wrongCaller = { ...id, callerUserId: randomUUID() };
    const wrongApp = { ...id, appId: randomUUID() };
    await Promise.all([wrongCaller, wrongApp].map((wrong) =>
      assert.rejects(other.cancelAppSqlOperation(url!, key, wrong), hasCode("operation_not_running"))));
    assert.equal(await Promise.race([active.stopped.then(() => "aborted"), sleep(25, "active")]), "active");
    await other.cancelAppSqlOperation(url!, key, id);
    assert.equal(await Promise.race([active.stopped.then(() => "aborted"), sleep(2_000, "active")]), "aborted");

    // Cancellation does not return the admission slot until the executor unwinds.
    await assert.rejects(other.withAppSqlOperation(url!, key, id, async () => {}), hasCode("app_sql_busy"));
    assert.equal(await Promise.race([unrelated.stopped.then(() => "aborted"), sleep(25, "active")]), "active");
  } finally {
    active.release();
    unrelated.release();
  }
  await assert.rejects(active.done, hasCode("query_cancelled"));
  assert.equal(await unrelated.done, "finished");
  await assert.rejects(other.cancelAppSqlOperation(url!, key, id), hasCode("operation_not_running"));
});

test("cancellation arriving just before admission can reach the new holder", options, async (t) => {
  const { owner, other } = replicas(t);
  const id = identity();
  const cancelled = other.cancelAppSqlOperation(url!, key, id);
  void cancelled.catch(() => {});
  await sleep(100);
  const done = owner.withAppSqlOperation(url!, key, id, async (signal) => {
    await sleep(4_000, undefined, { signal });
    return "finished";
  });
  const stopped = assert.rejects(done, hasCode("query_cancelled"));
  await cancelled;
  await stopped;
});

test("cancellation retries after a missed notice and waits for database acknowledgement", options, async (t) => {
  const { other } = replicas(t);
  const id = identity();
  const name = controlName(id);
  const holder = postgres(url!, { max: 1 });
  const notifier = postgres(url!, { max: 1 });
  t.after(() => Promise.all([holder.end({ timeout: 0 }), notifier.end({ timeout: 0 })]));
  const admitted = deferred();
  const release = deferred();
  let notifications = 0;
  const holding = holder.begin("read only", async (tx) => {
    const subscription = await notifier.listen("teamclu_app_sql_cancel_v1", () => {
      if (++notifications !== 2) return;
      void tx`select pg_catalog.set_config('application_name', ${name + "_c"}, true)`.catch(admitted.reject);
    });
    try {
      await tx`select pg_catalog.set_config('application_name', ${name}, true)`;
      admitted.resolve();
      await release.promise;
    } finally {
      await subscription.unlisten();
    }
  });
  void holding.catch(admitted.reject);
  try {
    await admitted.promise;
    await other.cancelAppSqlOperation(url!, key, id);
    assert.ok(notifications >= 2, "cancellation must outlast the first missed notification");
  } finally {
    release.resolve();
    await holding;
  }
});

test("an active holder that does not acknowledge cancellation returns a retryable error", options, async (t) => {
  const { other } = replicas(t);
  const id = identity();
  const name = controlName(id);
  const holder = postgres(url!, { max: 1 });
  t.after(() => holder.end({ timeout: 0 }));
  await holder.begin("read only", async (tx) => {
    await tx`select pg_catalog.set_config('application_name', ${name}, true)`;
    await assert.rejects(other.cancelAppSqlOperation(url!, key, id), hasCode("app_sql_unavailable"));
  });
});

test("control configuration without activity tracking fails closed", options, async (t) => {
  const { owner } = replicas(t);
  const untracked = new URL(url!);
  untracked.searchParams.set("track_activities", "off");
  await assert.rejects(owner.withAppSqlOperation(untracked.href, key, identity(), async () => {
    assert.fail("operation must never enter");
  }), hasCode("app_sql_unavailable"));
});

test("a cross-replica request interrupts an actual postgres.js statement", options, async (t) => {
  const { owner, other } = replicas(t);
  const id = identity();
  const name = `teamclu-test-${id.operationId}`;
  const client = postgres(url!, { max: 1, connection: { application_name: name } });
  const observer = postgres(url!, { max: 1 });
  t.after(() => Promise.all([client.end({ timeout: 0 }), observer.end({ timeout: 0 })]));
  let postgresCode: string | undefined;
  const done = owner.withAppSqlOperation(url!, key, id, async (signal) => {
    const query = client`select pg_catalog.pg_sleep(5)`.execute();
    const cancelQuery = () => { query.cancel(); };
    signal.addEventListener("abort", cancelQuery, { once: true });
    try {
      await query;
    } catch (error) {
      postgresCode = (error as { code?: string }).code;
    } finally {
      signal.removeEventListener("abort", cancelQuery);
    }
  });
  const stopped = assert.rejects(done, hasCode("query_cancelled"));
  const deadline = performance.now() + 2_000;
  for (;;) {
    const [active] = await observer<{ ready: boolean }[]>`
      select exists (select 1 from pg_catalog.pg_stat_activity
       where application_name = ${name} and wait_event = 'PgSleep') as ready`;
    if (active.ready) break;
    assert.ok(performance.now() < deadline, "the SQL statement must actually be running before cancellation");
    await sleep(10);
  }
  await other.cancelAppSqlOperation(url!, key, id);
  await stopped;
  assert.equal(postgresCode, "57014");
  assert.equal((await client<{ ok: boolean }[]>`select true as ok`)[0].ok, true);
});
