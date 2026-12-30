import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerCredentialKind } from '../../src/lib/app-api/caller-credentials.js';
import { open } from '../../src/lib/provisioning/app-secrets.js';
import { encryptionKey, fixture, id, token } from './catalog-access-fixture.js';

const operation = 'operations/' + id(5);
const own = 'access/' + id(5);
const versions = { expectedBindingVersion: 1, expectedRouteVersion: 3 };
const query = '?expectedBindingVersion=1&expectedRouteVersion=3';

test('provider preview, bind, grant and retire use the same operation and trusted actor, sealing only grants', async t => {
  encryptionKey(t);
  const { calls, request } = fixture();
  for (const [path, action] of [['preview','preview'], ['bind','bind'], ['grants','grant'], ['retire','retire']]) {
    const body = action === 'preview' ? undefined : { ...versions, ...(action === 'grant' && { callerAppId: id(2) }) };
    const res = await request(operation + '/' + path, body ? 'POST' : 'GET', body);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /no-store/);
    const json = await res.json() as any;
    assert.deepEqual(json.callerAppIds, [id(2),id(7)]);
    assert.equal(json.ciphertext, undefined);
    const { p_ciphertexts, ...rpc } = calls.at(-1);
    assert.deepEqual(rpc, { name: 'app_api_operation', p_action: action, p_app_id: id(1), p_caller_user_id: id(4),
      p_input: { operationId: id(5), gatewayEnvironmentId: id(3), ...(body && { ...body, idempotencyKey: 'key' }) } });
    if (action === 'grant') assert.equal(open(callerCredentialKind(id(3), id(2)), p_ciphertexts[id(2)]).length, 43);
    else assert.deepEqual(p_ciphertexts, {});
  }
});

test('caller preview and withdrawal expose only self, provider revoke addresses one caller', async () => {
  const { calls, request } = fixture();
  for (const method of ['GET','DELETE']) {
    const res = await request(own + (method === 'GET' ? '' : query), method);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { operationId: id(5), state: 'active', bindingVersion: 1, routeVersion: 3, granted: true });
    assert.equal(calls.at(-1).p_input.callerAppId, undefined);
  }
  assert.equal((await request(operation + '/grants/' + id(2) + query, 'DELETE')).status, 200);
  assert.deepEqual(calls.map(c => c.p_action), ['own','withdraw','revoke']);
  assert.deepEqual(calls[2].p_input, { ...versions, operationId: id(5), callerAppId: id(2), gatewayEnvironmentId: id(3), idempotencyKey: 'key' });
});

test('no version bypass, impersonation, or privileged client before authentication', async () => {
  const { request, privileged } = fixture();
  for (const suffix of ['', query + '&expectedRouteVersion=4', query + '&callerAppId=' + id(2), query + '.5']) {
    assert.equal((await request(own + suffix, 'DELETE')).status, 422);
  }
  assert.equal((await request(own + query, 'DELETE', { callerAppId: id(7) })).status, 422);
  for (const bad of [{ actor: id(2) }, { gatewayEnvironmentId: id(2) }, { expectedBindingVersion: -1 }, { expectedRouteVersion: '1' }]) {
    assert.equal((await request(operation + '/retire', 'POST', { ...versions, ...bad })).status, 422);
  }
  assert.equal((await request(operation + '/grants', 'POST', { ...versions, callerAppId: id(2) }, 'expired')).status, 401);
  assert.equal(privileged(), 0);
});

test('document removal confirmations are UUID-to-preview maps and can be disabled independently', async () => {
  const path = 'documents/' + id(6) + '/publish';
  const base = { expectedVersion: 1, digest: token, confirmTeamVisibility: true, compatibilityPolicy: 'v1', migrationNotes: 'm' };
  const { calls, request } = fixture();
  for (const retirementPreviews of [[], { bad: token }, { [id(5)]: 'bad' }]) {
    assert.equal((await request(path, 'POST', { ...base, retirementPreviews })).status, 422);
  }
  const input = { ...base, retirementPreviews: { [id(5)]: token } };
  assert.equal((await request(path, 'POST', input)).status, 200);
  assert.deepEqual(calls[0].p_input.retirementPreviews, input.retirementPreviews);
  const off = fixture({ catalogAccessDisabled: true });
  assert.equal((await off.request(path, 'POST', input)).status, 422);
  assert.equal((await off.request(path, 'POST', base)).status, 200);
  assert.equal((await off.request(operation + '/bind', 'POST', versions)).status, 404);
});

