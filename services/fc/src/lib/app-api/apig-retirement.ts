import { createApigClient, type ApigCall, type ApigConfig } from './apig-client.js';
import { check } from './apig-client-transport.js';
import { sealedCallerCandidate } from './caller-credentials.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';

type Exit = {
  kind: 'rotate' | 'undeploy'; appId: string; appEnvironmentId: string; operationId: string;
  gatewayEnvironmentId: string; instanceId: string; namespace: Pick<ApigConfig, 'region' | 'accountId' | 'environmentId' | 'httpApiId'>;
  consumerId: string | null; reservationId: string | null; secretId: string | null;
};

// The same operation can be observed by multiple instances. Disable is
// monotonic. Only the current, locked proof can commit a replacement.
export async function runApigRetirement({config, rpc, call, signal, env=process.env}: {
  config: ApigConfig; rpc: ServiceRpc; call?: ApigCall; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
}) {
  try {
    const running = () => !signal?.aborted;
    check(running());
    const proof = await rpc('app_api_apig_exit_next',{p_gateway:config.gatewayEnvironmentId}) as Exit | null;
    if (proof === null) return false;
    check(['rotate','undeploy'].includes(proof.kind) && proof.gatewayEnvironmentId===config.gatewayEnvironmentId &&
      proof.instanceId===config.instanceId);
    for (const field of ['region','accountId','environmentId','httpApiId'] as const)
      check(proof.namespace[field]===config[field]);
    for (const value of [proof.appId, proof.appEnvironmentId, proof.operationId]) assertUuid(value);
    // A shutdown can race the proof RPC itself. Leave the exit pending for
    // replay if it arrives before either the disable or its final ACK.
    const current = async () => running() &&
      await rpc('app_api_apig_exit_current',{p_proof:proof})===true && running();
    check(await current());
    if (proof.reservationId !== null) {
      assertUuid(proof.reservationId);
      assertUuid(proof.secretId);
      await createApigClient(config,call).disable(proof.appEnvironmentId,proof.reservationId,proof.consumerId,current);
    } else check(proof.kind==='undeploy' && proof.secretId===null && proof.consumerId===null);
    check(await current());
    const candidate = proof.kind==='rotate'
      ? sealedCallerCandidate(config.gatewayEnvironmentId,proof.appId,proof.appEnvironmentId,env) : null;
    check(await rpc('app_api_apig_exit_finish',{p_proof:proof,p_secret:candidate?.secretId ?? null,
      p_ciphertext:candidate?.ciphertext ?? null})===true);
    return true;
  } catch {
    throw Error('apig_retirement_unconfirmed');
  }
}
