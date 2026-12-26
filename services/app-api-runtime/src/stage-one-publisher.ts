import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLoopbackKongAdmin } from './kong-admin.js';
import {
  prepareKongSnapshot, publishApprovedKongSnapshot, withdrawManagedKongRoutes,
  type ApprovedKongSnapshot,
} from './kong-publisher.js';
import { LocalPublicationFence, UnknownAdminWrite } from './publication-fence.js';
import { readBoundedPublisherConfig, readPublisherConfig, type PublisherConfig } from './publisher-config.js';
import {
  createPublisherFeed, FeedError, type PublicationError, type PublicationWindow, type PublisherFeed, type PublisherJob,
} from './publisher-feed.js';
import { assertSigningProjection, SigningProjectionUnavailable } from './signing-projection.js';

const DEFINITE_ADMIN_REJECTION = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429]);
const isStale = (error: unknown) => error instanceof FeedError && error.stale;

function trackedAdminFetch(fence: LocalPublicationFence, fetcher: typeof fetch, window?: PublicationWindow): typeof fetch {
  return async (input, init) => {
    window?.assertOpen();
    fence.requireCertain();
    const mutation = !!init?.method && init.method !== 'GET';
    if (window) {
      const signal = init?.signal ? AbortSignal.any([init.signal, window.signal]) : window.signal;
      signal.throwIfAborted();
      init = { ...init, signal };
    }
    let response: Response;
    try {
      response = await fetcher(input, init);
    } catch (error) {
      if (mutation) fence.markUncertain();
      throw error;
    }
    if (mutation && (response.redirected || (!response.ok && !DEFINITE_ADMIN_REJECTION.has(response.status)))) {
      void response.body?.cancel().catch(() => {});
      fence.markUncertain();
    }
    return response;
  };
}

type PublicationResult = { snapshotHash: string } | { errorCode: PublicationError };
type BoundedPublication = 'grant' | 'revoke';

function assertBoundedSnapshot(snapshot: ApprovedKongSnapshot, publication: BoundedPublication): void {
  const { routes, callers } = snapshot;
  if (publication === 'revoke') {
    if (routes.length !== 0 || callers.length !== 0) throw Error();
    return;
  }
  if (routes.length !== 1 || callers.length !== 1 ||
      routes[0].callerAppIds.length !== 1 || routes[0].callerAppIds[0] !== callers[0].appId) throw Error();
}

async function publishJob(
  job: PublisherJob,
  config: PublisherConfig,
  feed: PublisherFeed,
  fence: LocalPublicationFence,
  adminFetch: typeof fetch,
  boundedPublication?: BoundedPublication,
): Promise<PublicationResult> {
  let superseded: FeedError | undefined;
  const assertCurrent = async () => {
    fence.requireCertain();
    if (superseded) throw superseded;
    try {
      await feed.renew(job);
    } catch (error) {
      if (error instanceof FeedError && error.stale) superseded = error;
      throw error;
    }
  };
  const makeAdmin = () => createLoopbackKongAdmin(job.environmentId, assertCurrent, adminFetch, undefined, { updatePluginsInPlace: true });
  const failJob = async (reason: PublicationError) => {
    fence.requireCertain();
    try {
      await withdrawManagedKongRoutes(makeAdmin(), assertCurrent);
    } catch (error) {
      fence.requireCertain();
      if (isStale(error)) throw error;
      reason = 'PUBLISH_FAILED';
    }
    await assertCurrent();
    await feed.finish(job, { success: false, errorCode: reason });
    return { errorCode: reason };
  };

  let privateInput: Awaited<ReturnType<PublisherFeed['snapshot']>>, snapshot: ApprovedKongSnapshot;
  try {
    privateInput = await feed.snapshot(job);
    snapshot = privateInput.snapshot as ApprovedKongSnapshot;
    if (snapshot?.environmentId !== job.environmentId || snapshot.generation !== job.generation) throw Error();
    prepareKongSnapshot(snapshot);
    if (boundedPublication) assertBoundedSnapshot(snapshot, boundedPublication);
  } catch (error) {
    if (isStale(error)) throw error;
    return failJob('SNAPSHOT_UNAVAILABLE');
  }

  const checkProjection = () => assertSigningProjection(snapshot, privateInput.signingKeys, config.signingKeyDirectory);
  try { await checkProjection(); }
  catch { return failJob('SIGNING_KEY_UNAVAILABLE'); }

  // This conditional pin is authoritative, even if a locally prepared snapshot hashes correctly.
  try { await feed.prepare(job, snapshot.snapshotHash); }
  catch (error) {
    if (isStale(error)) throw error;
    return failJob('SNAPSHOT_UNAVAILABLE');
  }

  try {
    await publishApprovedKongSnapshot(snapshot, makeAdmin, {
      async withExclusivePublication(environmentId, generation, run) {
        fence.requireCertain();
        if (environmentId !== job.environmentId || generation !== job.generation) throw Error();
        return run(assertCurrent);
      },
    }, { retainInactiveEntities: true, beforeOpeningRoutes: checkProjection });
  } catch (error) {
    fence.requireCertain();
    if (isStale(error)) throw error;
    return failJob(error instanceof SigningProjectionUnavailable ? 'SIGNING_KEY_UNAVAILABLE' : 'PUBLISH_FAILED');
  }

  // From here, ACK may have committed even if the response is lost. No cleanup or failure ACK.
  await feed.finish(job, { success: true, snapshotHash: snapshot.snapshotHash });
  return { snapshotHash: snapshot.snapshotHash };
}

interface PublisherOptions {
  signal: AbortSignal;
  controlPlaneFetch?: typeof fetch;
  adminFetch?: typeof fetch;
  log?: (message: string) => void;
}

