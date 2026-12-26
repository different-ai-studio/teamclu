import { open, readAppSecretsEncryptionKey, requireAppSecretsEncryptionKey } from '../provisioning/app-secrets.js';
import { callerCredentialKind } from './caller-credentials.js';
import { compileKongRoute, type ApprovedRoute } from './kong-route-spec.js';
import { hashKongSnapshot, prepareKongSnapshot, type ApprovedCaller } from './kong-publisher.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { appJwtSigningKey, assertUuid, type ServiceIdentity } from './runtime-types.js';

type Origin = Pick<ApprovedRoute, 'gatewayHost' | 'upstreamOrigin'>;
type Inventory = ReadonlyMap<string, Origin>;
type SnapshotRows = {
  routes: (Omit<ApprovedRoute, 'environmentId' | 'gatewayHost' | 'upstreamOrigin' | 'privateKeyPath'> & {
    fcEndpoint: string; keyRevision: number; publicKeyPem: string;
  })[];
  callers: (Omit<ApprovedCaller, 'password'> & { secretKind: string; ciphertext: string })[];
};

export function readPublisherInventory(raw: string | undefined, environmentId: string): Inventory {
  try {
    if (!raw || Buffer.byteLength(raw) > 1024 * 1024) throw Error();
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    const inventory = new Map<string, Origin>();
    for (const [appId, candidate] of Object.entries(value)) {
      assertUuid(appId);
      const origin = candidate as Origin;
      if (!origin || Object.keys(origin).length !== 2 ||
        typeof origin.gatewayHost !== 'string' || typeof origin.upstreamOrigin !== 'string') throw Error();
      const { gatewayHost, upstreamOrigin } = origin;
      compileKongRoute({
        environmentId, teamId: environmentId, targetAppId: appId, gatewayHost, upstreamOrigin,
        method: 'GET', path: '/internal/api/v1/check', callerAppIds: [environmentId],
        ...appJwtSigningKey(appId),
      });
      inventory.set(appId, { gatewayHost, upstreamOrigin });
    }
    return inventory;
  } catch {
    throw Error('Invalid Stage 1 publisher inventory');
  }
}

export function buildPublisherSnapshot(
  identity: ServiceIdentity, generation: number, input: unknown, inventory: Inventory, env: NodeJS.ProcessEnv,
  appAllowlist?: ReadonlySet<string>,
) {
  const { environmentId } = identity;
  const rows = input as SnapshotRows;
  if (!rows || !Array.isArray(rows.routes) || rows.routes.length > 1000 ||
      !Array.isArray(rows.callers) || rows.callers.length > 100000) throw Error('Invalid publisher rows');

  const sourceCallers = new Map(rows.callers.map(caller => [caller.appId, caller]));
  if (sourceCallers.size !== rows.callers.length) throw Error('Duplicate publisher caller');
  const verifiedCallers = new Map<string, ApprovedCaller | null>();
  const callers = new Map<string, ApprovedCaller>();
  const keys = new Map<string, PublicKeyMetadata>();
  const routes: ApprovedRoute[] = [];

  let encryptionKeyChecked = false;
  function verifyCaller(appId: string): ApprovedCaller | null {
    if (verifiedCallers.has(appId)) return verifiedCallers.get(appId) ?? null;
    const source = sourceCallers.get(appId);
    let caller = null;
    if (source) {
      const { id, username, credentialRevision, teamId, secretKind, ciphertext } = source;
      assertUuid(id); assertUuid(teamId);
      if (source.environmentId === environmentId && username === `app-${id}` && credentialRevision === 1 &&
          secretKind === callerCredentialKind(environmentId, appId)) {
        // SQL reported an eligible binding. A storage/decryption failure must
        // retry the job instead of turning a valid grant into a withdrawal.
        if (typeof ciphertext !== 'string' || ciphertext.length > 1500) throw Error('Publisher credential unavailable');
        if (!encryptionKeyChecked) {
          const value = readAppSecretsEncryptionKey(env);
          const encryptionKey = requireAppSecretsEncryptionKey(env);
          const base64 = encryptionKey.toString('base64');
          const base64url = encryptionKey.toString('base64url');
          if (value !== base64 && value !== base64.slice(0, -1) &&
              value !== base64url && value !== base64url + '=') throw Error('Publisher encryption key unavailable');
          encryptionKeyChecked = true;
        }
        const password = open(secretKind, ciphertext, env);
        if (password.length < 20 || password.length > 256 || /[\x00-\x20\x7f]/.test(password)) throw Error('Publisher credential unavailable');
        caller = { environmentId, teamId, appId, id, username, credentialRevision, password };
      }
    }
    verifiedCallers.set(appId, caller);
    return caller;
  }

  for (const { teamId, targetAppId, fcEndpoint, method, path, callerAppIds, keyId, keyRevision, publicKeyPem } of rows.routes) {
    const origin = inventory.get(targetAppId);
    if (!origin || origin.upstreamOrigin !== fcEndpoint) continue;
    const binding = appJwtSigningKey(targetAppId);
    const key = { environmentId, teamId, appId: targetAppId, keyId, revision: keyRevision, publicKeyPem };
    const previousKey = keys.get(targetAppId);
    if (previousKey && JSON.stringify(previousKey) !== JSON.stringify(key)) throw Error('Conflicting publisher key');
    if (!previousKey) {
      try {
        if (typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096) throw Error();
        validatePublicKeyMetadata(key);
      } catch {
        continue;
      }
    }

    if (!Array.isArray(callerAppIds) || callerAppIds.length > 100) throw Error('Invalid publisher grants');
    const approvedCallers = callerAppIds.flatMap(appId => {
      // Verify scope before opening any ciphertext.
      if (appAllowlist && !appAllowlist.has(appId)) return [];
      if (sourceCallers.get(appId)?.teamId !== teamId) return [];
      const caller = verifyCaller(appId);
      return caller ? [caller] : [];
    });
    if (!approvedCallers.length) continue;
    keys.set(targetAppId, key);
    for (const caller of approvedCallers) callers.set(caller.appId, caller);
    routes.push({
      environmentId, teamId, targetAppId, ...origin, method, path,
      ...(env.APP_API_DIRECT_KONG_ENABLED === "true" ? { fcOriginAuth: true as const } : {}),
      callerAppIds: approvedCallers.map(caller => caller.appId), keyId, privateKeyPath: binding.privateKeyPath,
    });
  }

  const inputSnapshot = { mode: 'stage-one-internal' as const, environmentId, generation, routes, callers: [...callers.values()] };
  const snapshot = { ...inputSnapshot, snapshotHash: hashKongSnapshot(inputSnapshot) };
  prepareKongSnapshot(snapshot);
  return { snapshot, signingKeys: [...keys.values()] };
}
