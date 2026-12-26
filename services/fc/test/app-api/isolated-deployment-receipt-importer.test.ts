import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jwtVerify, SignJWT } from 'jose';
import postgres from 'postgres';
import { openBoundedPublisherDatabase } from '../../src/lib/app-api/bounded-publisher-postgres.js';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import {
  createDeploymentReceiptHandoff, qaCallerCredentialSha256, type ProviderCheckedDeployment,
} from '../../src/lib/app-api/deployment-receipt-handoff.js';
import {
  openIsolatedDeploymentReceiptImporter, parseIsolatedReceiptDatabaseUrl, type IsolatedDeploymentReceiptScope,
} from '../../src/lib/app-api/isolated-deployment-receipt-importer.js';
import { validatePublicKeyMetadata } from '../../src/lib/app-api/public-keys.js';
import { createQaAcceptanceManagement, createQaOperatorManagementRpc } from '../../src/lib/app-api/qa-acceptance-management.js';
import { verifyQaTargetReadiness, type QaTargetReadinessProof } from '../../src/lib/app-api/qa-deployment-receipt-probe.js';
import { stageOneRouteView } from '../../src/lib/app-api/stage-one.js';
import { seal } from '../../src/lib/provisioning/app-secrets.js';

const A = '2599f935-4f70-4090-9a2a-71fa42362699';
const B = '3bfbd199-a447-4f56-888a-b5b838211225';
const teamId = 'eda949d5-c0c8-42e5-a9d3-ffe07e02f8c9';
const sharedEnvironmentId = '0f2f0e5b-119d-4507-bc38-d73374e95f30';
const admin = '00000000-0000-4000-8000-000000000201';
const actor = '00000000-0000-4000-8000-000000000499';
const role = 'teamclu_stage_one_qa_receipts';
const rolePassword = 'synthetic-private-db-password';
const encryptionKey = Buffer.alloc(32, 82).toString('base64');
const fixturePassword = Buffer.alloc(32, 37).toString('base64url');
const initialEnvironmentId = 'a0000000-0000-4000-8000-000000000412';

test('isolated receipt DSN only accepts the dedicated role, DB name, and IPv4 loopback', () => {
  const db = 'teamclu_stage_one_qa_' + initialEnvironmentId.replaceAll('-', '');
  const dsn = `postgresql://${role}:${rolePassword}@127.0.0.1:5432/${db}`;
  assert.deepEqual(parseIsolatedReceiptDatabaseUrl(dsn, initialEnvironmentId), {
    database: db, password: rolePassword, port: 5432,
  });
  for (const url of [
    undefined, dsn.replace(role, 'teamclu_stage_one_qa_publisher'), dsn.replace(role, 'service_role'),
    dsn.replace('127.0.0.1', 'localhost'), dsn.replace('127.0.0.1', '[::1]'),
    dsn.replace(db, 'postgres'), dsn.replace(':5432', ':65536'), dsn + '?host=shared',
  ]) assert.throws(() => parseIsolatedReceiptDatabaseUrl(url, initialEnvironmentId), /Invalid isolated receipt database configuration/);
});

