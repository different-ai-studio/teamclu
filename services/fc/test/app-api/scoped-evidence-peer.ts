import { assertDenialChallenge, type B1DenialProbes } from '../../src/lib/app-api/b1-denial.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { assertUuid, scopedSigningKey, type ServiceRpc } from '../../src/lib/app-api/runtime-types.js';
import type { createScopedFcReadback } from '../../src/lib/app-api/scoped-fc-readback.js';
import type { ScopedObserverDependencies } from '../../src/lib/app-api/scoped-observer.js';
import { withdrawalChallenges, type WithdrawalProbes } from '../../src/lib/app-api/scoped-withdrawal.js';

type WithSignal<T extends (arg: never) => unknown> = (
  input: Parameters<T>[0],
  signal: AbortSignal,
) => ReturnType<T>;
/** Trusted local integrations only. Host is a virtual host, never a transport
 * destination. claimNonce must atomically consume a nonce across restarts for
 * the complete key lifetime (this protocol has no client timestamp). */
export type EvidenceSources = Partial<WithdrawalProbes & B1DenialProbes> & {
  denialChallenges?(gateway: string, edge: string, signal: AbortSignal): Promise<unknown>;
  claimNonce(nonce: string, signal: AbortSignal): Promise<boolean>;
  readDeployment: ReturnType<typeof createScopedFcReadback>;
  observeProvider?: WithSignal<ScopedObserverDependencies['observeProvider']>;
  isolatedProxy?: WithSignal<ScopedObserverDependencies['isolatedProxy']>;
  allowsHost?(host: string, signal: AbortSignal): Promise<boolean>;
  withdrawalRpc?: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => ReturnType<ServiceRpc>;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Evidence unavailable');
}
function exact(value: unknown, keys: string) {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isDeepStrictEqual(Object.keys(value).sort(), keys.split(' ').sort()),
  );
}
const scopeKeys = 'appId appEnvironmentId gatewayEnvironmentId';
const proofKeys = scopeKeys + ' attemptId revision nonce thumbprint';
const member = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id);

async function dispatch(
  path: string,
  gateway: string,
  nonce: string,
  input: any,
  s: EvidenceSources,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const scope = () => {
    assertUuid(input.appId);
    assertUuid(input.appEnvironmentId);
    check(input.gatewayEnvironmentId === gateway);
    return { appId: input.appId, appEnvironmentId: input.appEnvironmentId, gatewayEnvironmentId: gateway };
  };
  switch (path) {
    case '/v1/scoped/deployment': {
      exact(input, scopeKeys);
      const live = await s.readDeployment(scope(), signal);
      exact(
        live,
        'appId appEnvironmentId teamId deploymentId artifact snapshotRevision upstreamOrigin variables',
      );
      exact(
        live.variables,
        'VERSION ATTEMPT_ID APP_ID APP_ENVIRONMENT_ID ISSUER DEPLOY_REVISION GATEWAYS'
          .split(' ')
          .map((k) => 'TEAMCLU_INTERNAL_API_' + k)
          .join(' '),
      );
      exact(JSON.parse(live.variables.TEAMCLU_INTERNAL_API_GATEWAYS), gateway);
      return live;
    }
    case '/v1/scoped/provider': {
      exact(input, scopeKeys + ' nonce keyId upstreamOrigin');
      check(s.observeProvider && input.nonce === nonce);
      scopedSigningKey(input.keyId);
      const target = scope();
      const live = await s.readDeployment(target, signal);
      const provider = JSON.parse(live.variables.TEAMCLU_INTERNAL_API_GATEWAYS)[gateway].provider;
      check(
        provider.keyId === input.keyId && live.upstreamOrigin && live.upstreamOrigin === input.upstreamOrigin,
      );
      signal.throwIfAborted();
      const result = await s.observeProvider(
        { ...target, nonce, keyId: provider.keyId, upstreamOrigin: live.upstreamOrigin },
        signal,
      );
      exact(result, 'attemptId keyId pluginVersion mountedThumbprint signedProbe status body');
      exact(result.body, proofKeys);
      exact(result.signedProbe, proofKeys + ' reservationId keyId verified');
      check(
        result.signedProbe.nonce === nonce &&
          result.attemptId === live.deploymentId &&
          result.keyId === provider.keyId,
      );
      return result;
    }
    case '/v1/scoped/proxy': {
      const host = input.gatewayHost;
      check(
        s.isolatedProxy &&
          typeof host === 'string' &&
          host.length <= 253 &&
          /^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/.test(host),
      );
      const request = {
        gatewayEnvironmentId: gateway,
        gatewayHost: host,
        method: 'GET',
        path: '/internal/api/v1/teamclu-readiness',
        redirect: 'error',
        headers: { 'x-teamclu-readiness-nonce': nonce, 'x-teamclu-gateway-environment-id': gateway },
      } as const;
      check(isDeepStrictEqual(input, request) && (await s.allowsHost?.(host, signal)) === true);
      signal.throwIfAborted();
      const result = await s.isolatedProxy(request, signal);
      exact(result, 'status redirected body');
      exact(result.body, proofKeys);
      return result;
    }
    case '/v1/scoped/members': {
      check(s.members && isDeepStrictEqual(input, { gatewayEnvironmentId: gateway }));
      const result = await s.members(gateway, signal);
      exact(result, 'revision proxyIds');
      check(
        typeof result.revision === 'string' &&
          Array.isArray(result.proxyIds) &&
          result.proxyIds.every(member),
      );
      return result;
    }
    case '/v1/scoped/denial': {
      exact(input, 'proxyId nonce challenge');
      check(s.inspectDenial && s.members && s.denialChallenges && member(input.proxyId) && input.nonce === nonce);
      assertDenialChallenge(input.challenge, gateway);
      const rows = await s.denialChallenges(gateway, input.challenge.edgeId, signal);
      check(isDeepStrictEqual(rows, [input.challenge]));
      check((await s.members(gateway, signal)).proxyIds.includes(input.proxyId));
      signal.throwIfAborted();
      // Isolated proxy only. The source must short-circuit before any real upstream.
      const result = await s.inspectDenial(structuredClone(input), signal);
      check(isDeepStrictEqual(result, { ...input, status: result.status, upstreamHits: result.upstreamHits }));
      return result;
    }
    case '/v1/scoped/inspect': {
      exact(input, 'proxyId nonce challenge');
      check(s.inspect && s.members && s.withdrawalRpc && member(input.proxyId) && input.nonce === nonce);
      const op = input.challenge.operationId;
      assertUuid(op);
      check(input.challenge.gatewayEnvironmentId === gateway);
      const rpc = s.withdrawalRpc;
      const rows = await withdrawalChallenges((name, args) => rpc(name, args, signal), gateway, op);
      check(rows.some((row) => isDeepStrictEqual(row, input.challenge)));
      signal.throwIfAborted();
      check((await s.members(gateway, signal)).proxyIds.includes(input.proxyId));
      signal.throwIfAborted();
      const result = await s.inspect(structuredClone(input), signal);
      exact(result, 'proxyId nonce challenge references newRequestsDenied canSign mounted cacheDrained');
      check(
        result.nonce === nonce &&
          result.proxyId === input.proxyId &&
          isDeepStrictEqual(result.challenge, input.challenge),
      );
      return result;
    }
    default:
      throw Error('Unsupported operation');
  }
}

