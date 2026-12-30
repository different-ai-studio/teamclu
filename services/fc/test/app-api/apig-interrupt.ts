import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readApigConfig, runApigOnce } from '../../src/lib/app-api/apig-controller.js';
import type { ApigCall } from '../../src/lib/app-api/apig-client.js';
import type { ServiceRpc } from '../../src/lib/app-api/runtime-types.js';

type Request = { args: Parameters<ServiceRpc> } | { request: Parameters<ApigCall>[0] };

// Keep both external systems in the parent. Kill the publisher after persistence
// but before delivering the response, so no catch/finally can repair its lease.
export async function interruptGrant(rpc: ServiceRpc, call: ApigCall, env: NodeJS.ProcessEnv) {
  const child = fork(new URL(import.meta.url), [], {
    cwd: new URL('../../', import.meta.url), env, execArgv: ['--import', 'tsx'], timeout: 30_000,
  });
  let interrupted = false;
  child.on('message', async (msg: Request) => {
    try {
      const data = 'args' in msg ? await rpc(...msg.args) : await call(msg.request);
      if ('request' in msg && msg.request.action === 'CreateConsumerAuthorizationRules') {
        interrupted = true;
        child.kill('SIGKILL');
      } else child.send({ data });
    } catch {
      child.kill('SIGKILL');
    }
  });
  const [, signal] = await once(child, 'exit');
  assert.equal(signal, 'SIGKILL');
  assert.ok(interrupted);
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const send = async (msg: Request) => {
    const reply = once(process, 'message');
    process.send!(msg);
    return (await reply)[0].data;
  };
  await runApigOnce({ owner: randomUUID(), config: readApigConfig(process.env),
    rpc: (...args) => send({ args }), call: request => send({ request }) });
}
