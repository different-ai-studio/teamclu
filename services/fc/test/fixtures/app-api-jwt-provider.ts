import { importJWK, jwtVerify, decodeProtectedHeader, type JWK, type JWTPayload } from 'jose';
import { makeFcOps } from '../../src/lib/app-platform/aliyun/fc.js';
import type { OriginAuthConfig, OriginTarget } from '../../src/lib/apps-origin-auth.js';

export type EntryConfig = {
  authType: string; disableURLInternet: boolean; methods: string[];
  authConfig: { JWKS: { keys: JWK[] }; TokenLookup: string; ClaimPassBy: string };
};

/** SDK boundary fixture: the real provider serializes writes and audits readback.
 * It is not an FC server and cannot prove provider algorithm/lookup support.
 */
export function providerFixture(originAuth: OriginAuthConfig, target: OriginTarget) {
  let config: EntryConfig;
  const endpoint = 'https://app-hash.cn-shenzhen-vpc.fcapp.run';
  let extraTriggers: unknown[] = [];
  let extraDomains: unknown[] = [];
  const client = {
    async createTrigger(_name: string, request: any) { config = JSON.parse(request.body.triggerConfig); },
    async getTrigger() { return { body: { triggerConfig: JSON.stringify(config), httpTrigger: { urlIntranet: endpoint } } }; },
    async listTriggers() { return { body: { triggers: [{ triggerType: 'http', triggerName: 'http' }, ...extraTriggers] } }; },
    async listCustomDomains() { return { body: { customDomains: extraDomains } }; },
  };
  const ops = makeFcOps(client as any, { bucket: 'fixture-only', role: 'acs:ram::1:role/fc', region: 'cn-shenzhen', originAuth });
  return {
    ops, endpoint, target,
    get config() { return config; },
    set config(value: EntryConfig) { config = value; },
    set extraTriggers(value: unknown[]) { extraTriggers = value; },
    set extraDomains(value: unknown[]) { extraDomains = value; },
  };
}

/** Explicit local semantics model, NOT FC emulation. Only uses the supplied
 * single header lookup, then real JOSE signature verification. Mixed key sets
 * are a controlled JOSE experiment, never evidence FC accepts mixed JWKS.
 */
export async function verifyEntryModel(config: EntryConfig, headers: Headers, method: string, now: Date): Promise<JWTPayload> {
  if (config.authType !== 'jwt' || config.disableURLInternet !== true || !config.methods.includes(method)) throw new Error('Rejected entry');
  const [source, name, prefix, ...extra] = config.authConfig.TokenLookup.split(':');
  if (source !== 'header' || prefix === undefined || extra.length) throw new Error('Unsupported lookup model');
  const raw = headers.get(name);
  if (!raw || !raw.startsWith(prefix)) throw new Error('Missing entry credential');
  const token = raw.slice(prefix.length);
  const protectedHeader = decodeProtectedHeader(token);
  const candidates = config.authConfig.JWKS.keys.filter(key => key.kid === protectedHeader.kid && key.alg === protectedHeader.alg);
  if (candidates.length !== 1 || !['HS256', 'RS256'].includes(protectedHeader.alg)) throw new Error('Unknown entry key');
  const key = await importJWK(candidates[0], protectedHeader.alg);
  return (await jwtVerify(token, key, { algorithms: [protectedHeader.alg], currentDate: now })).payload;
}
