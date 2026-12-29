import { assertDenialChallenge, type B1DenialProbes } from './b1-denial.js';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { assertUuid, scopedSigningKey } from './runtime-types.js';
import type { Scope, ScopedObserverDependencies } from './scoped-observer.js';
import type { WithdrawalProbes } from './scoped-withdrawal.js';

type Operation = 'deployment' | 'provider' | 'proxy' | 'members' | 'inspect' | 'denial';
const limit = 256 * 1024;
const invalid = () => Error('Scoped evidence unavailable');

function exact(value: unknown, fields: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !isDeepStrictEqual(Object.keys(value).sort(), fields.sort())
  )
    throw invalid();
}

// The peer consumes the original request UUID. Keep the signed echo intact on
// the wire, but claim a deterministic UUIDv8 in the reply domain so a shared
// ledger rejects duplicate replies without rejecting the first valid one.
function replyClaimId(nonce: string) {
  const hash = createHash('sha256').update('teamclu/scoped-evidence/reply/v1:' + nonce).digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash.toString('hex', 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function proxyId(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) throw invalid();
}

/**
 * Dedicated loopback peer only. The peer must independently resolve serving
 * deployments, keys and proxy inventory. Neither host field is a destination.
 * Business endpoints must never be used as evidence transports. Never log payloads or transport errors.
 */
export function createScopedEvidence(gateway: string, token: string, shutdown: AbortSignal,
  claimReplyNonce?: (nonce: string) => Promise<boolean>) {
  assertUuid(gateway);
  if (!/^[\w-]{43}$/.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token)
    throw Error('Invalid scoped evidence configuration');
  const key = Buffer.from(token, 'base64url');
  function scope({ appId, appEnvironmentId, gatewayEnvironmentId }: Scope) {
    assertUuid(appId);
    assertUuid(appEnvironmentId);
    if (gatewayEnvironmentId !== gateway) throw invalid();
    return { appId, appEnvironmentId, gatewayEnvironmentId };
  }

  async function post(operation: Operation, input: unknown, nonce: string, cancel?: AbortSignal) {
    assertUuid(nonce);
    const path = '/v1/scoped/' + operation;
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(3000), ...(cancel ? [cancel] : [])]);
    const mac = (direction: string, data: Buffer) =>
      createHmac('sha256', key)
        .update([direction, 'POST', path, nonce, ''].join('\n'))
        .update(data)
        .digest('base64url');
    try {
      signal.throwIfAborted();
      const body = Buffer.from(JSON.stringify({ nonce, gatewayEnvironmentId: gateway, input }));
      if (body.length > 16384) throw invalid();
      const { raw, signature } = await new Promise<{ raw: Buffer; signature: string }>((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: 9791,
            path,
            method: 'POST',
            agent: false,
            signal,
            headers: { 'content-type': 'application/json', 'x-teamclu-evidence-mac': mac('request', body) },
          },
          (res) => {
            res.on('error', reject);
            const signature = res.headers['x-teamclu-evidence-mac'];
            if (
              res.statusCode !== 200 ||
              res.headers.location !== undefined ||
              !/^application\/json(?:;\s*charset=utf-8)?$/i.test(res.headers['content-type'] ?? '') ||
              typeof signature !== 'string' ||
              !/^[\w-]{43}$/.test(signature) ||
              Number(res.headers['content-length']) > limit
            ) {
              res.destroy(invalid());
              return;
            }
            let size = 0;
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > limit) res.destroy(invalid());
              else chunks.push(chunk);
            });
            res.on('end', () => {
              if (!res.complete || size > limit) reject(invalid());
              else resolve({ raw: Buffer.concat(chunks), signature });
            });
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      signal.throwIfAborted();
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(mac('response', raw)))) throw invalid();
      const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
      exact(reply, ['gatewayEnvironmentId', 'nonce', 'result']);
      if (reply.gatewayEnvironmentId !== gateway || reply.nonce !== nonce) throw invalid();
      if (claimReplyNonce && await claimReplyNonce(replyClaimId(nonce)) !== true) throw invalid();
      signal.throwIfAborted();
      return reply.result;
    } catch {
      throw invalid();
    }
  }

  const scoped: ScopedObserverDependencies = {
    async readDeployment(input) {
      const result = await post('deployment', scope(input), randomUUID());
      exact(result, [
        'teamId',
        'appId',
        'appEnvironmentId',
        'deploymentId',
        'snapshotRevision',
        'artifact',
        'variables',
        ...(result?.upstreamOrigin !== undefined ? ['upstreamOrigin'] : []),
      ]);
      if (result.appId !== input.appId || result.appEnvironmentId !== input.appEnvironmentId) throw invalid();
      exact(
        result.variables,
        [
          'VERSION',
          'ATTEMPT_ID',
          'APP_ID',
          'APP_ENVIRONMENT_ID',
          'ISSUER',
          'DEPLOY_REVISION',
          'GATEWAYS',
        ].map((name) => 'TEAMCLU_INTERNAL_API_' + name),
      );
      if (!Object.values(result.variables).every((v) => typeof v === 'string')) throw invalid();
      return result;
    },
    async observeProvider(input) {
      const { nonce, keyId, upstreamOrigin } = input;
      scopedSigningKey(keyId);
      if (
        typeof upstreamOrigin !== 'string' ||
        privateFcTriggerUrl(upstreamOrigin, 'cn-hangzhou') !== upstreamOrigin
      )
        throw invalid();
      const result = await post('provider', { ...scope(input), nonce, keyId, upstreamOrigin }, nonce);
      exact(result, [
        'attemptId',
        'keyId',
        'pluginVersion',
        'mountedThumbprint',
        'signedProbe',
        'status',
        'body',
      ]);
      // scopedProviderReady checks the complete proof against the bound key and live deployment.
      if (result.keyId !== keyId || result.signedProbe?.nonce !== nonce) throw invalid();
      return result;
    },
    async isolatedProxy(input) {
      const { gatewayEnvironmentId, gatewayHost } = input;
      const nonce = input.headers['x-teamclu-readiness-nonce'];
      if (
        gatewayEnvironmentId !== gateway ||
        typeof gatewayHost !== 'string' ||
        gatewayHost.length > 253 ||
        !/^e-[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/.test(gatewayHost) ||
        !isDeepStrictEqual(input, {
          gatewayEnvironmentId,
          gatewayHost,
          method: 'GET',
          path: '/internal/api/v1/teamclu-readiness',
          redirect: 'error',
          headers: { 'x-teamclu-readiness-nonce': nonce, 'x-teamclu-gateway-environment-id': gateway },
        })
      )
        throw invalid();
      const result = await post('proxy', input, nonce);
      exact(result, ['status', 'redirected', 'body']);
      if (result.status !== 401 || result.redirected !== false || result.body?.nonce !== nonce)
        throw invalid();
      return result;
    },
  };
  const probes: WithdrawalProbes & B1DenialProbes = {
    async inspectDenial(input, signal) {
      exact(input, ['proxyId', 'nonce', 'challenge']);
      proxyId(input.proxyId);
      assertDenialChallenge(input.challenge, gateway);
      const result = await post('denial', input, input.nonce, signal);
      exact(result, ['proxyId', 'nonce', 'challenge', 'status', 'upstreamHits']);
      return result;
    },
    async members(gatewayEnvironmentId, signal) {
      if (gatewayEnvironmentId !== gateway) throw invalid();
      const result = await post('members', { gatewayEnvironmentId }, randomUUID(), signal);
      exact(result, ['revision', 'proxyIds']);
      if (typeof result.revision !== 'string' || !result.revision.trim() ||
          !Array.isArray(result.proxyIds) || !result.proxyIds.length ||
          new Set(result.proxyIds).size !== result.proxyIds.length) throw invalid();
      for (const id of result.proxyIds) proxyId(id);
      return result;
    },
    async inspect(input, signal) {
      const { challenge, nonce } = input;
      scope(challenge);
      proxyId(input.proxyId);
      exact(input, ['proxyId', 'nonce', 'challenge']);
      // Only the validated withdrawal RPC challenge may cross this boundary.
      exact(challenge, [
        'operationId',
        'requestId',
        'teamId',
        'appId',
        'appEnvironmentId',
        'gatewayEnvironmentId',
        'generation',
        'bindingRevision',
        'reservationId',
        'role',
        'revision',
        'version',
        'keyId',
        'secretId',
        'thumbprint',
        'jobId',
        'gatewayGeneration',
        'snapshotHash',
        'suspendedAt',
        'removalRequestedAt',
        'removedAt',
        'kind',
      ]);
      const result = await post('inspect', input, nonce, signal);
      const flags = ['newRequestsDenied', 'canSign', 'mounted', 'cacheDrained'];
      exact(result, ['proxyId', 'nonce', 'challenge', 'references', ...flags]);
      if (
        result.nonce !== nonce ||
        result.proxyId !== input.proxyId ||
        !isDeepStrictEqual(challenge, result.challenge) ||
        !Number.isSafeInteger(result.references) ||
        result.references < 0 ||
        !flags.every((k) => typeof result[k] === 'boolean')
      )
        throw invalid();
      return result;
    },
  };
  return { scoped, probes };
}
