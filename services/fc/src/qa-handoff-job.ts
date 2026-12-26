import { serve } from '@hono/node-server';
import { spawn, type ChildProcess } from 'node:child_process';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import { createDeploymentReceiptHandoff } from './lib/app-api/deployment-receipt-handoff.js';
import { createQaAcceptanceManagement } from './lib/app-api/qa-acceptance-management.js';
import {
  runQaDeploymentReceiptAcceptance, type QaAcceptanceRelease, type QaAcceptanceWorkerController,
} from './lib/app-api/qa-handoff-acceptance.js';
import type { IsolatedDeploymentReceiptScope } from './lib/app-api/isolated-deployment-receipt-importer.js';
import { assertUuid } from './lib/app-api/runtime-types.js';

const OPERATOR_ROLE = 'teamclu_stage_one_qa_operator';

interface JobConfig {
  scope: IsolatedDeploymentReceiptScope;
  managerUserId: string;
  memberUserId: string;
  routeId: string;
  managementPort: number;
  publisherFeedPort: number;
  kongPort: number;
  trustedHandoffOrigin: string;
  gatewayHost: string;
}

function loopback(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8001) throw Error('Invalid QA listener port');
  return `http://127.0.0.1:${port}`;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name];
  if (!value) throw Error('Required QA Job configuration is unavailable');
  return value;
}

async function openOperatorDb(dsn: string, scope: IsolatedDeploymentReceiptScope, managerId: string, routeId: string) {
  assertUuid(scope.environmentId);
  const database = 'teamclu_stage_one_qa_' + scope.environmentId.replaceAll('-', '');
  const match = /^postgresql?:\/\/teamclu_stage_one_qa_operator:([A-Za-z0-9._~-]{20,256})@127\.0\.0\.1:([1-9][0-9]{0,4})\/([a-z0-9_]+)$/.exec(dsn);
  if (!match || match[3] !== database || Number(match[2]) > 65535) throw Error('Invalid isolated QA operator DB scope');
  const sql = postgres({ host: '127.0.0.1', port: Number(match[2]), database, user: OPERATOR_ROLE, password: match[1],
    ssl: false, fetch_types: false, prepare: false, debug: false, onnotice: () => {}, max: 1, connect_timeout: 3,
    connection: { statement_timeout: 5000, lock_timeout: 3000, application_name: 'teamclu-stage-one-qa-operator' } });
  try {
    const [bound] = await sql<{ ok: boolean }[]>`
      select exists (
        select from teamclu_stage_one_qa.run_scope s
        join teamclu_stage_one_qa.operator_scope o on o.singleton = s.singleton
        join pg_catalog.pg_roles r on r.rolname = current_user
        where current_database() = ${database} and current_user = ${OPERATOR_ROLE} and session_user = ${OPERATOR_ROLE}
          and inet_server_addr() = '127.0.0.1'::inet and s.cutoff > clock_timestamp()
          and r.rolvaliduntil = s.cutoff and not (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls)
          and not has_database_privilege(current_user, current_database(), 'CREATE')
          and not has_schema_privilege(current_user, 'amux', 'USAGE')
          and not exists (select from pg_catalog.pg_auth_members m where m.member = r.oid)
          and s.environment_id = ${scope.environmentId}::uuid and s.run_id = ${scope.runId}::uuid
          and s.caller_app_id = ${scope.caller.appId}::uuid and s.target_app_id = ${scope.target.appId}::uuid
          and s.cutoff = ${scope.expiresAt}::timestamptz and o.manager_user_id = ${managerId}::uuid
          and o.route_id = ${routeId}::uuid
      ) as ok
    `;
    if (!bound?.ok) throw Error();
    return sql;
  } catch {
    await sql.end({ timeout: 1 }).catch(() => {});
    throw Error('Isolated QA operator DB unavailable');
  }
}

function waitChild(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: string | null }>(resolveExit => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
    child.once('error', () => resolveExit({ code: 1, signal: null }));
  });
}

