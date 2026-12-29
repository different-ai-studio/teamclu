import { accountIdFromRoleArn } from './fc.js';
import OpenApi, { Config, OpenApiRequest, Params } from '@alicloud/openapi-client';
import { RuntimeOptions } from '@alicloud/tea-util';
import { appsOpenApiCredentials, resolveAppsOss } from './oss.js';


type Row = Record<string, any>;
type Request = {
  action: string; method: 'GET' | 'POST' | 'DELETE' | 'PUT';
  pathname: string; query: Record<string, string>; body?: Row;
};
export type ApigCall = (request: Request) => Promise<unknown>;

export function resolveApigTransport(regionId: string, accountId: string): ApigCall {
  const { profile } = resolveAppsOss();
  const configured = process.env.ALIYUN_ACCOUNT_ID?.trim() || accountIdFromRoleArn(process.env.ROLE_ARN);
  if (!profile || profile.region !== regionId || configured !== accountId ||
      (profile.rrsa && accountIdFromRoleArn(process.env.ALIBABA_CLOUD_ROLE_ARN) !== accountId)) {
    throw new Error('apig_denied');
  }
  const client = new OpenApi.default(new Config({
    regionId, endpoint: 'apig.cn-hangzhou.aliyuncs.com', ...appsOpenApiCredentials(profile),
    connectTimeout: 2000, readTimeout: 5000,
  }));
  return async ({ action, method, pathname, query, body }) => {
    const response = await client.callApi(new Params({
      action, version: '2024-03-27', protocol: 'HTTPS', pathname, method, authType: 'AK',
      bodyType: 'json', reqBodyType: 'json', style: 'ROA',
    }), new OpenApiRequest({ query, body }), new RuntimeOptions({ autoretry: false }));
    return response?.body;
  };
}
