import { type KeyObject, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { createDeploymentReceiptHandoff, qaCallerCredentialSha256 } from './deployment-receipt-handoff.js';
import {
  openIsolatedDeploymentReceiptImporter, parseIsolatedReceiptDatabaseUrl, type IsolatedDeploymentReceiptScope,
} from './isolated-deployment-receipt-importer.js';
import { assertQaTargetReadiness, verifyQaTargetReadiness } from './qa-deployment-receipt-probe.js';
import { assertUuid } from './runtime-types.js';
import { stageOnePutReceipt } from './stage-one.js';

const HANDOFF_PATH = '/internal/app-api/stage-one/deployment-receipt-handoff';
const QA_PATH = '/internal/api/v1/stage-one-qa';
type GatewayCheck = 'exact' | 'wrong-method' | 'wrong-path';
const NO_ROUTE = 'no Route matched with those values';
const REQUEST_MS = 20_000;
const GATEWAY_MS = 3_000;
const MAX_JSON_BYTES = 8192;
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface QaAcceptanceWorkerScope {
  environmentId: string;
  runId: string;
  callerAppId: string;
  targetAppId: string;
  method: 'GET';
  path: typeof QA_PATH;
  cutoff: string;
  generations: readonly [number, number];
}

export interface QaAcceptanceRelease {
  environmentId: string;
  generation: number;
  publisherInstance: string;
  jobId: string;
  targetAppId: string;
  snapshotHash: string;
  acknowledgedAt: string;
}

/** The Job controls the bounded publisher and reads the native ledger in its disposable database. */
export interface QaAcceptanceWorkerController {
  start(scope: Readonly<QaAcceptanceWorkerScope>, signal: AbortSignal): Promise<void>;
  waitForRelease(scope: Readonly<QaAcceptanceWorkerScope>, generation: number, signal: AbortSignal): Promise<QaAcceptanceRelease>;
  waitForExit(signal: AbortSignal): Promise<{ code: number | null; signal: string | null }>;
  /** Idempotent even if startup failed or the worker already exited. */
  stop(signal: AbortSignal): Promise<void>;
}

export interface QaHandoffAcceptanceOptions {
  scope: IsolatedDeploymentReceiptScope;
  handoffPublicKey: KeyObject;
  trustedHandoffOrigin: string;
  handoffBearer: string;
  targetOriginTokenBearer: string;
  targetSigningPrivateKey: KeyObject;
  managementOrigin: string;
  managementBearer: string;
  memberBearer: string;
  kongOrigin: string;
  gatewayHost: string;
  callerPassword: string;
  routeId: string;
  isolatedDatabaseUrl: string;
  isolatedEncryptionKey: string;
  worker: QaAcceptanceWorkerController;
}

type ReceiptImporter = Pick<Awaited<ReturnType<typeof openIsolatedDeploymentReceiptImporter>>,
  'importReceipt' | 'confirmTargetReadiness' | 'close'>;

interface QaAcceptanceDependencies {
  fetcher?: typeof fetch;
  openImporter?: (options: Parameters<typeof openIsolatedDeploymentReceiptImporter>[0]) => Promise<ReceiptImporter>;
  gatewayRequest?: typeof getKong;
}

function exactRecord(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || !value || Array.isArray(value) || Object.keys(value).length !== 1 ||
      !Object.hasOwn(value, key)) throw Error();
  return (value as Record<string, unknown>)[key];
}

function loopbackOrigin(value: string) {
  const origin = new URL(value);
  if (origin.origin !== value || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' ||
      !origin.port || origin.port === '8001') throw Error();
  return origin;
}

function trustedOrigin(value: string) {
  const origin = new URL(value);
  if (origin.protocol === 'http:') return loopbackOrigin(value);
  if (origin.protocol !== 'https:' || origin.origin !== value || !DNS_NAME.test(origin.hostname)) throw Error();
  return origin;
}

async function readJson(chunks: AsyncIterable<Uint8Array>): Promise<unknown> {
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > MAX_JSON_BYTES) throw Error();
    pieces.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)));
}

