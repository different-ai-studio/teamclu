import { stageOneUuid, isInternalApiRoute } from './stage-one.js';
import { preparationStates } from './stage-one-types.js';
import type { CatalogAccessInput, OperationAction, RequestAction } from '../repository-contract.js';

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid internal API management result');
}

function generation(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

// The self-service view never includes other callers or provider deployment details.
export function operationView(action: OperationAction, row: any, expectedId: unknown) {
  const { operationId, state, bindingVersion, routeVersion, granted } = row;
  check(operationId === expectedId && ['active','retiring','retired'].includes(state));
  check(generation(bindingVersion) && generation(routeVersion));
  const common = { operationId, state, bindingVersion, routeVersion };
  if (action === 'own' || action === 'withdraw') {
    check(typeof granted === 'boolean');
    return { ...common, granted };
  }
  const { bound, routeId, callerAppIds, enabled, desiredGeneration, appliedGeneration, preparationState } = row;
  check(typeof bound === 'boolean' && typeof enabled === 'boolean' && Array.isArray(callerAppIds));
  check(desiredGeneration == null || generation(desiredGeneration));
  check(appliedGeneration == null || generation(appliedGeneration));
  check(preparationState == null || preparationStates.includes(preparationState));
  return { ...common, bound, routeId: routeId === null ? null : stageOneUuid(routeId),
    callerAppIds: callerAppIds.map(stageOneUuid), enabled, desiredGeneration, appliedGeneration, preparationState };
}

export function requestView(action: RequestAction, data: any, appId: string, input: CatalogAccessInput) {
  const provider = action === 'inbox' || action === 'decision';
  function project(row: any) {
    const { id, callerAppId, targetAppId, purpose, version, status, createdAt, items, previewToken } = row;
    check((provider ? targetAppId : callerAppId) === appId);
    if (action === 'create') check(targetAppId === input.targetAppId);
    if (action === 'decision' || action === 'cancel') check(id === input.requestId);
    if (action === 'decision') check(callerAppId === input.callerAppId);
    check(typeof purpose === 'string' && typeof createdAt === 'string' && generation(version) && version > 0);
    check(['pending','approved','partial','rejected','cancelled'].includes(status));
    check(Array.isArray(items) && items.length > 0 && items.length <= 50);
    const preview = action === 'inbox' && status === 'pending';
    if (preview) check(typeof previewToken === 'string' && /^[a-f0-9]{64}$/.test(previewToken));
    return {
      id: stageOneUuid(id), callerAppId: stageOneUuid(callerAppId), targetAppId: stageOneUuid(targetAppId),
      purpose, version, status, createdAt, ...(preview && { previewToken }),
      items: items.map(({ operationId, method, path, documentVersion, status, unavailable }) => {
        check(isInternalApiRoute(method, path) && generation(documentVersion) && documentVersion > 0);
        check(['pending','approved','rejected','cancelled'].includes(status));
        return { operationId: stageOneUuid(operationId), method, path, documentVersion, status,
          ...(preview && typeof unavailable === 'boolean' && { unavailable }) };
      }),
    };
  }
  if (action !== 'list' && action !== 'inbox') return project(data);
  check(Array.isArray(data.items));
  return { items: data.items.map(project),
    nextCursor: data.nextCursor == null ? null : stageOneUuid(data.nextCursor) };
}
