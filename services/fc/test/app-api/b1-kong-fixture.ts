import { createB1DenialController } from '../../src/lib/app-api/b1-denial.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { platform } from './b1-kong-pg.js';
import { startProxy } from './b1-kong-proxy.js';
import { startEvidence } from './b1-kong-evidence.js';
import { issueKeys } from './b1-kong-writer.js';
import { deployPair, startUndeploy, finishUndeploy } from './b1-kong-deploy.js';
import { prepareB1Grant, revokeB1Grant } from '../../src/lib/app-api/b1-grants.js';
import { settleB1Withdrawal, createB1AckReader } from '../../src/lib/app-api/b1-withdrawal.js';
import { createScopedWithdrawalController } from '../../src/lib/app-api/scoped-withdrawal.js';
import { createDirectController } from '../../src/lib/app-api/direct-kong-controller.js';
import { createKongAdminAdapter } from '../../src/lib/app-api/kong-admin.js';
import { parseScopedManifest, type ScopedAttempt } from '../../src/lib/app-api/scoped-projection.js';

type JointSample = {
  phase: string;
  requestId: string;
  callerEnv: string;
  targetEnv: string;
  gateway: string;
  attempt: string;
  generation: string;
  desired: string;
  applied: string;
  status: number;
  hits: number;
  elapsedMs: number;
  instance: string;
};
type JointReceipt = {
  siblingFailures: number;
  deniedUpstreamHits: number;
  restartCount: number;
  samples: JointSample[];
};

