import { serve } from '@hono/node-server';
import { createBoundedPublisherControlPlane } from './lib/app-api/bounded-publisher-control-plane.js';
import { openBoundedPublisherDatabase } from './lib/app-api/bounded-publisher-postgres.js';

function integer(value: string) {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) throw Error();
  return parsed;
}

async function main(args: string[], env: NodeJS.ProcessEnv) {
  if (args.length !== 8) throw Error();
  const [portArg, environmentId, runId, cutoff, first, second, callerAppId, targetAppId] = args;
  const port = integer(portArg);
  if (port > 65535 || env.APP_API_RUNTIME_QA_ENVIRONMENT_ID !== environmentId) throw Error();
  const scope = { environmentId, runId, cutoff, callerAppId, targetAppId, generations: [integer(first), integer(second)],
    method: 'GET', path: '/internal/api/v1/stage-one-qa' } as const;
  const privateEnv = {
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'true',
    APP_API_GATEWAY_ENVIRONMENT_ID: environmentId,
    APP_API_RUNTIME_SERVICE_ID: env.APP_API_RUNTIME_QA_SERVICE_ID,
    APP_API_RUNTIME_SERVICE_TOKEN: env.APP_API_RUNTIME_QA_SERVICE_TOKEN,
    APP_API_STAGE_ONE_PUBLISHER_INVENTORY: env.APP_API_RUNTIME_QA_PUBLISHER_INVENTORY,
    APP_SECRETS_ENCRYPTION_KEY: env.APP_API_RUNTIME_QA_SECRETS_ENCRYPTION_KEY,
  };
  let database: Awaited<ReturnType<typeof openBoundedPublisherDatabase>>;
  const app = createBoundedPublisherControlPlane({ env: privateEnv, scope, createRpc: () => database.rpc });
  database = await openBoundedPublisherDatabase(env.APP_API_RUNTIME_QA_DATABASE_URL, scope);

  try {
    await new Promise<void>((resolve, reject) => {
      const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const shutdown = () => {
        if (drainTimer) return;
        drainTimer = setTimeout(() => {
          if ('closeAllConnections' in server) server.closeAllConnections();
        }, 2000);
        server.close();
      };
      const cutoffTimer = setTimeout(shutdown, Math.max(0, Date.parse(cutoff) - Date.now()));
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      const cleanup = () => {
        clearTimeout(cutoffTimer);
        clearTimeout(drainTimer);
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
      };
      server.once('close', () => {
        cleanup();
        resolve();
      });
      server.once('error', error => {
        cleanup();
        reject(error);
      });
    });
  } finally {
    await database.close();
  }
}

try {
  await main(process.argv.slice(2), process.env);
} catch {
  console.error('Bounded Stage 1 publisher listener unavailable');
  process.exitCode = 1;
}
