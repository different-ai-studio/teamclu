import { readFile } from 'node:fs/promises';
import { prepareKongSnapshot, type ApprovedKongSnapshot } from './kong-publisher.js';
import { UnknownAdminWrite } from './publication-fence.js';
import { runPublisher } from './stage-one-publisher.js';

async function validate(): Promise<void> {
  if (process.argv.length !== 4) throw Error();
  const data = await readFile(process.argv[3]);
  if (data.byteLength > 10 * 1024 * 1024) throw Error();
  const snapshot = JSON.parse(data.toString('utf8')) as ApprovedKongSnapshot;
  const prepared = prepareKongSnapshot(snapshot);
  console.log(JSON.stringify({
    environmentId: snapshot.environmentId, generation: snapshot.generation, snapshotHash: snapshot.snapshotHash,
    routeCount: prepared.specs.length, callerCount: prepared.callers.length,
  }));
}

async function publish(): Promise<void> {
  if (process.argv.length !== 3) throw Error();
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  try {
    await runPublisher(process.env, { signal: stop.signal, log: message => console.error(message) });
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

switch (process.argv[2]) {
  case 'publish':
    await publish().catch(error => {
      if (error instanceof UnknownAdminWrite) console.error(error.message);
      else console.error('Stage 1 publisher could not start or release its fence; inspect trusted configuration and state');
      process.exitCode = 1;
    });
    break;
  case 'validate':
    await validate().catch(() => {
      console.error('Stage 1 snapshot validation failed. Usage: node dist/main.js validate <snapshot.json>');
      process.exitCode = 1;
    });
    break;
  default:
    console.error('Usage: node dist/main.js validate <snapshot.json> or node dist/main.js publish');
    process.exitCode = 1;
}