export async function startJointFixture(t: TestContext) {
  assert.equal(process.env.APP_API_SCOPED_LIVE, '1');
  const previous = process.env.APP_SECRETS_ENCRYPTION_KEY;
  process.env.APP_SECRETS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  const keys = new Map<string, string>();
  t.after(() => {
    keys.clear();
    if (previous === undefined) delete process.env.APP_SECRETS_ENCRYPTION_KEY;
    else process.env.APP_SECRETS_ENCRYPTION_KEY = previous;
  });
  const { query, ids, transaction, rpc } = await platform(t);
  const proxy = await startProxy(t);
  const pid = await proxy.pid();
  const instance = createHash('sha256').update(pid).digest('hex').slice(0, 16);
  const { actorId, teamId, callerAppId, targetAppId, path, operationId, gateway } = ids;
  const tx = { query, actorId, teamId };
  const receipt: JointReceipt = { siblingFailures: 0, deniedUpstreamHits: 0, restartCount: 0, samples: [] };
  let phase = 'initial',
    started = performance.now(),
    desired = '0',
    applied = '0';
  async function generations() {
    const row = (
      await query(
        'select generation::text as desired,applied_generation::text as applied from amux.app_api_environments where id=$1',
        [gateway],
      )
    ).rows[0];
    desired = row.desired;
    applied = row.applied ?? '0';
  }
  // Report sibling probes sent before the commit relative to the same origin.
  function committed() {
    const now = performance.now();
    for (const row of receipt.samples) {
      if (row.phase === phase + '-sibling') row.elapsedMs -= Math.round(now - started);
    }
    started = now;
  }
  async function sample(
    a: ScopedAttempt,
    opts: Parameters<typeof proxy.send>[1] = {},
    label = phase,
    target = a,
  ) {
    const sentAt = performance.now();
    const versions = { desired, applied };
    const result = await proxy.send(a, opts);
    if (result.status !== 200) receipt.deniedUpstreamHits += result.hits;
    receipt.samples.push({
      phase: label,
      callerEnv: a.callerAppEnvironmentId,
      targetEnv: target.targetAppEnvironmentId,
      gateway,
      attempt: target.attemptId,
      generation: target.targetGeneration,
      ...versions,
      instance,
      elapsedMs: Math.round(sentAt - started),
      ...result,
    });
    return result.status;
  }
  let original: ScopedAttempt, sibling: ScopedAttempt;
  const revoked = new Map<string, ScopedAttempt>();
  const evidence = await startEvidence(t, gateway, query, keys, pid, async (input) => {
    assert.equal(input.challenge.role, 'caller');
    assert.equal(input.challenge.reservationId, original.caller.reservationId);
    assert.equal(await proxy.pid(), pid);
    const status = await sample(original);
    assert.equal(status, 404);
    // A missing route alone cannot demonstrate that the old password was evicted.
    const rejected = await sample(original, { host: sibling.gatewayHost }, 'retire-credential', sibling);
    assert.equal(rejected, 401);
    return {
      ...input,
      references: 0,
      newRequestsDenied: true,
      canSign: false,
      mounted: false,
      cacheDrained: true,
    };
  }, async input => {
    const c = input.challenge;
    const a = revoked.get(c.edgeId);
    assert(a && c.gatewayHost === a.gatewayHost && c.method === a.method && c.path === a.path &&
      c.callerReservationId === a.caller.reservationId && c.targetAppEnvironmentId === a.targetAppEnvironmentId &&
      c.callerAppEnvironmentId === a.callerAppEnvironmentId);
    assert.equal(await proxy.pid(), pid);
    const { status, hits } = await proxy.send(a);
    return { ...input, status, upstreamHits: hits };
  });
  const denials = createB1DenialController(rpc, gateway, evidence.probes);
  const origin = 'http://127.0.0.1:19541';
  function admin(hooks?: { beforeMutation(): Promise<void>; afterMutation(): Promise<void> }) {
    return createKongAdminAdapter(
      gateway,
      origin,
      async (url, init) => {
        assert.equal(new URL(url).origin, origin);
        const writes = init.method !== 'GET' && !!init.method;
        if (writes) assert(hooks);
        const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(6000) });
        if (writes) await hooks!.afterMutation();
        return res;
      },
      async () => {
        if (!hooks) throw Error('reader');
        await hooks.beforeMutation();
      },
    );
  }
  let candidates: ScopedAttempt[] = [];
  let late: Record<string, unknown> | undefined;
  const controller = createDirectController(
    {
      APP_API_STAGE_ONE_ENABLED: 'true',
      APP_API_DIRECT_KONG_ENABLED: 'true',
      APP_API_GATEWAY_ENVIRONMENT_ID: gateway,
      APP_API_SCOPED_KONG_ENABLED: 'true',
      APP_SECRETS_ENCRYPTION_KEY: process.env.APP_SECRETS_ENCRYPTION_KEY,
    },
    {
      async rpc(name, args) {
        const result = await rpc(name, args);
        if (name === 'app_api_finish_scoped_projection' && result === true) late ??= structuredClone(args);
        return result;
      },
      admin,
      reader: () => admin(),
      scoped: evidence.observer,
      async checkKeys(legacy) {
        assert.equal(legacy.length, 0);
        for (const a of candidates) assert(keys.has(a.targetPublicKey.keyId));
      },
      async prepareOrigins(origins, lease) {
        for (const row of origins) {
          await lease.current();
          const a = candidates.find((v) => v.requestId === row.requestId);
          assert(a && a.upstreamOrigin === row.upstreamOrigin && a.attemptId === row.attemptId);
          await proxy.register(a);
        }
      },
    },
  )!;
  async function manifest() {
    await generations();
    candidates = parseScopedManifest(
      await rpc('app_api_scoped_manifest', { p_gateway: gateway, p_generation: desired }),
      gateway,
      desired,
    );
  }
  async function publish() {
    await manifest();
    await controller.runOnce();
    await generations();
    assert.equal(applied, desired, 'gateway generation must be confirmed');
    assert.equal(await proxy.pid(), pid);
  }
  const grant = async (ce: string, te: string) => {
    const edge = await transaction(true, () =>
      prepareB1Grant(
        tx,
        {
          callerAppId,
          targetAppId,
          path,
          operationId,
          method: 'GET',
          callerAppEnvironmentId: ce,
          targetAppEnvironmentId: te,
        },
        randomUUID(),
      ),
    );
    committed();
    await transaction(false, () => issueKeys(query, keys, proxy.install));
    await transaction(false, () => deployPair(query, edge, te === ids.bp ? 'prod' : 'test'));
    await evidence.capture(ce, proxy.capture);
    if (!original || te !== ids.bp) await evidence.capture(te, proxy.capture);
    await manifest();
    const a = candidates.find((v) => v.edgeId === edge);
    assert(a);
    return a;
  };
  async function stable(a: ScopedAttempt, expected: number, count = 1) {
    let streak = 0,
      first = -1,
      begin = -1;
    const until = started + 60000;
    while (performance.now() < until) {
      const time = performance.now();
      const status = await sample(a);
      if (status === expected) {
        if (!streak) begin = Math.round(time - started);
        if (first < 0) first = begin;
        if (++streak === count) {
          t.diagnostic(JSON.stringify({ phase, expected, first, stable: begin, count }));
          return;
        }
      } else {
        assert.ok(
          expected === 200 ? [401, 403, 404, 503].includes(status) : status === 200,
          'unexpected transition ' + status,
        );
        streak = 0;
      }
      await delay(Math.max(0, 200 - (performance.now() - time)));
    }
    throw Error('convergence timeout ' + phase);
  }
  async function continuous(
    name: string,
    sibling: ScopedAttempt,
    action: () => Promise<void>,
    another?: ScopedAttempt,
  ) {
    phase = name;
    started = performance.now();
    let done = false,
      count = 0;
    const loop = (async () => {
      do {
        const time = performance.now();
        const statuses = await Promise.all(
          (another ? [sibling, another] : [sibling]).map((a) => sample(a, {}, name + '-sibling')),
        );
        receipt.siblingFailures += statuses.filter((s) => s !== 200).length;
        count++;
        await delay(Math.max(0, 200 - (performance.now() - time)));
      } while (!done);
    })();
    loop.catch(() => {});
    try {
      await action();
    } finally {
      done = true;
      await loop;
    }
    assert(count > 0);
    assert.equal(await sample(sibling, {}, name + '-sibling'), 200);
  }
  async function revoke(a: ScopedAttempt, expected: number) {
    assert(await transaction(true, () => revokeB1Grant(tx, a.edgeId)));
    committed();
    await generations();
    const results = await Promise.allSettled([publish(), stable(a, expected, 10)]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    assert.equal(await sample(a), expected);
    revoked.set(a.edgeId, a);
    const status = () => rpc('app_api_b1_grant_status', {
      actor_id: actorId, target_app_id: targetAppId, target_app_environment_id: a.targetAppEnvironmentId, edge_id: a.edgeId,
    });
    assert.equal(await status(), 'revoking');
    assert.ok(await denials.runOnce());
    assert.equal(await status(), 'denial_verified');
  }
  return {
    async run() {
      original = await grant(ids.at, ids.bp);
      assert.equal(await sample(original), 404);
      phase = 'first';
      await publish();
      await stable(original, 200);
      assert.equal(await sample(original, { badPassword: true }, 'bad-password'), 401);
      for (const opts of [{ method: 'POST' }, { path: path + '/extra' }, { host: 'unknown.gateway.test' }])
        assert.equal(await sample(original, opts, 'wrong-' + Object.keys(opts)[0]), 404);

      await continuous('add-key', original, async () => {
        sibling = await grant(ids.ap, ids.bt);
        await publish();
        await stable(sibling, 200);
      });
      assert.equal(keys.size, 2);
      assert.equal(await sample(sibling, { host: original.gatewayHost }, 'unauthorized', original), 403);
      let shared!: ScopedAttempt;
      await continuous(
        'share',
        sibling,
        async () => {
          shared = await grant(ids.ap, ids.bp);
          assert.notEqual(shared.callerDeploymentId, sibling.callerDeploymentId);
          assert.equal(shared.caller.reservationId, sibling.caller.reservationId);
          sibling = candidates.find(candidate => candidate.edgeId === sibling.edgeId)!;
          assert.equal(sibling.callerDeploymentId, shared.callerDeploymentId);
          await publish();
          await stable(shared, 200);
          assert.equal(await sample(original), 200);
        },
        original,
      );
      await continuous('selective', sibling, () => revoke(shared, 403), original);
      assert.equal(await sample(original), 200);
      await continuous('last', sibling, () => revoke(original, 404));
      assert(late);
      assert.equal(await rpc('app_api_finish_scoped_projection', late), false);
      await generations();
      assert.equal(desired, applied);
      assert.equal(await sample(original), 404);
      await continuous('retire', sibling, async () => {
        const key = await transaction(false, () => startUndeploy(query, ids.at));
        committed();
        const ack = createB1AckReader(rpc);
        assert.equal(await ack(key, gateway), false);
        await publish();
        const withdrawal = createScopedWithdrawalController({
          gatewayEnvironmentId: gateway,
          async rpc(name, args) {
            const result = await rpc(name, args);
            if (name === 'app_api_confirm_scoped_withdrawal' && result === false) {
              const { rows } = await query(
                'select $1::timestamptz < published_at as early from amux.app_api_withdrawal_proofs where proof=$2::jsonb',
                [args.observed_at, JSON.stringify(args.proof)],
              );
              t.diagnostic('withdraw observation predates publication: ' + (rows[0]?.early === true));
            }
            return result;
          },
          reader: () => admin(),
          probes: evidence.probes,
          report: (r) => t.diagnostic('withdraw ' + r.stage),
        });
        // A fresh database publication may still be ahead of the observer clock.
        const deadline = performance.now() + 10000;
        while ((await settleB1Withdrawal(key, gateway, withdrawal, ack)) === 'pending') {
          assert(performance.now() < deadline, 'withdrawal did not converge');
          await delay(200);
        }
        await transaction(false, () => finishUndeploy(query, key));
        assert.equal(await ack(key, gateway), false);
      });
      await continuous('reissue', sibling, async () => {
        const next = await grant(ids.at, ids.bp);
        assert.notEqual(next.caller.reservationId, original.caller.reservationId);
        assert.notEqual(next.caller.secretId, original.caller.secretId);
        assert(proxy.passwordChanged(original, next));
        await publish();
        await stable(next, 200);
        assert.equal(await sample(original, {}, 'retired-password'), 401);
      });
      receipt.restartCount = Number((await proxy.pid()) !== pid);
      return receipt;
    },
  };
}
