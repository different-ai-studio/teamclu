import { isBindingRevision } from '../app-environments/access.js';
import type { OperationKey } from './b1-evidence.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';
import type { createScopedWithdrawalController } from './scoped-withdrawal.js';

// B1 creates a deployment attempt only for deploy. Undeploy has a null attempt.
export type WithdrawalKey = Omit<OperationKey, 'attemptId'> & { attemptId: null };
type ReadAck = (key: WithdrawalKey, gateway: string) => Promise<boolean>;

// The RPC compares the complete JSON value with the database fence.
function withdrawalFence(key: WithdrawalKey): WithdrawalKey {
  const { teamId, appId, appEnvironmentId, operationId, generation, bindingRevision, attemptId } = key;
  return { teamId, appId, appEnvironmentId, operationId, generation, bindingRevision, attemptId };
}

// No fallback to reading private tables or inferring ACK from an empty queue.
export function createB1AckReader(rpc: ServiceRpc): ReadAck {
  return async (key, gateway) =>
    (await rpc('app_api_b1_withdrawal_ack', { fence: withdrawalFence(key), gateway })) === true;
}

/** One gateway only. B1 owns final retirement under its own operation lock. */
export async function settleB1Withdrawal(
  key: WithdrawalKey,
  gatewayEnvironmentId: string,
  controller: ReturnType<typeof createScopedWithdrawalController>,
  readAck: ReadAck,
): Promise<'pending' | 'confirmed'> {
  const fence = withdrawalFence(key);
  for (const id of [fence.teamId, fence.appId, fence.appEnvironmentId, fence.operationId, gatewayEnvironmentId])
    assertUuid(id);
  if (fence.attemptId !== null || !isBindingRevision(fence.generation) || !isBindingRevision(fence.bindingRevision))
    throw Error('Invalid undeploy fence');

  await controller.reconcileWithdrawal(fence.operationId, gatewayEnvironmentId);
  return (await readAck(fence, gatewayEnvironmentId)) === true ? 'confirmed' : 'pending';
}

export async function withdrawalScope(operationId: string, rpc: ServiceRpc) {
  assertUuid(operationId);
  const value = await rpc('app_api_b1_withdrawal_scope', { op: operationId }) as
    (WithdrawalKey & { gateways: string[] }) | null;
  if (value === null) return null; // Legacy uninstall. The claim trigger is still authoritative.
  if (value.operationId !== operationId || value.attemptId !== null ||
      !isBindingRevision(value.generation) || !isBindingRevision(value.bindingRevision) ||
      !Array.isArray(value.gateways) || !value.gateways.length ||
      new Set(value.gateways).size !== value.gateways.length) throw Error('Invalid withdrawal inventory');
  for (const id of [value.teamId,value.appId,value.appEnvironmentId,...value.gateways]) assertUuid(id);
  return value;
}

export async function withdrawalReady(
  fence: { operationId: string; appId: string; environmentId: string; generation: string }, rpc: ServiceRpc,
) {
  const scope = await withdrawalScope(fence.operationId, rpc);
  if (!scope) return true;
  if (scope.appId !== fence.appId || scope.appEnvironmentId !== fence.environmentId ||
      scope.generation !== fence.generation) throw Error('Stale withdrawal inventory');
  const read = createB1AckReader(rpc);
  let complete = true;
  for (const gateway of scope.gateways) if (!await read(scope,gateway)) complete = false;
  return complete;
}
