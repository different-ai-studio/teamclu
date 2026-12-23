import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createLoopbackKongAdmin } from './kong-admin.js';
import {
  prepareKongSnapshot, publishApprovedKongSnapshot, withdrawManagedKongRoutes,
  type ApprovedKongSnapshot,
} from './kong-publisher.js';
import { LocalPublicationFence } from './publication-fence.js';
import { readPublisherConfig, type PublisherConfig } from './publisher-config.js';
import { createPublisherFeed, FeedError, type PublicationError, type PublisherFeed, type PublisherJob } from './publisher-feed.js';
import { assertSigningProjection, SigningProjectionUnavailable } from './signing-projection.js';

const DEFINITE_ADMIN_REJECTION = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429]);
const isStale = (error: unknown) => error instanceof FeedError && error.stale;

function trackedAdminFetch(fence: LocalPublicationFence, fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    fence.requireCertain();
    const mutation = !!init?.method && init.method !== 'GET';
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

async function publishJob(
  job: PublisherJob,
  config: PublisherConfig,
  feed: PublisherFeed,
  fence: LocalPublicationFence,
  adminFetch: typeof fetch,
): Promise<PublicationError | null> {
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
    return reason;
  };

  let privateInput: Awaited<ReturnType<PublisherFeed['snapshot']>>, snapshot: ApprovedKongSnapshot;
  try {
    privateInput = await feed.snapshot(job);
    snapshot = privateInput.snapshot as ApprovedKongSnapshot;
    if (snapshot?.environmentId !== job.environmentId || snapshot.generation !== job.generation) throw Error();
    prepareKongSnapshot(snapshot);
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
  return null;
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
  const instance = randomUUID();
  const fence = await LocalPublicationFence.acquire(config.stateDirectory, config.environmentId, instance);
  try {
    const feed = createPublisherFeed(config, instance, options.controlPlaneFetch ?? fetch);
    const adminFetch = trackedAdminFetch(fence, options.adminFetch ?? fetch);
    let failures = 0;
    while (!options.signal.aborted) {
      let failed = false;
      try {
        const job = await feed.claim();
        if (job) {
          const reason = await publishJob(job, config, feed, fence, adminFetch);
          if (reason) {
            options.log?.(`Stage 1 publisher job failed (${reason})`);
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
  } finally { await fence.release(); }
}
