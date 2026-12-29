import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './scoped-kong-fixture.js';
import { compileScopedKongRoute } from '../../src/lib/app-api/kong-route-spec.js';

const enabled = process.env.APP_API_SCOPED_LIVE;
test(
  'API2 and API3 through disposable PostgreSQL-backed Kong',
  { skip: enabled === undefined, timeout: 300000 },
  async (t) => {
    assert.equal(enabled, '1');
    const f = await fixture(t);
    const { legacy, prod, qa, aTest, aProd } = f;
    await f.publish('legacy');
    await f.expect(legacy, legacy.caller, 200);
    await f.rejectV2();
    await f.expect(prod, aTest, 404);
    await f.upgrade();
    await f.expect(legacy, legacy.caller, 200);
    await f.expect(prod, aTest, 404);
    for (const bad of [{ teamId: randomUUID() }, { gatewayEnvironmentId: randomUUID() }]) {
      assert.throws(() => compileScopedKongRoute({ ...prod.route, callers: [{ ...aTest.binding, ...bad }] }));
    }
    await f.publish('grant', prod);
    await f.expect(prod, aTest, 200);
    await f.expect(prod, aTest, 401, { badPassword: true });
    await f.expect(prod, aTest, 404, { method: 'POST' });
    for (const path of ['/internal/api/v1/wrong', prod.route.path + '/extra', prod.route.path + '?q=1']) {
      await f.expect(prod, aTest, 404, { path });
    }
    await f.expect(qa, aTest, 404);
    await f.expect(prod, aTest, 404, { host: 'other.gateway.internal' });
    await f.expect(prod, legacy.caller, 403);
    f.rejectPriorToken(legacy, prod);
    await f.negativeControls();
    const before = await f.pid();
    await f.continuous(async () => {
      await f.publish('add-target', prod, qa);
      await f.expect(qa, aProd, 503);
      await f.install(qa);
      await f.expect(qa, aProd, 200);
    });
    assert.equal(await f.pid(), before);
    await f.expect(prod, aProd, 403);
    await f.expect(qa, aTest, 403);
    await f.expect(prod, aTest, 200);
    await f.expect(qa, aProd, 200);
    f.rejectPriorToken(prod, qa);
    await f.publish(
      'share',
      { ...prod, route: { ...prod.route, callers: [aTest.binding, aProd.binding] } },
      qa,
    );
    await f.expect(prod, aProd, 200);
    await f.expect(prod, aTest, 200);
    await f.continuous(async () => {
      await f.publish('selective', prod, qa);
      await f.denied(prod, aProd, 403);
    }, 'all');
    await f.continuous(async () => {
      await f.publish('withdraw');
      await Promise.all([f.denied(prod, aTest, 404), f.denied(qa, aProd, 404)]);
      await f.withdraw();
    }, 'legacy');
    await f.reissue();
    await f.expect(legacy, legacy.caller, 200);
    assert.equal(await f.pid(), before);
  },
);
