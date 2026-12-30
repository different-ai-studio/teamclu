import { isDeepStrictEqual as same } from 'node:util';
import { stageOneUuid } from './stage-one.js';
import type { ApigGrant, ApigWithdrawal } from './apig-client.js';
import { check, one, confirmed, assertPinned, type transport } from './apig-client-transport.js';

type Row = Record<string, any>;
type Mode = 'exact' | 'rotate' | 'withdraw';

function parsePolicy(value: unknown) {
  check(typeof value === 'string');
  try { return JSON.parse(value); } catch { throw new Error('apig_conflict'); }
}

function validOriginKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{43}$/.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
}

function headerConfig(key?: string) {
  const request = { directionType: 'Request', policyValueGenerateMode: 'Custom' };
  return { enable: true, headerOpItems: [
    { ...request, opType: 'Remove', key: 'X-Api-Key', value: '' },
    ...(key ? [{ ...request, opType: 'Update', key: 'X-TeamClu-Origin-Key', value: key }] : []),
  ] };
}

// The first lease may have published a policy but lost the database
// receipt. Only prior deployment attempts for this exact origin prove a reset.
export function recoverableOriginReset(
  input: ApigWithdrawal & Pick<ApigGrant, 'originBinding'>, route: ApigGrant['route'],
) {
  const current = input.originBinding;
  if (input.routeId || input.previousOrigin || !current || current.appEnvironmentId !== route.targetAppEnvironmentId ||
      current.endpoint !== 'https://' + route.host || current.functionName !== route.backend.functionName ||
      !current.triggerId || current.specVersion !== 1 || !Number.isSafeInteger(current.credentialRevision)) return false;
  const stable = ['appId','appEnvironmentId','endpoint','functionName','triggerId','secretId','specVersion','functionId'] as const;
  return input.previousPendingOrigins?.some(prior => {
    try {
      [current.appId, current.secretId, current.attemptId, prior.attemptId].forEach(stageOneUuid);
    } catch { return false; }
    return stable.every(k => prior[k] === current[k]) && prior.attemptId !== current.attemptId &&
      [current, prior].every(b => typeof b.bindingRevision === 'string' && /^[1-9][0-9]{0,18}$/.test(b.bindingRevision)) &&
      Number.isSafeInteger(prior.credentialRevision) && prior.credentialRevision > 0 &&
      prior.credentialRevision < current.credentialRevision;
  }) === true;
}

export function policyManager(
  { list, write, updatePolicy }: ReturnType<typeof transport>,
  scope: { gatewayId: string; environmentId: string },
  owner: (kind: string, key: string) => { name: string; description: string },
  target: string,
  input: ApigWithdrawal,
) {
  const { gatewayId, environmentId } = scope;
  const policies = () => list('ListPolicies', 'policies', 'policyId', { ...scope, withAttachments: 'true' });
  async function policy(className: string, resourceId: string, config: Row, create: boolean, mode: Mode = 'exact') {
    const attachResourceType = className === 'ServiceTls' ? 'GatewayService' : 'GatewayRoute';
    const metadata = owner(className.toLowerCase(), (className === 'ServiceTls' ? target : input.routeKey) + ':' + resourceId);
    async function find(verify = mode): Promise<string | undefined> {
      const row = one((await policies()).filter(p => p.name === metadata.name || (p.className === className &&
        p.attachments?.some((a: Row) => a.attachResourceId === resourceId || a.attachResourceIds?.includes(resourceId)))));
      if (!row) return;
      const a = one<Row>(row.attachments);
      check(row.name === metadata.name && row.className === className &&
        a?.attachResourceType === attachResourceType && a.gatewayId === gatewayId && a.environmentId === environmentId &&
        a.attachResourceId === resourceId && (!a.attachResourceIds?.length || same(a.attachResourceIds, [resourceId])));
      const actual = parsePolicy(row.config);
      if (verify === 'withdraw' || !same(actual, config)) {
        check(className === 'HeaderModify' && verify !== 'exact');
        const old = actual?.headerOpItems?.[1]?.value;
        check(validOriginKey(old) && same(actual, headerConfig(old)));
        if (verify === 'rotate') {
          await updatePolicy(row.policyId, { ...metadata, config: JSON.stringify(config) });
          check(await find('exact') === row.policyId);
        }
      }
      return row.policyId;
    }
    if (await find()) return;
    check(create);
    const result = await write('CreateAndAttachPolicy', 'policies', { ...scope, ...metadata, className,
      config: JSON.stringify(config), attachResourceType, attachResourceIds: [resourceId] });
    assertPinned(confirmed(await find('exact')), result?.policyId);
  }

  async function auth(routeId: string, create: boolean, resolve?: ApigGrant['resolveOriginKey'], rotate = false) {
    await policy('Authentication', routeId, { authenticationType: 'Apikey', enable: true }, create);
    if (!resolve) {
      await policy('HeaderModify', routeId, headerConfig(), create);
      return;
    }
    check(await input.current() === true);
    let key: string;
    try { key = await resolve(); } catch { throw new Error('apig_denied'); }
    check(validOriginKey(key));
    await policy('HeaderModify', routeId, headerConfig(key), create, rotate ? 'rotate' : 'exact');
  }

  // Withdrawal must remain possible when the old secret has already been
  // replaced. Verify the policy shape and attachment without decrypting.
  async function verifyAuth(routeId: string, dns: boolean) {
    await policy('Authentication', routeId, { authenticationType: 'Apikey', enable: true }, false);
    await policy('HeaderModify', routeId, headerConfig(), false, dns ? 'withdraw' : 'exact');
  }

  return { policies, policy, auth, verifyAuth };
}
