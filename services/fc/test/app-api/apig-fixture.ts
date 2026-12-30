import type { ApigCall } from '../../src/lib/app-api/apig-client.js';

export function fixture(host: string, apiKey = 'x'.repeat(43)) {
  const rows: Record<string, any[]> = { ListConsumers: [], ListServices: [], ListHttpApiRoutes: [],
    ListPolicies: [], QueryConsumerAuthorizationRules: [] };
  const writes: string[] = [];
  const settings = { duplicate: '', timeout: '', deny: '', throttle: 0, mutate: () => {} };
  const call: ApigCall = async ({ action, method, pathname, body: b, query }) => {
    if (action === settings.deny) throw { statusCode: 403, message: apiKey };
    if (settings.throttle-- > 0) throw { statusCode: 429 };
    if (method === 'GET') {
      if (action === 'GetConsumer') return { data: rows.ListConsumers.find(c => pathname === '/v1/consumers/' + c.consumerId) };
      const all = rows[action];
      const offset = Number(query.pageNumber) - 1;
      return { code: 'Ok', data: { items: all.slice(offset, offset + 1), totalSize: all.length } };
    }
    writes.push(action);
    let data: any;
    if (action === 'CreateConsumer') {
      const consumerId = rows.ListConsumers.length ? 'cs' + rows.ListConsumers.length : 'cs';
      rows.ListConsumers.push({ ...b, apiKeyIdentityConfig: b.apikeyIdentityConfig, consumerId });
      data = { consumerId };
    } else if (action === 'UpdateConsumer') {
      if (method!=='PUT' || b.enable!==false) throw Error('unexpected consumer change');
      rows.ListConsumers.find(c => pathname === '/v1/consumers/' + c.consumerId).enable=false;
    } else if (action === 'CreateService') {
      const serviceId = rows.ListServices.length ? 'svc' + rows.ListServices.length : 'svc';
      rows.ListServices.push({ ...b.serviceConfigs[0], gatewayId: b.gatewayId, sourceType: b.sourceType, serviceId });
      data = { serviceIds: [serviceId] };
    } else if (action === 'UpdateHttpApiRoute') {
      const route = rows.ListHttpApiRoutes.find(r => pathname === '/v1/http-apis/api/routes/' + r.routeId);
      if (!route || method !== 'PUT' || b.gatewayId !== 'gw') throw Error('unexpected route update');
      route.backend = b.backendConfig;
      route.deployStatus = 'DeployedWithChanges';
    } else if (action === 'CreateHttpApiRoute') {
      rows.ListHttpApiRoutes.push({ name: b.name, description: b.description, match: b.match,
        domainInfos: [{ domainId: b.domainIds[0], name: host }], backend: b.backendConfig,
        routeId: 'rt', deployStatus: 'NotDeployed' });
      data = { routeId: 'rt' };
    } else if (action === 'CreateAndAttachPolicy') {
      rows.ListPolicies.push({ name: b.name, policyId: b.className + (b.attachResourceIds[0] === 'svc' ? '' : b.attachResourceIds[0]), className: b.className, config: b.config,
        attachments: [{ policyAttachmentId: 'pa', attachResourceType: b.attachResourceType,
          attachResourceId: b.attachResourceIds[0], gatewayId: b.gatewayId, environmentId: b.environmentId }] });
      data = { policyId: rows.ListPolicies.at(-1).policyId };
    } else if (action === 'DeployHttpApi') {
      rows.ListHttpApiRoutes[0].deployStatus = 'Deployed';
      rows.ListHttpApiRoutes[0].environmentInfo = { environmentId: 'env', gatewayInfo: { gatewayId: b.httpApiConfig.gatewayId } };
    } else if (action === 'CreateConsumerAuthorizationRules') {
      const rule = b.authorizationRules[0];
      const ruleId = rule.consumerId === 'cs' ? 'rule' : 'rule-' + rule.consumerId;
      rows.QueryConsumerAuthorizationRules.push({ ...rule, consumerAuthorizationRuleId: ruleId,
        resourceId: rule.resourceIdentifier.resourceId, apiInfo: { httpApiId: rule.resourceIdentifier.parentResourceId },
        environmentInfo: { environmentId: rule.resourceIdentifier.environmentId },
        gatewayInfo: { gatewayId: rule.resourceIdentifier.gatewayId } });
      data = { consumerAuthorizationRuleIds: [ruleId] };
    } else if (action === 'RemoveConsumerAuthorizationRule') {
      rows.QueryConsumerAuthorizationRules = rows.QueryConsumerAuthorizationRules.filter(
        row => pathname !== '/v1/authorization-rules/' + row.consumerAuthorizationRuleId);
    } else throw Error(action);
    settings.mutate();
    if (action === settings.duplicate) throw { statusCode: 409 };
    if (action === settings.timeout) throw { code: 'ETIMEDOUT', message: apiKey };
    return { code: 'Ok', data };
  };
  return { writes, rows, settings, call };
}