test('native isolated importer binds proof to local enrollment and consumes each exact attempt once', {
  skip: process.env.STAGE_ONE_BOUNDED_NATIVE_PG !== '1',
}, async () => {
  const port = await new Promise<number>((resolve, reject) => {
    const listener = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const address = listener.address();
      assert.ok(address && typeof address !== 'string');
      listener.close(error => error ? reject(error) : resolve(address.port));
    });
  });
  const directory = await mkdtemp(join(tmpdir(), 'stage-one-qa-receipt-pg-'));
  const pgData = join(directory, 'pg');
  const environmentId = randomUUID();
  const runId = randomUUID();
  const cutoff = new Date(Date.now() + 6 * 60_000).toISOString();
  const db = 'teamclu_stage_one_qa_' + environmentId.replaceAll('-', '');
  const dsn = `postgresql://${role}:${rolePassword}@127.0.0.1:${port}/${db}`;
  const operatorRole = 'teamclu_stage_one_qa_operator';
  const publisherRole = 'teamclu_stage_one_qa_publisher';
  const routeId = randomUUID();
  const credentialId = randomUUID();
  const kind = callerCredentialKind(environmentId, A);
  const encEnv = { APP_SECRETS_ENCRYPTION_KEY: encryptionKey };
  const ciphertext = seal(kind, fixturePassword, encEnv);
  const qaSigning = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const trustedIssuer = generateKeyPairSync('ed25519');
  const wrongIssuer = generateKeyPairSync('ed25519');
  const localPem = qaSigning.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyId = B + '-v1';
  const { thumbprint } = validatePublicKeyMetadata({
    environmentId, teamId, appId: B, keyId, revision: 1, publicKeyPem: localPem,
  });
  const scope: IsolatedDeploymentReceiptScope = {
    runId, environmentId, sharedEnvironmentId, teamId, expiresAt: cutoff,
    callerOperationId: randomUUID(), targetOperationId: randomUUID(),
    caller: {
      appId: A, attemptId: randomUUID(), fcEndpoint: 'https://qa-a.cn-hangzhou-vpc.fcapp.run',
      credentialId, credentialSha256: qaCallerCredentialSha256(fixturePassword),
    },
    target: { appId: B, attemptId: randomUUID(), fcEndpoint: 'https://qa-b.cn-hangzhou-vpc.fcapp.run', keyThumbprint: thumbprint },
  };
  const aDeploy: ProviderCheckedDeployment = {
    appId: A, teamId, attemptId: scope.caller.attemptId, operationId: scope.callerOperationId,
    functionName: 'fixture-a', appRevision: 'a'.repeat(40), buildRevision: 'a'.repeat(40), fcEndpoint: scope.caller.fcEndpoint,
    evidence: { functionId: 'fixture-a', deployMarker: 'a'.repeat(32), artifactKind: 'image-sha256', artifactIdentity: '9'.repeat(64) },
    caller: { id: credentialId, revision: 1, credentialSha256: scope.caller.credentialSha256 }, signingKey: null,
  };
  const bDeploy: ProviderCheckedDeployment = {
    appId: B, teamId, attemptId: scope.target.attemptId, operationId: scope.targetOperationId,
    functionName: 'fixture-b', appRevision: 'b'.repeat(40), buildRevision: 'b'.repeat(40), fcEndpoint: scope.target.fcEndpoint,
    evidence: { functionId: 'fixture-b', deployMarker: 'b'.repeat(32), artifactKind: 'fc-zip-checksum', artifactIdentity: '1234' },
    caller: null, signingKey: { keyId, revision: 1, thumbprint },
  };
  const { callerOperationId: _callerOperation, targetOperationId: _targetOperation, ...handoffScope } = scope;
  const signer = createDeploymentReceiptHandoff(handoffScope);
  const sign = (deployment: ProviderCheckedDeployment) => signer.sign(deployment, trustedIssuer.privateKey);
  const aReceipt = sign(aDeploy);
  const bReceipt = sign(bDeploy);
  const alteredB = sign({ ...bDeploy, evidence: { ...bDeploy.evidence, artifactIdentity: '9999' } });
  const errors = { receipt: /Isolated deployment receipt rejected/, readiness: /Isolated target readiness rejected/ };
  const opts = { dsn, scope, publicKey: trustedIssuer.publicKey, isolatedEncryptionKey: encryptionKey };
  const pgArgs = ['-h', '127.0.0.1', '-p', String(port)];
  const command = (name: string, args: string[]) => execFileSync(name, args, { encoding: 'utf8', timeout: 15000 });
  const psql = (...args: string[]) => command('psql', [...pgArgs, '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', db, ...args]).trim();
  const counts = () => psql('-c', `select count(*) from amux.app_api_stage_one_deploy_receipts;
    select count(*) from amux.app_lifecycle_operations; select generation from amux.app_api_environments;`);
  let started = false;
  let importer: Awaited<ReturnType<typeof openIsolatedDeploymentReceiptImporter>> | undefined;
  let limitedDb: ReturnType<typeof postgres> | undefined;
  let operatorDb: ReturnType<typeof postgres> | undefined;
  let publisher: Awaited<ReturnType<typeof openBoundedPublisherDatabase>> | undefined;
  try {
    command('initdb', ['-D', pgData, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
    const hba = join(pgData, 'pg_hba.conf');
    const scram = [role, operatorRole, publisherRole].map(user => `host all ${user} 127.0.0.1/32 scram-sha-256\n`).join('');
    await writeFile(hba, scram + await readFile(hba, 'utf8'));
    command('pg_ctl', ['-D', pgData, '-l', join(directory, 'pg.log'), '-o', `-h 127.0.0.1 -p ${port} -k ''`, '-w', 'start']);
    started = true;
    command('createdb', [...pgArgs, db]);
    for (const file of ['current-schema.sql', 'authorization-schema.sql', 'kong/receipt-schema.sql']) {
      psql('-f', fileURLToPath(new URL(`../fixtures/app-api-stage-one/${file}`, import.meta.url)));
    }
    psql('-c', `delete from amux.apps;
      insert into public.orgs values ('${teamId}');
      insert into amux.teams(id,oid) values ('${teamId}','${teamId}');
      insert into amux.actors(id,team_id,user_id,actor_type) values ('${actor}','${teamId}','${admin}','member');
      insert into amux.members values ('${actor}','active');
      insert into amux.apps(id,team_id,org_id,created_by_actor_id,app_code,fc_status)
        values ('${A}','${teamId}','${teamId}','${actor}','a-111111111111','deploying'),
          ('${B}','${teamId}','${teamId}','${actor}','a-222222222222','deploying');`);
    for (const file of [
      '20261005000000_app_undeploy_lifecycle', '20261125200000_app_platform_p2_expand',
      '20261223080000_app_api_stage_one_foundations', '20261223090000_app_api_stage_one',
      '20261223091000_app_api_stage_one_fencing', '20261223100000_app_api_stage_one_deploy_receipts',
    ]) psql('-f', fileURLToPath(new URL(`../../../supabase/migrations/${file}.sql`, import.meta.url)));
    const signingEnrollment = (pem: string) => `insert into amux.app_api_signing_keys
      (environment_id,team_id,app_id,key_id,public_key_pem)
      values ('${environmentId}','${teamId}','${B}','${keyId}','${pem}')`;
    psql('-c', `create role ${publisherRole} login password '${rolePassword}' valid until '${cutoff}';
      create role ${operatorRole} login password '${rolePassword}' valid until '${cutoff}';
      create role ${role} login password '${rolePassword}' valid until '${cutoff}';
      insert into amux.app_api_environments(id,name) values ('${environmentId}','receipt-native-test');
      insert into amux.app_secrets(app_id,kind,ciphertext) values ('${A}','${kind}','${ciphertext}');
      insert into amux.app_api_callers(id,environment_id,team_id,app_id,username,secret_kind)
        values ('${credentialId}','${environmentId}','${teamId}','${A}','app-${credentialId}','${kind}');
      ${signingEnrollment(localPem)};`);
    psql('-v', `environment_id=${environmentId}`, '-v', `run_id=${runId}`,
      '-v', `caller_app_id=${A}`, '-v', `target_app_id=${B}`, '-v', 'first_generation=3', '-v', 'second_generation=4',
      '-v', `cutoff=${cutoff}`, '-f', fileURLToPath(new URL('../../sql/bounded-publisher-bootstrap.sql', import.meta.url)));
    psql('-v', `caller_operation_id=${scope.callerOperationId}`, '-v', `target_operation_id=${scope.targetOperationId}`,
      '-v', `caller_attempt_id=${scope.caller.attemptId}`, '-v', `target_attempt_id=${scope.target.attemptId}`,
      '-v', `admin_user_id=${admin}`, '-f', fileURLToPath(new URL('../../sql/isolated-deployment-receipt-bootstrap.sql', import.meta.url)));
    psql('-v', `manager_user_id=${admin}`, '-v', `route_id=${routeId}`,
      '-f', fileURLToPath(new URL('../../sql/qa-handoff-operator-bootstrap.sql', import.meta.url)));

    await assert.rejects(openIsolatedDeploymentReceiptImporter({ ...opts, scope: { ...scope, runId: randomUUID() } }), /database scope unavailable/);
    await assert.rejects(openIsolatedDeploymentReceiptImporter({ ...opts, scope: { ...scope, targetOperationId: randomUUID() } }), /database scope unavailable/);
    limitedDb = postgres(dsn, { fetch_types: false, max: 1 });
    await assert.rejects(limitedDb`select from amux.app_secrets`, { code: '42501' });
    await assert.rejects(limitedDb`update teamclu_stage_one_qa.receipt_scope set readiness_confirmed=true`, { code: '42501' });

    let mode: 'forged' | 'stale' | 'allowed' = 'forged';
    const observations: string[] = [];
    importer = await openIsolatedDeploymentReceiptImporter({
      ...opts,
      async checkTargetReadiness(receipt) {
        if (mode === 'forged') return { proof: {} as QaTargetReadinessProof, currentReceipt: bReceipt };
        const issuedAt = Math.floor(Date.now() / 1000);
        const token = await new SignJWT({ appId: B, originHost: new URL(scope.target.fcEndpoint).hostname })
          .setProtectedHeader({ alg: 'HS256' }).setIssuedAt(issuedAt).setExpirationTime(issuedAt + 60)
          .sign(Buffer.alloc(32, 7));
        const proof = await verifyQaTargetReadiness(receipt, {
          bSigningPrivateKey: qaSigning.privateKey, nativeOriginToken: token,
          fetcher: async (url, init) => {
            assert.equal(url, scope.target.fcEndpoint + '/internal/api/v1/stage-one-qa');
            const headers = new Headers(init?.headers);
            const upstream = headers.get('x-teamclu-origin-token');
            if (!headers.has('x-teamclu-origin-authorization')) {
              observations.push('missing native');
              return Response.json({ errorMessage: 'the jwt token is missing' }, { status: 400, headers: { 'x-fc-request-id': 'fixture' } });
            }
            assert.equal(headers.get('x-teamclu-origin-authorization'), 'Bearer ' + token);
            if (!upstream || upstream === 'invalid.jwt.value') {
              observations.push(upstream ? 'invalid app' : 'missing app');
              return Response.json({ ok: false }, { status: 401 });
            }
            observations.push('valid');
            const verified = await jwtVerify(upstream, qaSigning.publicKey, { algorithms: ['RS256'], audience: B });
            assert.equal(verified.payload.consumername, A);
            return Response.json({ ok: true, callerAppId: A, targetAppId: B, publicKeyThumbprint: thumbprint, basicCredentialsAbsent: true });
          },
        });
        return { proof, currentReceipt: mode === 'stale' ? alteredB : bReceipt };
      },
    });
    await assert.rejects(importer.confirmTargetReadiness(bReceipt), errors.readiness);
    for (const rejected of [
      signer.sign(aDeploy, wrongIssuer.privateKey),
      sign({ ...aDeploy, operationId: randomUUID() }),
      { ...aReceipt, receipt: { ...aReceipt.receipt, runId: randomUUID() } },
      { ...aReceipt, receipt: { ...aReceipt.receipt, fcEndpoint: scope.target.fcEndpoint } },
    ]) await assert.rejects(importer.importReceipt(rejected), errors.receipt);
    psql('-c', `update amux.app_secrets set ciphertext='${seal(kind, Buffer.alloc(32, 1).toString('base64url'), encEnv)}' where app_id='${A}'`);
    await assert.rejects(importer.importReceipt(aReceipt), errors.receipt);
    psql('-c', `update amux.app_secrets set ciphertext='${ciphertext}' where app_id='${A}'`);
    const foreignPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    psql('-c', `delete from amux.app_api_signing_keys; ${signingEnrollment(foreignPem)}`);
    await assert.rejects(importer.importReceipt(bReceipt), errors.receipt);
    psql('-c', `delete from amux.app_api_signing_keys; ${signingEnrollment(localPem)}`);
    assert.equal(counts(), '0\n0\n0');
    assert.equal(psql('-c', 'select count(*) from amux.apps where fc_status = \'deploying\' and deploy_token is null'), '2');

    psql('-c', `update teamclu_stage_one_qa.receipt_scope set admin_user_id='${randomUUID()}' where app_id='${A}'`);
    await assert.rejects(importer.importReceipt(aReceipt), errors.receipt);
    assert.equal(counts(), '0\n0\n0');
    assert.equal(psql('-c', 'select count(*) from amux.apps where deploy_attempt_id is not null or deploy_token is not null'), '0');
    psql('-c', `update teamclu_stage_one_qa.receipt_scope set admin_user_id='${admin}' where app_id='${A}'`);

    const secondImporter = await openIsolatedDeploymentReceiptImporter(opts);
    try {
      const [first, retry] = await Promise.all([importer.importReceipt(aReceipt), secondImporter.importReceipt(aReceipt)]);
      assert.deepEqual(first, { appId: A, attemptId: scope.caller.attemptId, operationId: scope.callerOperationId, appRevision: aDeploy.appRevision });
      assert.deepEqual(retry, first);
    } finally {
      await secondImporter.close();
    }
    assert.equal(psql('-c', `select caller_ciphertext_hash from amux.app_api_stage_one_deploy_receipts where app_id='${A}'`),
      createHash('sha256').update(ciphertext).digest('hex'));
    assert.equal(psql('-c', 'select deployed_attempt_id from amux.app_api_callers'), scope.caller.attemptId);
    const importedB = await importer.importReceipt(bReceipt);
    const routeWrite = `select amux.app_api_stage_one_put_route('${admin}','${environmentId}','${B}','${routeId}',
      0, '{"method":"GET","path":"/internal/api/v1/stage-one-qa","enabled":true,"callerAppIds":["${A}"]}',
      'native-importer-test')`;
    const publisherSource = `select jsonb_array_length(amux.app_api_stage_one_publisher_source('${environmentId}',3)->'routes')`;
    assert.equal(psql('-c', `begin; ${routeWrite}; ${publisherSource}; rollback;`).split('\n').at(-2), '0');
    assert.equal(psql('-c', 'select (deployed_revision is null)::text from amux.app_api_signing_keys'), 'true');
    assert.equal(counts(), '2\n2\n2');
    await assert.rejects(importer.importReceipt(alteredB), errors.receipt);
    await assert.rejects(importer.confirmTargetReadiness(bReceipt), errors.readiness);
    mode = 'stale';
    await assert.rejects(importer.confirmTargetReadiness(bReceipt), errors.readiness);
    assert.equal(psql('-c', 'select (deployed_revision is null)::text from amux.app_api_signing_keys'), 'true');
    mode = 'allowed';
    assert.deepEqual(await importer.confirmTargetReadiness(bReceipt), importedB);
    assert.deepEqual(await importer.confirmTargetReadiness(bReceipt), importedB);
    assert.deepEqual(observations, ['valid', 'missing app', 'invalid app', 'missing native', 'valid', 'missing app', 'invalid app', 'missing native']);
    assert.equal(psql('-c', 'select deployed_app_revision from amux.app_api_signing_keys'), bDeploy.appRevision);
    assert.equal(psql('-c', "select count(*) from amux.app_lifecycle_operations where status='succeeded' and not in_flight and token is null"), '2');
    assert.equal(counts(), '2\n2\n2');
    const operator = postgres(dsn.replace(role, operatorRole), { fetch_types: false, prepare: false, max: 1 });
    operatorDb = operator;
    const base = { p_target_app_id: B, p_environment_id: environmentId, p_caller_user_id: admin };
    const listOp = 'app_api_stage_one_list_routes';
    const putOp = 'app_api_stage_one_put_route';
    const manage = createQaOperatorManagementRpc(operator, runId);
    async function release(generation: number, run = runId) {
      const [row] = await operator`select teamclu_stage_one_qa.operator_release(${run}::uuid, ${generation}::bigint) as value`;
      return row.value;
    }
    const grant = {
      ...base, p_expected_version: 0, p_route_id: routeId, p_idempotency_key: `grant-${runId}`,
      p_input: { method: 'GET', path: '/internal/api/v1/stage-one-qa', enabled: true, callerAppIds: [A] },
    };
    const disable = {
      ...grant, p_expected_version: 1, p_idempotency_key: `disable-${runId}`,
      p_input: { ...grant.p_input, enabled: false, callerAppIds: [] },
    };
    await assert.rejects(operator`select from amux.app_secrets`, { code: '42501' });
    await assert.rejects(operator`select from amux.app_api_gateway_releases`, { code: '42501' });
    await assert.rejects(operator`select teamclu_stage_one_qa.receipt_rpc('enrollment', '{}'::jsonb, null, null)`, { code: '42501' });
    await assert.rejects(operator`update teamclu_stage_one_qa.operator_scope set route_id = ${randomUUID()}::uuid`, { code: '42501' });
    await assert.rejects(manage(listOp, { ...base, p_caller_user_id: randomUUID() }), { code: 'PT403' });
    await assert.rejects(manage(putOp, { ...grant, p_route_id: randomUUID() }), { code: 'PT403' });
    await assert.rejects(manage(putOp, { ...grant, p_caller_user_id: randomUUID() }), { code: 'PT403' });
    await assert.rejects(manage(putOp, { ...grant, p_target_app_id: A }), { code: 'PT403' });
    await assert.rejects(manage(putOp, { ...grant, p_environment_id: sharedEnvironmentId }), { code: 'PT403' });
    await assert.rejects(createQaOperatorManagementRpc(operator, randomUUID())(putOp, grant), { code: 'PT403' });
    await assert.rejects(manage(putOp, disable), { code: 'PT403' });
    const memberUserId = randomUUID();
    const management = createQaAcceptanceManagement({
      environmentId, routeId, managerUserId: admin, memberUserId, cutoff, createRpc: () => manage,
      fetcher: async (url, options) => {
        assert.equal(url, 'https://api.dev.teamclu.cn/v1/auth/identities');
        const authorization = new Headers(options?.headers).get('authorization');
        if (authorization !== 'Bearer qa-manager' && authorization !== 'Bearer qa-member') return new Response(null, { status: 401 });
        return Response.json({ items: [{ userId: authorization === 'Bearer qa-manager' ? admin : memberUserId, isCurrent: true }] });
      },
    });
    const routeCollection = `/v1/apps/${B}/internal-api/routes`;
    async function assertEmptyManagement() {
      const response = await management.request(`${routeCollection}?environmentId=${environmentId}`, {
        headers: { Authorization: 'Bearer qa-manager' },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { items: [], nextCursor: null });
    }
    await assertEmptyManagement();
    assert.equal((await management.request(`${routeCollection}/${routeId}`, {
      method: 'PUT', headers: { Authorization: 'Bearer qa-member', 'Content-Type': 'application/json', 'Idempotency-Key': `member-${runId}` },
      body: JSON.stringify({ ...grant.p_input, environmentId, expectedVersion: 0 }),
    })).status, 403);
    await assertEmptyManagement();
    assert.deepEqual(await manage(listOp, base), []);
    assert.equal(counts(), '2\n2\n2');
    assert.equal(await release(3), null);
    const grantResult = stageOneRouteView(await manage(putOp, grant));
    assert.equal(grantResult.desiredGeneration, 3);
    assert.equal(grantResult.version, 1);
    assert.deepEqual(await manage(putOp, grant), grantResult);
    assert.deepEqual(await manage(listOp, base), [grantResult]);
    assert.equal(psql('-c', publisherSource), '1');
    assert.equal(psql('-c', "select string_agg(state, ',' order by generation) from amux.app_api_jobs"), 'superseded,superseded,queued');
    assert.equal(await release(3), null);

    const bounded = await openBoundedPublisherDatabase(dsn.replace(role, publisherRole), {
      environmentId, runId, cutoff, callerAppId: A, targetAppId: B, generations: [3, 4],
    });
    publisher = bounded;
    const publish = (operation: string, args: object) => bounded.rpc(`app_api_stage_one_publisher_${operation}`, {
      p_environment_id: environmentId, ...args,
    });
    async function publishGeneration(generation: number, snapshotHash: string) {
      const [job] = await publish('claim', { p_owner: runId, p_lease_seconds: 30 }) as {
        id: string; lease_token: string; generation: number;
      }[];
      assert.equal(job.generation, generation);
      const lease = { p_job_id: job.id, p_generation: generation, p_lease_token: job.lease_token };
      const snapshot = await publish('snapshot', lease) as { routes: unknown[]; callers: unknown[] };
      assert.equal(snapshot.routes.length, generation === 3 ? 1 : 0);
      assert.equal(await publish('prepare', { ...lease, p_snapshot_hash: snapshotHash }), true);
      assert.equal(await release(generation), null);
      assert.equal(await publish('finish', { ...lease, p_success: true, p_snapshot_hash: snapshotHash }), true);
      const { acknowledgedAt, ...row } = await release(generation);
      assert.ok(Number.isFinite(Date.parse(acknowledgedAt)));
      assert.deepEqual(row, {
        environmentId, publisherInstance: runId, jobId: job.id, generation, targetAppId: B, snapshotHash,
      });
    }
    await publishGeneration(3, 'a'.repeat(64));
    assert.equal(await release(3, randomUUID()), null);
    assert.equal(await release(4), null);
    assert.equal(await release(2), null);
    const disableResult = stageOneRouteView(await manage(putOp, disable));
    assert.equal(disableResult.desiredGeneration, 4);
    assert.equal(disableResult.version, 2);
    assert.deepEqual(await manage(putOp, disable), disableResult);
    assert.deepEqual(await manage(listOp, base), [disableResult]);
    await publishGeneration(4, 'b'.repeat(64));
    assert.equal(psql('-c', 'select count(*) from amux.app_api_gateway_releases'), '2');

    psql('-c', "update teamclu_stage_one_qa.run_scope set cutoff = clock_timestamp() - interval '1 second'");
    await assert.rejects(importer.importReceipt(aReceipt), errors.receipt);
    await assert.rejects(importer.confirmTargetReadiness(bReceipt), errors.readiness);
    await assert.rejects(manage(listOp, base), { code: 'PT403' });
    assert.equal(await release(3), null);
    assert.equal(await release(4), null);
    assert.equal(counts(), '2\n2\n4');
  } finally {
    await operatorDb?.end({ timeout: 1 });
    await publisher?.close();
    await limitedDb?.end({ timeout: 1 });
    await importer?.close();
    try {
      if (started) command('pg_ctl', ['-D', pgData, '-m', 'immediate', '-w', 'stop']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
