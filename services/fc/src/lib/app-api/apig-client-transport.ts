import { accountIdFromRoleArn } from '../app-platform/aliyun/fc.js';
import OpenApi, { Config, OpenApiRequest, Params } from '@alicloud/openapi-client';
import { RuntimeOptions } from '@alicloud/tea-util';
import { setTimeout as wait } from 'node:timers/promises';
import { appsOpenApiCredentials, resolveAppsOss } from '../app-platform/aliyun/oss.js';

type Row = Record<string, any>;
type Request = {
  action: string; method: 'GET' | 'POST' | 'DELETE' | 'PUT';
  pathname: string; query: Record<string, string>; body?: Row;
};
export type ApigCall = (request: Request) => Promise<unknown>;

export function sdkCall(regionId: string, accountId: string): ApigCall {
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
    return response.body;
  };
}

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('apig_conflict');
}
export function id(value: unknown): string {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value));
  return value;
}

function classification(e: any) {
  const status = Number(e?.statusCode ?? e?.data?.statusCode ?? e?.code);
  const code = String(e?.code ?? '');
  if (status === 403 || status === 401 || /^(Forbidden|Unauthorized|AccessDenied)/.test(code)) return 'denied';
  if (status === 429 || /^Throttling/.test(code)) return 'throttled';
  if (status === 409 || /AlreadyExist|Duplicate|IdempotentProcessing/.test(code)) return 'duplicate';
  if ([408, 500, 502, 503, 504].includes(status) ||
      /^(ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EAI_AGAIN|RequestTimeout|ServiceUnavailable|InternalError)$/.test(code))
    return 'unknown';
  return 'rejected';
}

export function transport(call: ApigCall, current: () => Promise<boolean>) {
  async function request(req: Request): Promise<Row | undefined> {
    const write = req.method !== 'GET';
    for (let attempt = 0; ; attempt++) {
      if (write && await current() !== true) throw new Error('apig_stale');
      try {
        const response = await call(req) as Row;
        if (!response || typeof response !== 'object') throw { code: 'InvalidResponse' };
        if (response.code != null && !['Ok','Success','200',200,'SUCCESS'].includes(response.code)) throw response;
        return response.data;
      } catch (e) {
        // Never propagate an SDK error, request body, API key or response message.
        const reason = classification(e);
        if (write && (reason === 'unknown' || reason === 'duplicate')) return undefined;
        if (reason !== 'throttled' && reason !== 'unknown') throw new Error('apig_' + reason);
        if (attempt === 2) throw new Error('apig_retry');
        await wait(50 * (2 ** attempt));
      }
    }
  }
  const get = (action: string, path: string, query: Record<string,string> = {}) =>
    request({ action, method: 'GET', pathname: '/v1/' + path, query });
  async function list(action: string, path: string, key: string, query: Record<string,string> = {}) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    for (let page = 1; page <= 100; page++) {
      const r = await get(action, path, { ...query, pageNumber: String(page), pageSize: '50' });
      check(Array.isArray(r?.items) && Number.isSafeInteger(r.totalSize) &&
        (r.pageNumber == null || r.pageNumber === page) && (total == null || total === r.totalSize));
      total = r.totalSize;
      for (const item of r.items) {
        const value = id(item?.[key]);
        check(!seen.has(value));
        seen.add(value);
        rows.push(item);
      }
      if (rows.length === total) return rows;
      check(rows.length < total && r.items.length);
    }
    throw new Error('apig_incomplete');
  }
  const write = (action: string, path: string, body?: Row, query: Record<string,string> = {},
    method: Request['method'] = 'POST') =>
    request({ action, method, pathname: '/v1/' + path, query, body: structuredClone(body) });
  return { get, list, write };
}