async function main(env: NodeJS.ProcessEnv) {
  const plan = JSON.parse(await readFile(required(env, 'APP_API_QA_ACCEPTANCE_CONFIG_FILE'), 'utf8')) as JobConfig;
  const { scope, managerUserId, memberUserId, routeId, managementPort, publisherFeedPort, kongPort } = plan;
  const { callerOperationId, targetOperationId, ...signedScope } = scope;
  createDeploymentReceiptHandoff(signedScope);
  const managementOrigin = loopback(managementPort);
  const feedOrigin = loopback(publisherFeedPort);
  const kongOrigin = loopback(kongPort);
  if (new Set([managementOrigin, feedOrigin, kongOrigin]).size !== 3) throw Error('QA listeners must be distinct');
  [callerOperationId, targetOperationId, managerUserId, memberUserId, routeId].forEach(assertUuid);
  const app = createQaAcceptanceManagement({
    environmentId: scope.environmentId, routeId, managerUserId, memberUserId, cutoff: scope.expiresAt,
    createRpc: () => async (operation, args) => {
      const [row] = await sql<{ value: unknown }[]>`select teamclu_stage_one_qa.operator_management(
        ${scope.runId}::uuid, ${operation}, ${JSON.stringify(args)}::jsonb
      ) as value`;
      return row?.value;
    },
  });
  const databaseUrl = required(env, 'APP_API_QA_OPERATOR_DATABASE_URL');
  const sql = await openOperatorDb(databaseUrl, scope, managerUserId, routeId);

  const processes: ChildProcess[] = [];
  let workerExit: ReturnType<typeof waitChild> | undefined;
  function child(entry: string, args: string[], childEnv: NodeJS.ProcessEnv) {
    const spawned = spawn(process.execPath, [entry, ...args], { env: childEnv, stdio: 'ignore' });
    processes.push(spawned);
    return { process: spawned, exited: waitChild(spawned) };
  }
  const worker: QaAcceptanceWorkerController = {
    async start(run, signal) {
      const [g1, g2] = run.generations;
      const runtimeEnv = {
        APP_API_RUNTIME_QA_ENVIRONMENT_ID: run.environmentId,
        APP_API_RUNTIME_QA_SERVICE_ID: required(env, 'APP_API_RUNTIME_QA_SERVICE_ID'),
        APP_API_RUNTIME_QA_SERVICE_TOKEN: required(env, 'APP_API_RUNTIME_QA_SERVICE_TOKEN'),
      };
      const feed = child(resolve('dist/bounded-publisher-server.js'),
        [String(publisherFeedPort), run.environmentId, run.runId, run.cutoff, String(g1), String(g2), run.callerAppId, run.targetAppId],
        {
          ...runtimeEnv,
          APP_API_RUNTIME_QA_DATABASE_URL: required(env, 'APP_API_RUNTIME_QA_DATABASE_URL'),
          APP_API_RUNTIME_QA_PUBLISHER_INVENTORY: JSON.stringify({
            [scope.target.appId]: { gatewayHost: plan.gatewayHost, upstreamOrigin: scope.target.fcEndpoint },
          }),
          APP_API_RUNTIME_QA_SECRETS_ENCRYPTION_KEY: required(env, 'APP_API_RUNTIME_QA_SECRETS_ENCRYPTION_KEY'),
        });
      for (;;) {
        signal.throwIfAborted();
        if (feed.process.exitCode !== null) throw Error('QA publisher feed unavailable');
        const response = await fetch(feedOrigin, { signal, redirect: 'error' }).catch(() => null);
        if (response) {
          await response.body?.cancel();
          if (response.status !== 404) throw Error('Unexpected QA publisher feed listener');
          break;
        }
        await delay(100, undefined, { signal });
      }
      const started = child(required(env, 'APP_API_QA_PUBLISH_ONCE_ENTRY'),
        [run.environmentId, run.runId, run.cutoff, String(g1), String(g2)], {
          ...runtimeEnv, APP_API_STAGE_ONE_ENABLED: 'false', APP_API_STAGE_ONE_PUBLISHER_ENABLED: 'false',
          APP_API_RUNTIME_QA_CONTROL_PLANE_URL: feedOrigin,
          APP_API_RUNTIME_QA_STATE_DIRECTORY: required(env, 'APP_API_RUNTIME_QA_STATE_DIRECTORY'),
          APP_API_RUNTIME_QA_SIGNING_KEY_DIRECTORY: required(env, 'APP_API_RUNTIME_QA_SIGNING_KEY_DIRECTORY'),
        });
      workerExit = started.exited;
    },
    async waitForRelease(run, generation, signal) {
      async function readRelease() {
        const [row] = await sql<{ value: QaAcceptanceRelease | null }[]>`
          select teamclu_stage_one_qa.operator_release(${run.runId}::uuid, ${generation}::bigint) as value
        `;
        return row?.value;
      }
      for (;;) {
        signal.throwIfAborted();
        const release = await readRelease();
        if (release) return release;
        if (!workerExit) throw Error('QA publisher did not start');
        if (await Promise.race([workerExit.then(() => true), delay(125, false, { signal })])) {
          const finalRelease = await readRelease();
          if (finalRelease) return finalRelease;
          throw Error('QA publisher exited before the release was observed');
        }
      }
    },
    async waitForExit() {
      if (!workerExit) throw Error('QA publisher did not start');
      return workerExit;
    },
    async stop() {
      for (const child of processes.slice().reverse()) await stopChild(child);
    },
  };
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: managementPort });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const result = await runQaDeploymentReceiptAcceptance({
      scope, handoffPublicKey: createPublicKey(required(env, 'APP_API_QA_HANDOFF_PUBLIC_KEY_PEM')),
      trustedHandoffOrigin: plan.trustedHandoffOrigin, handoffBearer: required(env, 'APP_API_QA_HANDOFF_BEARER'),
      targetOriginTokenBearer: required(env, 'APP_API_QA_ORIGIN_TOKEN_BEARER'),
      targetSigningPrivateKey: createPrivateKey(await readFile(required(env, 'APP_API_QA_TARGET_SIGNING_KEY_FILE'))),
      managementOrigin, managementBearer: required(env, 'APP_API_QA_MANAGEMENT_BEARER'),
      memberBearer: required(env, 'APP_API_QA_MEMBER_BEARER'),
      kongOrigin, gatewayHost: plan.gatewayHost, callerPassword: required(env, 'APP_API_QA_CALLER_PASSWORD'),
      routeId, isolatedDatabaseUrl: required(env, 'APP_API_QA_RECEIPT_DATABASE_URL'),
      isolatedEncryptionKey: required(env, 'APP_API_RUNTIME_QA_SECRETS_ENCRYPTION_KEY'), worker,
    });
    console.log(JSON.stringify({ event: 'stage_one_handoff_acceptance_complete', ...result }));
  } finally {
    server.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
    await sql.end({ timeout: 2 });
  }
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(done => child.once('close', () => done()));
  child.kill('SIGTERM');
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 2000);
  try { await exited; } finally { clearTimeout(watchdog); }
}

try {
  await main(process.env);
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  console.error(/^Stage 1 receipt acceptance failed during [a-zA-Z0-9/ -]{1,80}$/.test(message)
    ? message : 'Stage 1 QA Job failed');
  process.exitCode = 1;
}