export async function runPublisher(env: NodeJS.ProcessEnv, options: PublisherOptions): Promise<void> {
  const config = readPublisherConfig(env);
  if (!config || options.signal.aborted) return;
  await withPublisher(config, randomUUID(), options, async (feed, fence, adminFetch) => {
    let failures = 0;
    while (!options.signal.aborted) {
      let failed = false;
      try {
        const job = await feed.claim();
        if (job) {
          const result = await publishJob(job, config, feed, fence, adminFetch);
          if ('errorCode' in result) {
            options.log?.(`Stage 1 publisher job failed (${result.errorCode})`);
            failed = true;
          }
        }
      } catch (error) {
        fence.requireCertain();
        if (!isStale(error)) {
          options.log?.('Stage 1 publisher operation unavailable');
          failed = true;
        }
      }
      failures = failed ? Math.min(failures + 1, 4) : 0;
      // Signal stops the next claim. Work already started drains before fence release.
      await delay(1000 * 2 ** failures, undefined, { signal: options.signal }).catch(() => {});
    }
  });
}

async function withPublisher(
  config: PublisherConfig,
  instance: string,
  options: Pick<PublisherOptions, 'controlPlaneFetch' | 'adminFetch'>,
  run: (feed: PublisherFeed, fence: LocalPublicationFence, adminFetch: typeof fetch) => Promise<void>,
  window?: PublicationWindow,
): Promise<void> {
  const fence = await LocalPublicationFence.acquire(config.stateDirectory, config.environmentId, instance);
  try {
    const feed = createPublisherFeed(config, instance, options.controlPlaneFetch ?? fetch, window);
    const adminFetch = trackedAdminFetch(fence, options.adminFetch ?? fetch, window);
    await run(feed, fence, adminFetch);
  } finally { await fence.release(); }
}

type BoundedRejection = PublicationError | 'DEADLINE_EXCEEDED' | 'STOP_REQUESTED' |
  'UNEXPECTED_GENERATION' | 'STALE_PUBLICATION';

class BoundedPublisherRejection extends Error {
  constructor(readonly code: BoundedRejection) { super(code); }
}

type BoundedPublisherEvent =
  | { event: 'started'; deadline: string; generations: number[] }
  | { event: 'claimed'; generation: number; jobId: string }
  | { event: 'receipt'; generation: number; jobId: string; snapshotHash: string }
  | { event: 'rejected'; generation?: number; code: BoundedRejection | 'ADMIN_OUTCOME_UNKNOWN' | 'OPERATION_UNAVAILABLE' };

type BoundedPublisherOptions = Omit<PublisherOptions, 'log'> & {
  log?: (entry: (BoundedPublisherEvent & { environmentId: string; runId: string }) |
    { event: 'rejected'; code: 'INVALID_CONFIGURATION' }) => void;
};

export async function runBoundedPublisher(env: NodeJS.ProcessEnv, args: string[], options: BoundedPublisherOptions): Promise<void> {
  let plan: ReturnType<typeof readBoundedPublisherConfig>;
  try {
    plan = readBoundedPublisherConfig(env, args);
  } catch (error) {
    options.log?.({ event: 'rejected', code: 'INVALID_CONFIGURATION' });
    throw error;
  }

  const { config, runId, deadline, deadlineMs, generations } = plan;
  let generation: number | undefined;
  const log = (event: BoundedPublisherEvent) =>
    options.log?.({ ...event, environmentId: config.environmentId, runId });
  const expires = new AbortController();
  const signal = AbortSignal.any([expires.signal, options.signal]);
  const timer = setTimeout(() => expires.abort(), Math.max(0, deadlineMs - Date.now()));
  const closed = () => {
    if (expires.signal.aborted || Date.now() >= deadlineMs) return new BoundedPublisherRejection('DEADLINE_EXCEEDED');
    if (options.signal.aborted) return new BoundedPublisherRejection('STOP_REQUESTED');
  };
  const window: PublicationWindow = {
    signal,
    assertOpen() {
      const rejection = closed();
      if (rejection) throw rejection;
    },
  };
  try {
    window.assertOpen();
    await withPublisher(config, runId, options, async (feed, fence, adminFetch) => {
      window.assertOpen();
      log({ event: 'started', deadline, generations });
      for (const expected of generations) {
        generation = expected;
        let job: PublisherJob | null = null;
        while (job === null) {
          window.assertOpen();
          try {
            job = await feed.claim();
          } catch (error) {
            if (!(error instanceof FeedError && error.retryable)) throw error;
          }
          if (job === null) await delay(1000, undefined, { signal });
        }
        if (job.generation !== expected) throw new BoundedPublisherRejection('UNEXPECTED_GENERATION');
        log({ event: 'claimed', generation: expected, jobId: job.id });
        const result = await publishJob(job, config, feed, fence, adminFetch, expected === generations[0] ? 'grant' : 'revoke');
        if ('errorCode' in result) throw new BoundedPublisherRejection(result.errorCode);
        log({ event: 'receipt', generation: expected, jobId: job.id, snapshotHash: result.snapshotHash });
      }
    }, window);
  } catch (error) {
    const rejection = error instanceof UnknownAdminWrite ? error :
      closed() ?? (isStale(error) ? new BoundedPublisherRejection('STALE_PUBLICATION') : error);
    const code = rejection instanceof UnknownAdminWrite ? 'ADMIN_OUTCOME_UNKNOWN' :
      rejection instanceof BoundedPublisherRejection ? rejection.code : 'OPERATION_UNAVAILABLE';
    log({ event: 'rejected', generation, code });
    throw rejection;
  } finally { clearTimeout(timer); }
}