test('freezing new access retains previews, targeted revocations and cancellation on managed routes', async () => {
  for (const config of [{ disabled: true }, { catalogDisabled: true }, { catalogAccessDisabled: true }]) {
    const { request } = fixture(config);
    assert.equal((await request(operation + '/preview')).status, 200);
    assert.equal((await request(own)).status, 200);
    assert.equal((await request(operation + '/grants/' + id(2) + query, 'DELETE')).status, 200);
    assert.equal((await request(own + query, 'DELETE')).status, 200);
    assert.equal((await request('requests/' + id(6) + '/cancel', 'POST', { expectedVersion: 1 })).status, 200);
    assert.equal((await request('requests')).status, 200);
    assert.equal((await request(operation + '/grants', 'POST', { ...versions, callerAppId: id(2) })).status, 404);
    assert.equal((await request('requests', 'POST', {})).status, 404);
  }
});

test('legacy PUT and document publishing identify managed-route and retirement conflicts without leaking raw SQL', async () => {
  const put = { method: 'GET', path: '/internal/api/v1/items', enabled: false, callerAppIds: [],
    environmentId: id(3), expectedVersion: 1 };
  const publish = { expectedVersion: 1, digest: token, confirmTeamVisibility: true, compatibilityPolicy: 'v1',
    migrationNotes: 'm', retirementPreviews: { [id(5)]: token } };
  for (const [reason, path, method, data] of [
    ['app_api_route_managed', 'routes/' + id(8), 'PUT', put],
    ['app_api_binding_required', 'documents/' + id(6) + '/publish', 'POST', publish],
    ['app_api_operation_inactive', 'documents/' + id(6) + '/publish', 'POST', publish],
    ['app_api_origin_not_passed', 'documents/' + id(6) + '/publish', 'POST', publish],
  ] as const) {
    const res = await fixture({}, 'PT409', reason).request(path, method, data);
    assert.equal(res.status, 409);
    assert.match(await res.text(), new RegExp(reason));
    const unsafe = await fixture({}, 'PT409', reason + ' private SQL').request(path, method, data);
    assert.doesNotMatch(await unsafe.text(), /private SQL/);
  }
});

test('retired gateway conflicts come from the transaction, including during an access freeze', async () => {
  const freeze = { controllerUnavailable: true, catalogAccessDisabled: true };
  const conflict = 'app_api_gateway_retired';
  for (const [path, method, data, rpc] of [
    ['routes/' + id(8), 'PUT', { method: 'GET', path: '/internal/api/v1/items', enabled: false,
      callerAppIds: [], environmentId: id(3), expectedVersion: 0 }, 'app_api_default_put_route'],
    ['enrollment/actions', 'POST', { environmentId: id(3), role: 'provider', action: 'suspend',
      expectedVersion: 1 }, 'app_api_default_enrollment_action'],
    [operation + '/grants/' + id(2) + query, 'DELETE', undefined, 'app_api_operation'],
    [own + query, 'DELETE', undefined, 'app_api_operation'],
    ['documents/' + id(6) + '/publish', 'POST', { expectedVersion: 1, digest: token, confirmTeamVisibility: true,
      compatibilityPolicy: 'v1', migrationNotes: 'm' }, 'app_api_origin_catalog'],
  ] as const) {
    const { request, calls } = fixture(freeze, 'PT409', conflict);
    const res = await request(path, method, data);
    assert.deepEqual(calls.map(c => c.name), [rpc]);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /app_api_gateway_retired/);
    const unsafe = await fixture(freeze, 'PT409', conflict + ' private SQL').request(path, method, data);
    assert.equal(unsafe.status, 409);
    assert.doesNotMatch(await unsafe.text(), /app_api_gateway_retired|private SQL/);
  }
  // An unavailable controller alone still permits a valid withdrawal.
  assert.equal((await fixture(freeze).request(own + query, 'DELETE')).status, 200);
});
