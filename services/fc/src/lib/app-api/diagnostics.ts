import { isInternalApiRoute } from './stage-one.js';

// This is evidence of a Kong configuration, never a successful FC invocation.
export function diagnosticReceipt(row: any, operationId: string) {
  const { method, path, desired, effective, preparationState, desiredGeneration, appliedGeneration } = row;
  const generation = (v: unknown) => v === null || (Number.isSafeInteger(v) && Number(v) >= 0);
  if (row.operationId !== operationId || !isInternalApiRoute(method,path) ||
      typeof desired !== 'boolean' || (effective !== null && typeof effective !== 'boolean') ||
      !generation(desiredGeneration) || !generation(appliedGeneration) ||
      ![null,'disabled','waiting_deploy','waiting_key','verifying','publishing','ready','failed','suspended'].includes(preparationState) ||
      (effective !== null && (desiredGeneration === null || appliedGeneration === null ||
        appliedGeneration < desiredGeneration || (effective && !desired)))) {
    throw Error('Invalid gateway evidence');
  }
  const waitingDeployment = preparationState === 'waiting_deploy' &&
    ['caller','provider','both'].includes(row.waitingDeployment) ? row.waitingDeployment : null;
  const reason = !desired ? (desiredGeneration === null || effective === false ? 'no_match' : 'withdrawal_pending')
    : effective === true ? 'gateway_confirmed'
    : ['waiting_deploy','waiting_key','verifying'].includes(preparationState) ? 'credentials_pending'
    : preparationState === 'publishing' ? 'acl_pending' : 'unknown';
  return { operationId, method, path, desired, effective, preparationState, waitingDeployment, reason,
    desiredGeneration, appliedGeneration, lastProbeAt:null, guardVerified:null, invokeEnabled:false };
}
