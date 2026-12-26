import { runBoundedPublisher } from './stage-one-publisher.js';

const stop = new AbortController();
const shutdown = () => stop.abort();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
try {
  await runBoundedPublisher(process.env, process.argv.slice(2), {
    signal: stop.signal,
    log(entry) {
      const message = JSON.stringify(entry);
      if (entry.event === 'rejected') console.error(message);
      else console.log(message);
    },
  });
} catch {
  process.exitCode = 1;
} finally {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
}
