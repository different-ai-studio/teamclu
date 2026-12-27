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
  // During a rolling upgrade the old RPC supplies none of these fields.
  const { publicationState = 'unknown', observedAt = null, guardStatus = null } = row;
  if (!['pending','retrying','confirmed','failed','unknown'].includes(publicationState) ||
      ![null,'unverified','probe_passed','risk_accepted'].includes(guardStatus) ||
      (publicationState === 'confirmed' && (effective === null || effective !== desired)) ||
      (observedAt !== null && (publicationState !== 'confirmed' || typeof observedAt !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(observedAt) ||
        !Number.isFinite(Date.parse(observedAt))))) {
    throw Error('Invalid diagnostic evidence');
  }
  const waitingDeployment = preparationState === 'waiting_deploy' &&
    ['caller','provider','both'].includes(row.waitingDeployment) ? row.waitingDeployment : null;
  const reason = !desired ? (desiredGeneration === null || effective === false ? 'no_match' : 'withdrawal_pending')
    : effective === true ? 'gateway_confirmed'
    : ['waiting_deploy','waiting_key','verifying'].includes(preparationState) ? 'credentials_pending'
    : preparationState === 'publishing' ? 'acl_pending' : 'unknown';
  return { operationId, method, path, desired, effective, preparationState, waitingDeployment, reason,
    desiredGeneration, appliedGeneration, publicationState, observedAt, guardStatus,
    // Admin readback can precede proxy convergence, including on withdrawal.
    dataPlaneState:'unknown', lastProbeAt:null, guardVerified:null, invokeEnabled:false };
}
