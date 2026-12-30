import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { privateFcTriggerUrl } from '../apps-origin-auth.js';
import { isApigOperation } from './internal-path.js';
import { resolveApigTransport, type ApigCall } from '../app-platform/index.js';
import { policyManager, recoverableOriginReset } from './apig-client-policies.js';
import { check, id, transport, one, confirmed, assertPinned } from './apig-client-transport.js';
import type { ApigRoute, OriginBackend } from './apig-routes.js';
import { stageOneUuid } from './stage-one.js';

export type { ApigCall };
export type ApigConfig = {
  gatewayEnvironmentId: string; instanceId: string; httpApiId: string; environmentId: string;
  region: string; accountId: string; domainIds: Record<string, string>; originDomainIds?: Record<string, string>;
};
export type ApigIds = { consumerId: string; serviceId: string; routeId: string; ruleId: string };
type OriginBinding = Omit<OriginBackend, 'sourceType'> & {
  appId: string; secretId: string; credentialRevision: number; specVersion: number; functionId?: string;
};
export type ApigWithdrawal = { [K in keyof ApigIds]: string | null } & {
  gatewayEnvironmentId: string; instanceId: string; callerAppEnvironmentId: string; reservationId?: string; routeKey: string;
  dns?: boolean;
  previousOrigin?: OriginBinding | null;
  previousPendingOrigins?: OriginBinding[];
  previousQualifier?: string | null;
  previousPendingQualifiers?: string[];
  current: () => Promise<boolean>;
};
export type ApigGrant = ApigWithdrawal & {
  route: ApigRoute; apiKey: string; resolveOriginKey?: () => Promise<string>; originBinding?: OriginBinding;
};
type Row = Record<string, any>;

