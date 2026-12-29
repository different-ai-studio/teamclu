import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {scopedSignerConfig} from '../../src/lib/app-api/scoped-jwt-contract.js';

const path = '/internal/api/v1/items';
const provider = {teamId:randomUUID(),appId:randomUUID(),appEnvironmentId:randomUUID(),
  gatewayEnvironmentId:randomUUID(),role:'provider' as const,reservationId:randomUUID(),revision:1,
  keyId:'v2-'+randomUUID(),thumbprint:'A'.repeat(43)};
const caller = {teamId:provider.teamId,appId:randomUUID(),appEnvironmentId:randomUUID(),
  gatewayEnvironmentId:provider.gatewayEnvironmentId,role:'caller' as const,reservationId:randomUUID(),
  revision:1,secretId:randomUUID()};
test('signer configuration is deterministic, scoped and free of Basic credentials',()=>{
  const sibling={...caller,appEnvironmentId:randomUUID(),reservationId:randomUUID(),secretId:randomUUID()};
  const compile=(callers=[caller,sibling])=>scopedSignerConfig(2,provider,callers,'GET',path);
  const c=compile();
  assert.deepEqual(c,compile([sibling,caller]));
  assert.equal(c.callers.length,2);
  assert.equal(c.private_key_location,'/run/secrets/app-jwt/'+provider.keyId);
  assert.equal(c.target_app_environment_id,provider.appEnvironmentId);
  assert.ok(!JSON.stringify(c).includes(caller.secretId));
  for (const patch of [{teamId:randomUUID()},{gatewayEnvironmentId:randomUUID()},{revision:0}])
    assert.throws(()=>compile([{...caller,...patch}]));
  for (const list of [[],[caller,caller],[caller,{...sibling,reservationId:caller.reservationId}],
    [caller,{...sibling,appEnvironmentId:caller.appEnvironmentId}]]) assert.throws(()=>compile(list));
  for(const v of [undefined,1,3]) assert.throws(()=>scopedSignerConfig(v,provider,[caller],'GET',path));
  for (const bad of [path+'?q','/internal/api/v1/teamclu-readiness'])
    assert.throws(()=>scopedSignerConfig(2,provider,[caller],'GET',bad));
});
