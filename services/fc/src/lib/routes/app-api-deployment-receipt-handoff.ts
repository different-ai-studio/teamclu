import { createPrivateKey } from 'node:crypto';
import type { Hono } from 'hono';
import {
  createDeploymentReceiptHandoff, type DeploymentReceiptHandoffScope,
} from '../app-api/deployment-receipt-handoff.js';
import {
  DeploymentReceiptEvidenceMismatch, readDeploymentReceiptHandoff, type DeploymentReceiptHandoffSources,
} from '../supabase-repo/app-api-deployment-receipt-handoff.js';

const BASE = '/internal/app-api/stage-one/deployment-receipt-handoff';
const NO_STORE = { 'Cache-Control': 'no-store' };
const READ_TIMEOUT_MS = 15_000;
const NATIVE_TOKEN_LIFETIME_MS = 60_000;

export function readDeploymentReceiptHandoffConfig(env: NodeJS.ProcessEnv = process.env, now = Date.now) {
  const rawPort = env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT;
  if (rawPort === undefined) return null;
  try {
    const port = Number(rawPort);
    const hostname = env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_HOST ?? '127.0.0.1';
    const scope = JSON.parse(env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_SCOPE ?? '') as DeploymentReceiptHandoffScope;
    const bearer = env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_BEARER;
    const originTokenBearer = env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_ORIGIN_TOKEN_BEARER;
    const pem = env.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_SIGNING_KEY_PEM;
    if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || port > 65535 || hostname !== '127.0.0.1' || !bearer || !pem
      || env.APP_API_GATEWAY_ENVIRONMENT_ID !== scope.sharedEnvironmentId || originTokenBearer === bearer) throw Error();
    const privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw Error();
    const handoff = createDeploymentReceiptHandoff(scope, bearer, now);
    const origin = originTokenBearer === undefined ? null : createDeploymentReceiptHandoff(scope, originTokenBearer, now);
    return { port, hostname, scope, privateKey, handoff, origin, now };
  } catch {
    // Never attach parser exceptions containing trust configuration.
    throw Error('Invalid private deployment receipt handoff configuration');
  }
}

export type DeploymentReceiptHandoffConfig = NonNullable<ReturnType<typeof readDeploymentReceiptHandoffConfig>>;

function validRequest(request: Request) {
  const length = request.headers.get('content-length');
  return (length === null || length === '0') && !request.headers.has('transfer-encoding') && !new URL(request.url).search;
}

async function requireEmptyBody(request: Request, signal: AbortSignal) {
  if (!request.body) return;
  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const { done } = await reader.read();
    signal.throwIfAborted();
    if (!done) throw new InvalidHandoffRequest();
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

class InvalidHandoffRequest extends Error {}

async function withReadDeadline<T>(
  config: DeploymentReceiptHandoffConfig,
  request: Request,
  read: (signal: AbortSignal, assertWithinDeadline: () => void) => Promise<T>,
) {
  const now = config.now();
  const deadlineAt = Math.min(Date.parse(config.scope.expiresAt), now + READ_TIMEOUT_MS);
  const deadline = AbortSignal.timeout(Math.max(0, deadlineAt - now));
  const signal = AbortSignal.any([deadline, request.signal]);
  const assertWithinDeadline = () => {
    signal.throwIfAborted();
    if (config.now() >= deadlineAt) throw Error('Private deployment read deadline exceeded');
  };
  assertWithinDeadline();
  let abort: (() => void) | undefined;
  try {
    const result = await Promise.race([
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error('Private deployment read deadline exceeded'));
        signal.addEventListener('abort', abort, { once: true });
      }),
      read(signal, assertWithinDeadline),
    ]);
    assertWithinDeadline();
    return result;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

export function registerDeploymentReceiptHandoff(
  app: Hono,
  config: DeploymentReceiptHandoffConfig,
  createSources: () => DeploymentReceiptHandoffSources,
) {
  app.get(BASE, async c => {
    const request = c.req.raw;
    // Hono also dispatches HEAD to GET handlers.
    if (request.method !== 'GET') return c.json({ error: 'method_not_allowed' }, 405, NO_STORE);
    if (!config.handoff.acceptsBearer(c.req.header('authorization'))) return c.json({ error: 'unauthorized' }, 401, NO_STORE);
    if (!validRequest(request)) return c.json({ error: 'invalid_request' }, 400, NO_STORE);
    try {
      const receipts = await withReadDeadline(config, request, async (signal, assertWithinDeadline) => {
        const checked = await readDeploymentReceiptHandoff(config.scope, createSources(), signal);
        assertWithinDeadline();
        return checked.map(({ deployment }) => config.handoff.sign(deployment, config.privateKey));
      });
      return c.json({ receipts }, 200, NO_STORE);
    } catch (error) {
      if (error instanceof DeploymentReceiptEvidenceMismatch) return c.json({ error: 'deployment_evidence_mismatch' }, 409, NO_STORE);
      return c.json({ error: 'handoff_unavailable' }, 503, NO_STORE);
    }
  });

  if (config.origin) {
    const origin = config.origin;
    const canMint = (now: number) => Date.parse(config.scope.expiresAt) - now >= NATIVE_TOKEN_LIFETIME_MS;
    app.post(`${BASE}/target-origin-token`, async c => {
      const request = c.req.raw;
      if (!origin.acceptsBearer(c.req.header('authorization'))) return c.json({ error: 'unauthorized' }, 401, NO_STORE);
      if (!validRequest(request)) return c.json({ error: 'invalid_request' }, 400, NO_STORE);
      if (!canMint(config.now())) return c.json({ error: 'native_token_window_closed' }, 409, NO_STORE);
      try {
        const result = await withReadDeadline(config, request, async (signal, assertWithinDeadline) => {
          await requireEmptyBody(request, signal);
          const [checked] = await readDeploymentReceiptHandoff(config.scope, createSources(), signal, true);
          assertWithinDeadline();
          // Validate the same portable fields, then recheck the remaining lease
          // after fresh GetFunction/GetTrigger observations and before signing.
          origin.project(checked.deployment);
          const issuedAt = config.now();
          if (!canMint(issuedAt)) return null;
          const token = await checked.mintToken(new Date(issuedAt));
          signal.throwIfAborted();
          return { token };
        });
        if (!result) return c.json({ error: 'native_token_window_closed' }, 409, NO_STORE);
        return c.json(result, 200, NO_STORE);
      } catch (error) {
        if (error instanceof InvalidHandoffRequest) return c.json({ error: 'invalid_request' }, 400, NO_STORE);
        if (error instanceof DeploymentReceiptEvidenceMismatch) return c.json({ error: 'deployment_evidence_mismatch' }, 409, NO_STORE);
        return c.json({ error: 'handoff_unavailable' }, 503, NO_STORE);
      }
    });
  }
}
