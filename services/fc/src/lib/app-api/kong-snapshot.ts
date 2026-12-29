import { readAppSecretsEncryptionKey, requireAppSecretsEncryptionKey } from '../provisioning/app-secrets.js';
import { callerCredentialKind, openCaller } from './caller-credentials.js';
import { assertLegacyRoute, compileKongRoute, type ApprovedRoute } from './kong-route-spec.js';
import { hashKongSnapshot, prepareKongSnapshot, type ApprovedCaller, type ApprovedKongSnapshot, type ScopedInventory } from './kong-publication.js';
import { validatePublicKeyMetadata, type PublicKeyMetadata } from './public-keys.js';
import { appJwtSigningKey, assertUuid, type CallerBinding } from './runtime-types.js';

type Origin = Pick<ApprovedRoute, 'gatewayHost' | 'upstreamOrigin'>;
type Inventory = ReadonlyMap<string, Origin>;
type SnapshotRows = {
  routes: (Omit<ApprovedRoute, 'environmentId' | 'gatewayHost' | 'upstreamOrigin' | 'privateKeyPath'> & {
    fcEndpoint: string; keyRevision: number; publicKeyPem: string;
  })[];
  callers: (Omit<ApprovedCaller, 'password'> & CallerBinding & { secretKind: string; ciphertext: string })[];
};

export function readKongInventory(env: NodeJS.ProcessEnv, environmentId: string): Inventory {
  const direct = env.APP_API_DIRECT_KONG_INVENTORY;
  // Accept existing dev manifests during the inventory variable transition.
  const legacy = env.APP_API_STAGE_ONE_PUBLISHER_INVENTORY;
  if (direct !== undefined && legacy !== undefined && direct !== legacy) {
    throw Error('Conflicting Kong inventory configuration');
  }
  const raw = direct ?? legacy;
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
    throw Error('Invalid Kong inventory configuration');
  }
}

const legacyCallerFields = new Set([
  'environmentId','teamId','appId','id','username','credentialRevision','secretKind','ciphertext',
  'attemptId','appEnvironmentId','secretId','encryptionVersion','version',
]);

export function buildKongSnapshot(
  environmentId: string, generation: number, input: unknown, inventory: Inventory, env: NodeJS.ProcessEnv,
  scope: ReadonlySet<string> | { registry: ReadonlyMap<string, { teamId: string; callerAppIds: string[] }> },
) {
  const rows = input as SnapshotRows;
  if (!rows || !Array.isArray(rows.routes) || rows.routes.length > 1000 ||
      !Array.isArray(rows.callers) || rows.callers.length > 100000) throw Error('Invalid Kong rows');

  if (Object.keys(rows).some(field=>field!=='routes' && field!=='callers') ||
      rows.callers.some(c=>Object.keys(c).some(field=>!legacyCallerFields.has(field)) || ('version' in c && c.version!==1)))
    throw Error('unexpected scoped inventory');
  rows.routes.forEach(route=>assertLegacyRoute(route));
  const sourceCallers = new Map(rows.callers.map(caller => [caller.appId, caller]));
  if (sourceCallers.size !== rows.callers.length) throw Error('Duplicate Kong caller');
  if ('registry' in scope) {
    // Check the whole generation before decrypting even one credential.
    const referenced = new Set<string>();
    for (const route of rows.routes) {
      const target = scope.registry.get(route.targetAppId);
      if (!target || target.teamId !== route.teamId || !Array.isArray(route.callerAppIds)) throw Error('Invalid registry scope');
      const callers = new Set(target.callerAppIds);
      for (const id of route.callerAppIds) {
        const caller = sourceCallers.get(id);
        if (!callers.has(id) || caller?.teamId !== target.teamId || caller.environmentId !== environmentId) {
          throw Error('Invalid registry scope');
        }
        referenced.add(id);
      }
    }
    if (referenced.size !== sourceCallers.size) throw Error('Unexpected registry caller');
  }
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
        if (typeof ciphertext !== 'string' || ciphertext.length > 1500) throw Error('Kong credential unavailable');
        if (!encryptionKeyChecked) {
          const value = readAppSecretsEncryptionKey(env);
          const encryptionKey = requireAppSecretsEncryptionKey(env);
          const base64 = encryptionKey.toString('base64');
          const base64url = encryptionKey.toString('base64url');
          if (value !== base64 && value !== base64.slice(0, -1) &&
              value !== base64url && value !== base64url + '=') throw Error('Kong encryption key unavailable');
          encryptionKeyChecked = true;
        }
        const password = openCaller(environmentId, appId, source, env);
        if (password.length < 20 || password.length > 256 || /[\x00-\x20\x7f]/.test(password)) throw Error('Kong credential unavailable');
        caller = { environmentId, teamId, appId, id, username, credentialRevision, password };
      } else if ('secretId' in source || 'appEnvironmentId' in source || 'encryptionVersion' in source) {
        throw Error('Kong credential unavailable');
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
    if (previousKey && JSON.stringify(previousKey) !== JSON.stringify(key)) throw Error('Conflicting Kong key');
    if (!previousKey) {
      try {
        if (typeof publicKeyPem !== 'string' || publicKeyPem.length > 4096) throw Error();
        validatePublicKeyMetadata(key);
      } catch {
        continue;
      }
    }

    if (!Array.isArray(callerAppIds) || callerAppIds.length > 100) throw Error('Invalid Kong grants');
    const approvedCallers = callerAppIds.flatMap(appId => {
      // Verify scope before opening any ciphertext.
      if (!('registry' in scope) && !scope.has(appId)) return [];
      if (sourceCallers.get(appId)?.teamId !== teamId) return [];
      const caller = verifyCaller(appId);
      return caller ? [caller] : [];
    });
    if (!approvedCallers.length) continue;
    keys.set(targetAppId, key);
    for (const caller of approvedCallers) callers.set(caller.appId, caller);
    routes.push({
      environmentId, teamId, targetAppId, ...origin, method, path,
      fcOriginAuth: true,
      callerAppIds: approvedCallers.map(caller => caller.appId), keyId, privateKeyPath: binding.privateKeyPath,
    });
  }

  const inputSnapshot = { mode: 'stage-one-internal' as const, environmentId, generation, routes, callers: [...callers.values()] };
  const snapshot = { ...inputSnapshot, snapshotHash: hashKongSnapshot(inputSnapshot) };
  prepareKongSnapshot(snapshot);
  return { snapshot, signingKeys: [...keys.values()] };
}


/** Both complete inventories must be captured under the same gateway fence. */
export function mergeKongSnapshot(legacy: ApprovedKongSnapshot, scoped: ScopedInventory): ApprovedKongSnapshot {
  if (legacy.scoped !== undefined || !scoped) throw Error('complete scoped inventory required');
  prepareKongSnapshot(legacy);
  const snapshot = structuredClone({...legacy, scoped});
  snapshot.snapshotHash = hashKongSnapshot(snapshot);
  prepareKongSnapshot(snapshot);
  return snapshot;
}