function hash(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
// Trusted infrastructure owns the HTTP API, environment, private hosts and RAM.
// The controller must supply a compiled route, never user-selected ARNs or hosts.
export function createApigClient(config: ApigConfig, call?: ApigCall) {
  const { gatewayEnvironmentId, instanceId: gatewayId, httpApiId, environmentId, accountId, region } = config;
  const domains = { ...config.domainIds };
  const originDomains = { ...config.originDomainIds };
  check(region === 'cn-hangzhou' && /^[1-9][0-9]{0,19}$/.test(accountId));
  stageOneUuid(gatewayEnvironmentId);
  const hp = 'http-apis/' + id(httpApiId);
  const routes = hp + '/routes';
  const scope = { gatewayId: id(gatewayId), environmentId: id(environmentId) };
  const invoke = call ?? resolveApigTransport(region, accountId);

    const owner = (kind: string, key: string) => {
      const token = hash('teamclu-apig-v1', accountId, region, gatewayEnvironmentId, gatewayId, environmentId, httpApiId, kind, key);
      return { name: 'tc-' + kind + '-' + token.slice(0, 24), description: 'teamclu-apig-v1:' + token };
    };

  function consumerOwner(environment: string, reservation?: string) {
    stageOneUuid(environment);
    // Each issuance owns a distinct Consumer. Never re-enable a retired key.
    return owner('consumer', reservation ? environment + ':' + stageOneUuid(reservation) : environment);
  }

  async function disable(environment: string, reservation: string, pinned: string | null, current: ApigWithdrawal['current']) {
    const expected = consumerOwner(environment, stageOneUuid(reservation));
    const {get,list,write} = transport(invoke,current);
    const rows = await list('ListConsumers','consumers','consumerId',{gatewayType:'API',nameLike:expected.name});
    const row = one(rows.filter(c => c.name===expected.name || c.description===expected.description || c.consumerId===pinned));
    if (!row) { check(pinned===null); return; }
    assertPinned(row.consumerId,pinned);
    const path = 'consumers/'+row.consumerId;
    async function enabled() {
      const detail = confirmed(await get('GetConsumer',path));
      check(detail.consumerId===row!.consumerId && detail.name===expected.name &&
        detail.description===expected.description && typeof detail.enable==='boolean');
      return detail.enable;
    }
    if (await enabled()) {
      await write('UpdateConsumer',path,{enable:false},{},'PUT');
      check(await enabled()===false);
    }
  }

  function session(input: ApigWithdrawal & Pick<ApigGrant, 'originBinding'>) {
    check(input.gatewayEnvironmentId === gatewayEnvironmentId && input.instanceId === gatewayId);
    const [gw, target, method, path, extra] = input.routeKey.split(':');
    check(gw === gatewayEnvironmentId && !extra && input.routeKey === [gw,target,method,path].join(':') &&
      isApigOperation(method, path));
    stageOneUuid(target);
    stageOneUuid(input.callerAppEnvironmentId);
    for (const key of ['consumerId','serviceId','routeId','ruleId'] as const) {
      if (input[key] !== null) id(input[key]);
    }
    const io = transport(invoke, input.current);
    const { get, list, write } = io;
    const consumer = consumerOwner(input.callerAppEnvironmentId, input.reservationId);
    const route = owner('route', input.routeKey);
    function owned(rows: Row[], metadata: typeof route, field: string, pinned: string | null) {
      const row = one(rows.filter(r => r.name === metadata.name || r.description === metadata.description || r[field] === pinned));
      if (row) {
        check(row.name === metadata.name && row.description === metadata.description);
        assertPinned(row[field], pinned);
      } else check(!pinned);
      return row;
    }
    async function findConsumer() {
      const rows = await list('ListConsumers', 'consumers', 'consumerId', { gatewayType: 'API', nameLike: consumer.name });
      return owned(rows, consumer, 'consumerId', input.consumerId);
    }
    async function ensureConsumer(apiKey: string) {
      const cfg = { type: 'Apikey', apikeySource: { source: 'Header', value: 'X-Api-Key' },
        credentials: [{ generateMode: 'Custom', apikey: apiKey }] };
      let row = await findConsumer();
      if (!row) {
        const created = await write('CreateConsumer', 'consumers', {
          ...consumer, enable: true, gatewayType: 'API', apikeyIdentityConfig: cfg,
        }, { clientToken: hash(consumer.description) });
        row = confirmed(await findConsumer());
        assertPinned(row.consumerId, created?.consumerId);
      }
      const detail = await get('GetConsumer', 'consumers/' + row.consumerId);
      const identity = detail?.apiKeyIdentityConfig;
      const credential = one<Row>(identity?.credentials);
      check(detail?.consumerId === row.consumerId && detail.name === consumer.name && detail.description === consumer.description &&
        detail.enable === true && !detail.jwtIdentityConfig && !detail.akSkIdentityConfigs?.length && !detail.consumerGroups?.length &&
        identity.type === cfg.type && same(identity.apikeySource, cfg.apikeySource) &&
        (!identity.apikeySources?.length || same(identity.apikeySources, [cfg.apikeySource])) &&
        credential?.generateMode === 'Custom' && credential.apikey === apiKey);
      return row.consumerId as string;
    }
    async function findRoute() {
      const rows = await list('ListHttpApiRoutes', routes, 'routeId', { gatewayId, withAuthPolicyInfo: 'true' });
      return owned(rows, route, 'routeId', input.routeId);
    }
    const { policy, policies, auth, verifyAuth } = policyManager(io, scope, owner, target, input);

    // FC3 qualifier belongs to CreateService. UpdateService cannot change
    // it. Keep the prior service for sibling routes and verified rollbacks.
    const tls = (serviceId: string, create: boolean) =>
      policy('ServiceTls', serviceId, { mode: 'SIMPLE', enable: true }, create);
    async function versions(name: string) {
      const rows = (await list('ListServices', 'services', 'serviceId', { gatewayId })).filter(s => s.name === name);
      for (const row of rows) {
        check(row.sourceType === 'FC3' && row.gatewayId === gatewayId && typeof row.qualifier === 'string');
      }
      return rows;
    }
    async function checkPrevious(rows: Row[], observedService: string) {
      const { serviceId, previousQualifier } = input;
      check(serviceId && typeof previousQualifier === 'string' && /^[1-9][0-9]{0,19}$/.test(previousQualifier));
      const old = confirmed(one(rows.filter(s => s.qualifier === previousQualifier)));
      check(old.serviceId === serviceId);
      await tls(serviceId, false);
      if (observedService === serviceId) return;
      await checkPending(rows, observedService);
    }
    async function checkPending(rows: Row[], observedService?: string) {
      const { previousQualifier, previousPendingQualifiers: pending } = input;
      check(Array.isArray(pending) && pending.every(q => typeof q === 'string' && /^[1-9][0-9]{0,19}$/.test(q)));
      // An observed predecessor must itself be trusted. Once the draft points
      // at the pinned target, require one corroborated pending version. A lease
      // interrupted between CreateService and TLS attachment proves nothing.
      const candidates = rows.filter(s => s.qualifier !== previousQualifier && pending.includes(s.qualifier) &&
        (observedService === undefined || s.serviceId === observedService));
      const policyNames = observedService === undefined ? new Set((await policies()).map(p => p.name)) : undefined;
      for (const candidate of candidates) {
        if (policyNames && !policyNames.has(owner('servicetls', target + ':' + candidate.serviceId).name)) continue;
        check(one(rows.filter(s => s.qualifier === candidate.qualifier)) === candidate);
        await tls(candidate.serviceId, false);
        return;
      }
      throw new Error('apig_conflict');
    }
    async function dnsService(host: string, create: boolean, pinned: string | null) {
      const metadata = owner('dns', target);
      const addresses = [host + ':443'];
      async function find() {
        const rows = await list('ListServices', 'services', 'serviceId', { gatewayId });
        const row = one(rows.filter(s => s.name === metadata.name || s.serviceId === pinned));
        if (row) {
          assertPinned(row.serviceId, pinned);
          check(row.name === metadata.name && row.gatewayId === gatewayId && row.sourceType === 'DNS' &&
            same(row.addresses, addresses) && !row.dnsServers?.length);
        } else check(!pinned);
        return row;
      }
      let row = await find();
      let created = false;
      if (!row) {
        check(create);
        const result = await write('CreateService', 'services', {
          gatewayId, sourceType: 'DNS', serviceConfigs: [{name: metadata.name, addresses}],
        }, { clientToken: hash(metadata.description, host) });
        row = confirmed(await find());
        if (result?.serviceIds) {
          check(row.serviceId === one(result.serviceIds));
          created = true;
        }
      }
      await policy('ServiceTls', row.serviceId, {mode: 'SIMPLE', enable: true, sni: host}, created);
      return row.serviceId as string;
    }
    async function service(backend: ApigRoute['backend'], create: boolean, pinned: string | null) {
      if (backend.sourceType === 'DNS') return dnsService(backend.originHost, create, pinned);
      const { functionName: name, qualifier } = backend;
      const rows = await versions(name);
      let row = one(rows.filter(s => s.qualifier === qualifier));
      if (create && input.previousQualifier != null) check(pinned && input.routeId &&
        (row?.serviceId === pinned) === (input.previousQualifier === qualifier));
      if (pinned && row?.serviceId !== pinned) {
        check(create && input.routeId && /^[1-9][0-9]{0,19}$/.test(qualifier));
        await checkPrevious(rows, pinned);
      }
      let created = false;
      if (!row) {
        check(create && (!rows.length || pinned));
        const result = await write('CreateService', 'services', {
          gatewayId, sourceType: 'FC3', serviceConfigs: [{ name, qualifier }],
        }, { clientToken: hash(owner('service', target).description, name, qualifier) });
        row = confirmed(one((await versions(name)).filter(s => s.qualifier === qualifier)));
        if (result?.serviceIds) {
          check(row.serviceId === one(result.serviceIds));
          created = true;
        }
      }
      // FC3 has no description. Without an acknowledged ID require the dedicated
      // policy as corroboration. Never attach a policy to a same-name stranger.
      await tls(row.serviceId, created);
      return row.serviceId as string;
    }
    function checkAuthentication(row: Row) {
      check(row.enableAuth !== false && row.authConfig?.authMode !== 'NoAuth' &&
        (row.authConfig?.authType == null || row.authConfig.authType === 'Apikey'));
    }
    async function verifyWithdrawal(routeId: string) {
      const latest = confirmed(await findRoute());
      check(latest.routeId === routeId);
      if (['NotDeployed', 'Undeployed'].includes(latest.deployStatus)) return;
      if (latest.deployStatus !== 'Deployed') throw new Error('apig_unconfirmed');
      check(latest.environmentInfo?.environmentId === environmentId &&
        latest.environmentInfo.gatewayInfo?.gatewayId === gatewayId);
      checkAuthentication(latest);
      const dns = one<Row>(latest.backend?.services)?.sourceType === 'DNS';
      check(!input.dns || dns);
      await verifyAuth(routeId, dns);
    }
    async function publish(r: ApigRoute, serviceId: string, resolve?: ApigGrant['resolveOriginKey']) {
      const dns = r.backend.sourceType === 'DNS';
      const domainId = id((dns ? originDomains : domains)[r.host]);
      const match = { ignoreUriCase: false, path: { type: 'Exact', value: path }, methods: [method] };
      const backend = { serviceId, sourceType: dns ? 'DNS' : 'FC3', protocol: 'HTTPS', port: 443, weight: 100 };
      let row = await findRoute();
      const existing = !!row;
      if (!row) {
        const result = await write('CreateHttpApiRoute', routes, {
          gatewayId, ...route, domainIds: [domainId], match, backendConfig: { scene: 'SingleService', services: [backend] },
        });
        row = confirmed(await findRoute());
        assertPinned(row.routeId, result?.routeId);
      }
      const routeId = row.routeId as string;
      function verify(actual: Row, expectedId = serviceId) {
        const domain = one<Row>(actual.domainInfos);
        const dest = one<Row>(actual.backend?.services);
        const m = actual.match;
        check(actual.routeId === routeId && domain?.domainId === domainId && domain.name === r.host &&
          m?.ignoreUriCase === false && same(m.path, match.path) && same(m.methods, match.methods) &&
          !m.headers?.length && !m.queryParams?.length && ['Single', 'SingleService'].includes(actual.backend.scene) &&
          dest && Object.entries({ ...backend, serviceId: expectedId }).every(([k,v]) => dest[k] === v));
        checkAuthentication(actual);
        if (actual.environmentInfo || ['Deployed','DeployedWithChanges','DeployFailed'].includes(actual.deployStatus)) {
          check(actual.environmentInfo?.environmentId === environmentId &&
            actual.environmentInfo.gatewayInfo?.gatewayId === gatewayId);
        }
      }
      const previous = id(one<Row>(row.backend?.services)?.serviceId);
      verify(row, previous);
      if (dns) check(previous === serviceId && !['DeployedWithChanges','DeployFailed'].includes(row.deployStatus));
      const deployed = row.deployStatus === 'Deployed';
      const recovering = dns && existing && recoverableOriginReset(input, r);
      if (previous !== serviceId) {
        check(input.routeId === routeId && input.serviceId &&
          /^[1-9][0-9]{0,19}$/.test(r.backend.qualifier) && ['Deployed','DeployedWithChanges','DeployFailed'].includes(row.deployStatus));
        await checkPrevious(await versions(r.backend.functionName), previous);
        await auth(routeId, false);
        await service(r.backend, false, serviceId);
        await write('UpdateHttpApiRoute', routes + '/' + routeId, { gatewayId, description: route.description,
          domainIds: [domainId], match, backendConfig: { scene: 'SingleService', services: [backend] } }, {}, 'PUT');
        row = confirmed(await findRoute());
        verify(row);
      }
      const drafts = ['DeployedWithChanges','DeployFailed'];
      const pending = ['NotDeployed','Undeployed', ...drafts];
      if (pending.includes(row.deployStatus)) {
        const changed = drafts.includes(row.deployStatus);
        if (changed) {
          check(input.routeId === routeId && input.serviceId);
          // A rollback may itself have stopped after updating the draft.
          if (input.serviceId === serviceId) {
            check(input.previousQualifier === r.backend.qualifier);
            await checkPending(await versions(r.backend.functionName), previous !== serviceId ? previous : undefined);
          }
        }
        await auth(routeId, !changed, resolve, recovering);
        await service(r.backend, false, serviceId);
        await auth(routeId, false, resolve);
        row = confirmed(await findRoute());
        verify(row);
        check(pending.includes(row.deployStatus) && changed === drafts.includes(row.deployStatus));
        await write('DeployHttpApi', hp + '/deploy', { routeId, httpApiConfig: { gatewayId, routeIds: [routeId] } });
        row = confirmed(await findRoute());
        verify(row);
      }
      if (row.deployStatus !== 'Deployed') throw new Error('apig_unconfirmed');
      await service(r.backend, false, serviceId);
      await auth(routeId, false, resolve, deployed && (recovering || (input.routeId === routeId && input.serviceId === serviceId)));
      return { routeId, verifyPublished: async () => {
        const latest = confirmed(await findRoute());
        verify(latest);
        check(latest.deployStatus === 'Deployed');
      } };
    }

    async function rules(consumerId: string, routeId: string) {
      const rows = await list('QueryConsumerAuthorizationRules', 'authorization-rules', 'consumerAuthorizationRuleId',
        { ...scope, resourceId: routeId, resourceType: 'HttpApiRoute', parentResourceId: httpApiId });
      const siblings: string[] = [];
      const mine = one(rows.filter(row => {
        const caller = id(row.consumerId ?? row.consumerInfo?.consumerId);
        check(row.resourceType === 'HttpApiRoute' && row.resourceId === routeId && row.apiInfo?.httpApiId === httpApiId &&
          row.gatewayInfo?.gatewayId === gatewayId && row.environmentInfo?.environmentId === environmentId &&
          row.principalType === 'Consumer' && (!row.consumerInfo || row.consumerInfo.consumerId === caller));
        if (caller !== consumerId) {
          check(row.consumerAuthorizationRuleId !== input.ruleId);
          siblings.push(caller + ':' + row.consumerAuthorizationRuleId);
          return false;
        }
        assertPinned(row.consumerAuthorizationRuleId, input.ruleId);
        return true;
      }));
      return { mine, siblings: siblings.sort() };
    }
    async function bind(consumerId: string, routeId: string, verifyPublished?: () => Promise<void>) {
      let { mine } = await rules(consumerId, routeId);
      await verifyPublished?.();
      if (!mine) {
        check(!input.ruleId);
        const result = await write('CreateConsumerAuthorizationRules', 'authorization-rules', { authorizationRules: [{
          principalType: 'Consumer', consumerId, resourceType: 'HttpApiRoute', expireMode: 'LongTerm',
          resourceIdentifier: { ...scope, resourceId: routeId, parentResourceId: httpApiId },
        }] });
        mine = confirmed((await rules(consumerId, routeId)).mine);
        if (result?.consumerAuthorizationRuleIds) check(one(result.consumerAuthorizationRuleIds) === mine.consumerAuthorizationRuleId);
        try {
          await verifyPublished?.();
        } catch (error) {
          // A route may change during rule creation. Undo only this newly
          // observed rule, subject to the same live lease as any other write.
          await write('RemoveConsumerAuthorizationRule', 'authorization-rules/' + id(mine.consumerAuthorizationRuleId),
            undefined, {}, 'DELETE');
          check(!(await rules(consumerId, routeId)).mine);
          throw error;
        }
      }
      check(mine.expireMode === 'LongTerm');
      return mine.consumerAuthorizationRuleId as string;
    }
    async function revoke() {
      const c = await findConsumer();
      const r = await findRoute();
      if (!c || !r) {
        check(!input.ruleId);
        if (r) await verifyWithdrawal(r.routeId);
        return;
      }
      const { mine, siblings } = await rules(c.consumerId, r.routeId);
      if (mine) {
        await write('RemoveConsumerAuthorizationRule', 'authorization-rules/' + mine.consumerAuthorizationRuleId,
          undefined, {}, 'DELETE');
        const after = await rules(c.consumerId, r.routeId);
        if (after.mine || !same(after.siblings, siblings)) throw new Error('apig_unconfirmed');
      }
      await verifyWithdrawal(r.routeId);
    }
    async function grant(r: ApigRoute, apiKey: string, resolve?: ApigGrant['resolveOriginKey']): Promise<ApigIds> {
      const b = r.backend;
      check(r.routeKey === input.routeKey && r.targetAppEnvironmentId === target && r.gatewayEnvironmentId === gw &&
        r.method === method && r.path === path &&
        b.region === region && b.accountId === accountId && b.serviceTls === 'SIMPLE' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(b.functionName) && /^[A-Za-z0-9_-]{43}$/.test(apiKey));
      const dns = b.sourceType === 'DNS';
      if (dns) {
        const domain = id(originDomains[r.host]);
        const aliases = Object.keys(domains).filter(alias => domains[alias] === domain);
        check(resolve && r.host === b.originHost && one(aliases)?.startsWith(target + '.') &&
          Object.values(originDomains).filter(value => value === domain).length === 1 &&
          privateFcTriggerUrl('https://' + r.host, region) === 'https://' + r.host &&
          !input.previousQualifier && !input.previousPendingQualifiers?.length &&
          (!input.previousOrigin || privateFcTriggerUrl(input.previousOrigin.endpoint, region) === 'https://' + r.host) &&
          (input.previousPendingOrigins ?? []).every(o => privateFcTriggerUrl(o.endpoint, region) === 'https://' + r.host));
      } else {
        // A lost DNS publication receipt still excludes FC3 fallback. Keep
        // withdrawals independent of this grant-only check.
        check(input.previousOrigin == null && (input.previousPendingOrigins === undefined ||
          (Array.isArray(input.previousPendingOrigins) && input.previousPendingOrigins.length === 0)));
        check(!input.dns && !resolve && r.host.startsWith(target + '.') && id(domains[r.host]) &&
          /^(?:[1-9][0-9]{0,19}|[A-Za-z][A-Za-z0-9_-]{0,127})$/.test(b.qualifier) && b.qualifier.toUpperCase() !== 'LATEST');
      }
      const serviceId = await service(b, true, input.serviceId);
      const existing = dns ? undefined : await ensureConsumer(apiKey);
      const { routeId, verifyPublished } = await publish(r, serviceId, resolve);
      const consumerId = existing ?? await ensureConsumer(apiKey);
      if (dns) {
        // Consumer creation and readback may take several round trips.
        // Do not repair drift encountered during this final grant check.
        await service(b, false, serviceId);
        await auth(routeId, false, resolve);
      }
      const ruleId = await bind(consumerId, routeId, dns ? verifyPublished : undefined);
      return { consumerId, serviceId, routeId, ruleId };
    }
    return { grant, revoke };
  }
  return {
    disable,
    async grant(input: ApigGrant) { return session(input).grant(input.route, input.apiKey, input.resolveOriginKey); },
    async revoke(input: ApigWithdrawal) { return session(input).revoke(); },
  };
}