async function body(req: IncomingMessage) {
  const length = Number(req.headers['content-length']);
  check(
    req.method === 'POST' &&
      req.headers.host === '127.0.0.1:9791' &&
      req.headers['content-type'] === 'application/json' &&
      !req.headers['content-encoding'] &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      length <= 16384,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  check(req.complete && raw.length === length);
  return raw;
}

/** Explicit startup only. No HTTP routes are added to the Cloud API. */
export async function startScopedEvidencePeer(gateway: string, token: string, sources: EvidenceSources) {
  assertUuid(gateway);
  check(
    typeof token === 'string' &&
      /^[\w-]{43}$/.test(token) &&
      Buffer.from(token, 'base64url').toString('base64url') === token,
  );
  const key = Buffer.from(token, 'base64url');
  let active = 0;
  const server = createServer(
    { maxHeaderSize: 4096, headersTimeout: 3000, requestTimeout: 3000, connectionsCheckingInterval: 500 },
    async (req, res) => {
      const cancel = new AbortController();
      const timer = setTimeout(() => {
        cancel.abort();
        res.destroy();
      }, 2800);
      res.on('close', () => cancel.abort());
      const signal = cancel.signal;
      res.setHeader('connection', 'close');
      try {
        check(active < 8);
        const raw = await body(req);
        const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        exact(envelope, 'nonce gatewayEnvironmentId input');
        const { nonce, gatewayEnvironmentId, input } = envelope;
        assertUuid(nonce);
        const path = req.url!;
        const mac = (direction: string, data: Buffer) =>
          createHmac('sha256', key)
            .update([direction, 'POST', path, nonce, ''].join('\n'))
            .update(data)
            .digest('base64url');
        const signature = req.headers['x-teamclu-evidence-mac'];
        check(
          gatewayEnvironmentId === gateway &&
            typeof signature === 'string' &&
            /^[\w-]{43}$/.test(signature) &&
            timingSafeEqual(Buffer.from(signature), Buffer.from(mac('request', raw))) &&
            active < 8,
        );
        active++;
        try {
          signal.throwIfAborted();
          check((await sources.claimNonce(nonce, signal)) === true);
          const result = await dispatch(path, gateway, nonce, input, sources, signal);
          signal.throwIfAborted();
          const reply = Buffer.from(JSON.stringify({ nonce, gatewayEnvironmentId, result }));
          check(reply.length <= 256 * 1024);
          res.writeHead(200, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-teamclu-evidence-mac': mac('response', reply),
          });
          res.end(reply);
        } finally {
          active--;
        }
      } catch {
        if (!res.destroyed && !res.headersSent) res.writeHead(403).end();
      } finally {
        clearTimeout(timer);
      }
    },
  );
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(3000, (socket) => socket.destroy());
  server.listen(9791, '127.0.0.1');
  await once(server, 'listening');
  return () => {
    server.close();
    server.closeAllConnections();
  };
}