async function within<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(Error('QA acceptance deadline exceeded'));
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([stopped, run()]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function getKong(origin: URL, headers: Record<string, string>, signal: AbortSignal, check: GatewayCheck) {
  // Supply the virtual host on the raw HTTP request while keeping the socket loopback.
  return within(signal, () => new Promise<{ status: number | undefined; body: unknown; upstreamObserved: boolean }>((resolve, reject) => {
    const url = new URL(check === 'wrong-path' ? QA_PATH + '/other' : QA_PATH, origin);
    const method = check === 'wrong-method' ? 'POST' : 'GET';
    const req = request(url, { method, headers, signal, agent: false }, res => {
      // node:http never follows redirects.
      if (res.statusCode !== 200 && res.statusCode !== 401 && res.statusCode !== 404) {
        res.destroy();
        reject(Error());
        return;
      }
      const upstreamObserved = 'x-fc-request-id' in res.headers || 'x-kong-upstream-latency' in res.headers;
      readJson(res).then(body => resolve({ status: res.statusCode, body, upstreamObserved }), reject);
    });
    req.on('error', reject);
    req.end();
  }));
}

/** Job-local, one run with fresh isolated inputs and the continuous publisher disabled. */
export async function runQaDeploymentReceiptAcceptance(
  options: QaHandoffAcceptanceOptions,
  { fetcher = fetch, openImporter = openIsolatedDeploymentReceiptImporter, gatewayRequest = getKong }: QaAcceptanceDependencies = {},
) {
  let phase = 'configuration';
  let importer: ReceiptImporter | undefined;
  let startAttempted = false;
  try {
    const {
      scope: rawScope, handoffPublicKey, handoffBearer, targetOriginTokenBearer, targetSigningPrivateKey, managementBearer, memberBearer,
      gatewayHost, callerPassword, routeId, isolatedDatabaseUrl, isolatedEncryptionKey, worker,
    } = options;
    const { callerOperationId, targetOperationId, ...scope } = {
      ...rawScope, caller: { ...rawScope.caller }, target: { ...rawScope.target },
    };
    const { caller, target, environmentId, runId, expiresAt } = scope;
    const cutoff = Date.parse(expiresAt);
    const handoff = createDeploymentReceiptHandoff(scope);
    const deadline = AbortSignal.timeout(Math.max(0, cutoff - Date.now()));
    const operationSignal = (ms: number) => AbortSignal.any([deadline, AbortSignal.timeout(ms)]);
    const trusted = trustedOrigin(options.trustedHandoffOrigin);
    const management = loopbackOrigin(options.managementOrigin);
    const kong = loopbackOrigin(options.kongOrigin);
    parseIsolatedReceiptDatabaseUrl(isolatedDatabaseUrl, environmentId);
    [routeId, callerOperationId, targetOperationId].forEach(assertUuid);
    if (new Set([callerOperationId, targetOperationId, caller.attemptId, target.attemptId]).size !== 4 ||
        new Set([trusted.origin, management.origin, kong.origin]).size !== 3 || !DNS_NAME.test(gatewayHost) ||
        [caller.fcEndpoint, target.fcEndpoint].includes(trusted.origin) ||
        handoffPublicKey.type !== 'public' || handoffPublicKey.asymmetricKeyType !== 'ed25519' ||
        targetSigningPrivateKey.type !== 'private' || targetSigningPrivateKey.asymmetricKeyType !== 'rsa' ||
        ![managementBearer, memberBearer].every(token => typeof token === 'string' && /^[\x21-\x7e]{1,4096}$/.test(token)) ||
        new Set([callerPassword, managementBearer, memberBearer, handoffBearer, targetOriginTokenBearer]).size !== 5 ||
        !/^[A-Za-z0-9+/]{43}=$/.test(isolatedEncryptionKey) ||
        qaCallerCredentialSha256(callerPassword) !== caller.credentialSha256) throw Error();
    // Use the verifier without either token and independently validate token format.
    qaCallerCredentialSha256(handoffBearer);
    qaCallerCredentialSha256(targetOriginTokenBearer);

    async function json(url: URL, init: RequestInit, status = 200) {
      const signal = operationSignal(REQUEST_MS);
      return within(signal, async () => {
        const headers = new Headers(init.headers);
        headers.set('Cache-Control', 'no-store, no-cache');
        const response = await fetcher(url.href, { ...init, headers, redirect: 'error', signal });
        if (response.redirected || (response.url && response.url !== url.href) || response.status !== status || !response.body) {
          void response.body?.cancel().catch(() => {});
          throw Error();
        }
        return readJson(response.body as unknown as AsyncIterable<Uint8Array>);
      });
    }

    async function readPair() {
      const value = exactRecord(await json(new URL(HANDOFF_PATH, trusted), {
        method: 'GET', headers: { Authorization: 'Bearer ' + handoffBearer },
      }), 'receipts');
      if (!Array.isArray(value) || value.length !== 2) throw Error();
      const receipts = value.map((envelope: unknown) => ({ envelope, receipt: handoff.verify(envelope, handoffPublicKey) }));
      const a = receipts.find(({ receipt }) => receipt.appId === caller.appId && receipt.operationId === callerOperationId);
      const b = receipts.find(({ receipt }) => receipt.appId === target.appId && receipt.operationId === targetOperationId);
      if (!a || !b) throw Error();
      return { a, b };
    }

    let lastNativeTokenExpiresAt = 0;
    async function mintNativeToken() {
      const token = exactRecord(await json(new URL(HANDOFF_PATH + '/target-origin-token', trusted), {
        method: 'POST', headers: { Authorization: 'Bearer ' + targetOriginTokenBearer },
      }), 'token');
      if (typeof token !== 'string' || token.length > 2048 || decodeProtectedHeader(token).alg !== 'HS256') throw Error();
      const { appId, originHost, iat, exp } = decodeJwt(token);
      const now = Math.floor(Date.now() / 1000);
      if (appId !== target.appId || originHost !== new URL(target.fcEndpoint).hostname ||
          typeof iat !== 'number' || typeof exp !== 'number' || !Number.isInteger(iat) || !Number.isInteger(exp) ||
          iat > now || exp <= now || exp - iat > 60 || exp * 1000 > cutoff) throw Error();
      lastNativeTokenExpiresAt = Math.max(lastNativeTokenExpiresAt, exp * 1000);
      return token;
    }

    phase = 'trusted A/B receipt verification';
    const { a, b } = await readPair();

    phase = 'isolated A/B receipt import';
    importer = await openImporter({
      scope: { ...scope, callerOperationId, targetOperationId },
      dsn: isolatedDatabaseUrl, publicKey: handoffPublicKey, isolatedEncryptionKey,
      checkTargetReadiness: async receipt => {
        if (JSON.stringify(receipt) !== JSON.stringify(b.receipt)) throw Error();
        const proof = await verifyQaTargetReadiness(b.receipt, {
          bSigningPrivateKey: targetSigningPrivateKey, nativeOriginToken: await mintNativeToken(), fetcher,
        });
        const current = await readPair();
        if (JSON.stringify(current.a.receipt) !== JSON.stringify(a.receipt) ||
            JSON.stringify(current.b.receipt) !== JSON.stringify(b.receipt)) throw Error();
        assertQaTargetReadiness(proof, b.receipt);
        return { proof, currentReceipt: current.b.envelope };
      },
    });
    const accept = (native: Awaited<ReturnType<ReceiptImporter['importReceipt']>>, expected: typeof a.receipt) => {
      for (const key of ['appId', 'attemptId', 'operationId', 'appRevision'] as const) {
        if (native[key] !== expected[key]) throw Error();
      }
    };
    accept(await importer.importReceipt(a.envelope), a.receipt);
    accept(await importer.importReceipt(b.envelope), b.receipt);
    phase = 'B provider readiness and fresh receipt acknowledgment';
    accept(await importer.confirmTargetReadiness(b.envelope), b.receipt);

    const basic = (password: string) => 'Basic ' + Buffer.from(`app-${caller.credentialId}:${password}`).toString('base64');
    const callerAuth = basic(callerPassword);
    const gateway = (token: string, authorization?: string, check: GatewayCheck = 'exact') => gatewayRequest(kong, {
      Host: gatewayHost, 'X-Teamclu-Origin-Authorization': 'Bearer ' + token,
      ...(authorization ? { Authorization: authorization } : {}),
    }, operationSignal(GATEWAY_MS), check);
    type GatewayResponse = Awaited<ReturnType<typeof gateway>>;
    const noRoute = ({ status, body, upstreamObserved }: GatewayResponse) =>
      status === 404 && !upstreamObserved && (body as { message?: unknown } | null)?.message === NO_ROUTE;
    const allowed = ({ status, body }: GatewayResponse) => {
      const result = body as { ok?: unknown; callerAppId?: unknown; targetAppId?: unknown;
        publicKeyThumbprint?: unknown; basicCredentialsAbsent?: unknown } | null;
      return status === 200 && result?.ok === true && result.callerAppId === caller.appId &&
        result.targetAppId === target.appId && result.publicKeyThumbprint === b.receipt.signingKey?.thumbprint &&
        result.basicCredentialsAbsent === true;
    };
    async function converge(token: string, expected: (response: GatewayResponse) => boolean,
      duringPropagation: (response: GatewayResponse) => boolean) {
      const signal = operationSignal(8_000);
      return within(signal, async () => {
        for (;;) {
          signal.throwIfAborted();
          const response = await gateway(token, callerAuth);
          if (expected(response)) return new Date().toISOString();
          if (!duringPropagation(response)) throw Error();
          await delay(125, undefined, { signal });
        }
      });
    }

    phase = 'Kong baseline';
    if (!noRoute(await gateway(await mintNativeToken(), callerAuth))) throw Error();

    const collectionUrl = new URL(`/v1/apps/${target.appId}/internal-api/routes`, management);
    const routeUrl = new URL(collectionUrl.pathname + '/' + routeId, management);
    const edit = (expectedVersion: number, enabled: boolean, callerAppIds: string[], bearer: string, idempotencyKey: string) => ({
        method: 'PUT', headers: {
          Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ environmentId, expectedVersion, method: 'GET', path: QA_PATH, callerAppIds, enabled }),
    });
    async function readEmptyRoutes() {
      const url = new URL(collectionUrl);
      url.searchParams.set('environmentId', environmentId);
      const result = await json(url, { method: 'GET', headers: { Authorization: 'Bearer ' + managementBearer } });
      if (typeof result !== 'object' || !result || Array.isArray(result) || Object.keys(result).length !== 2) throw Error();
      const { items, nextCursor } = result as { items?: unknown; nextCursor?: unknown };
      if (!Array.isArray(items) || items.length !== 0 || nextCursor !== null) throw Error();
    }

    phase = 'initial manager route list';
    await readEmptyRoutes();
    phase = 'same-team member management denial';
    await json(routeUrl, edit(0, true, [caller.appId], memberBearer, `stage-one-qa-${runId}-member`), 403);
    const memberDeniedAt = new Date().toISOString();
    phase = 'manager route list after member denial';
    await readEmptyRoutes();

    async function put(expectedVersion: number, enabled: boolean) {
      const callerAppIds = enabled ? [caller.appId] : [];
      const init = edit(expectedVersion, enabled, callerAppIds, managementBearer, `stage-one-qa-${runId}-${expectedVersion + 1}`);
      const check = (value: unknown) => {
        const row = stageOnePutReceipt(value);
        if (row.id !== routeId || row.targetAppId !== target.appId || row.version !== expectedVersion + 1 || row.method !== 'GET' ||
            row.path !== QA_PATH || row.enabled !== enabled || row.callerAppIds.length !== callerAppIds.length ||
            row.callerAppIds[0] !== callerAppIds[0]) throw Error();
        return row;
      };
      const row = check(await json(routeUrl, init));
      const updatedAt = new Date().toISOString();
      const replay = check(await json(routeUrl, init));
      if (replay.desiredGeneration !== row.desiredGeneration) throw Error();
      return { generation: row.desiredGeneration, updatedAt };
    }

    phase = 'G1 management grant';
    const { generation: g1, updatedAt: managerGrantAt } = await put(0, true);
    const g2 = g1 + 1;
    if (!Number.isSafeInteger(g2)) throw Error();
    const workerScope = Object.freeze({
      environmentId, runId, callerAppId: caller.appId, targetAppId: target.appId,
      method: 'GET', path: QA_PATH, cutoff: expiresAt, generations: Object.freeze([g1, g2] as const),
    });
    phase = 'bounded publisher startup';
    startAttempted = true;
    const startup = operationSignal(REQUEST_MS);
    await within(startup, () => worker.start(workerScope, startup));

    async function release(generation: number) {
      const row = await within(deadline, () => worker.waitForRelease(workerScope, generation, deadline));
      assertUuid(row.jobId);
      const acknowledgedAt = Date.parse(row.acknowledgedAt);
      if (row.environmentId !== environmentId || row.publisherInstance !== runId || row.targetAppId !== target.appId ||
          row.generation !== generation || !/^[a-f0-9]{64}$/.test(row.snapshotHash) ||
          !Number.isFinite(acknowledgedAt) || acknowledgedAt >= cutoff) throw Error();
      return { jobId: row.jobId, snapshotHash: row.snapshotHash, generation, acknowledgedAt: new Date(acknowledgedAt).toISOString() };
    }

    phase = 'G1 scoped native release';
    const grant = await release(g1);

    phase = 'G1 Kong allow and deny checks';
    const grantToken = await mintNativeToken();
    const proxyAllowedAt = await converge(grantToken, allowed, noRoute);
    const wrongPassword = randomBytes(32).toString('base64url');
    if ((await gateway(grantToken)).status !== 401 || (await gateway(grantToken, basic(wrongPassword))).status !== 401) throw Error();
    if (!noRoute(await gateway(grantToken, callerAuth, 'wrong-method')) ||
        !noRoute(await gateway(grantToken, callerAuth, 'wrong-path'))) throw Error();

    phase = 'G2 management disable';
    const { generation: disabledGeneration, updatedAt: managerDisableAt } = await put(1, false);
    if (disabledGeneration !== g2) throw Error();

    phase = 'G2 scoped native release';
    const revoke = await release(g2);
    if (grant.jobId === revoke.jobId || grant.snapshotHash === revoke.snapshotHash) throw Error();

    phase = 'G2 Kong route withdrawal';
    const revokeToken = await mintNativeToken();
    await converge(revokeToken, noRoute, allowed);
    const proxyWithdrawalChecksAt: string[] = [];
    for (let check = 0; check < 3; check++) {
      if (!noRoute(await gateway(revokeToken, callerAuth))) throw Error();
      proxyWithdrawalChecksAt.push(new Date().toISOString());
    }

    phase = 'bounded publisher exit';
    const exit = await within(deadline, () => worker.waitForExit(deadline));
    if (exit.code !== 0 || exit.signal !== null) throw Error();

    return { environmentId, runId, routeId, callerAppId: caller.appId, targetAppId: target.appId, grant, revoke,
      memberDeniedAt, managerGrantAt, proxyAllowedAt, managerDisableAt, proxyWithdrawalChecksAt,
      lastNativeTokenExpiresAt: new Date(lastNativeTokenExpiresAt).toISOString() };
  } catch {
    throw Error(`Stage 1 receipt acceptance failed during ${phase}`);
  } finally {
    const cleanup = AbortSignal.timeout(8_000);
    try {
      await Promise.all([
        startAttempted && within(cleanup, () => options.worker.stop(cleanup)),
        importer && within(cleanup, () => importer!.close()),
      ]);
    } catch {
      throw Error('Stage 1 receipt acceptance cleanup failed');
    }
  }
}
