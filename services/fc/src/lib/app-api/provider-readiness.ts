import type { ScopedDeployment } from './deploy-receipt.js';
import { scopedProviderJwks, type ScopedProvider } from './scoped-key-jobs.js';
import { isDeepStrictEqual } from 'node:util';
import { assertUuid } from './runtime-types.js';

type ScopedObservation = {
  attemptId:string; keyId:string; pluginVersion:number; mountedThumbprint:string|null;
  signedProbe: {
    appId:string; appEnvironmentId:string; gatewayEnvironmentId:string; reservationId:string;
    attemptId:string; revision:string; keyId:string; nonce:string; thumbprint:string; verified:boolean;
  }; status:number; body:unknown;
};

/** Combine independent observations from trusted workers. A negative App
 * readiness response alone never demonstrates that Kong can sign. */
export function scopedProviderReady(deployment:ScopedDeployment, provider:ScopedProvider,
  nonce:string, observed:ScopedObservation):boolean {
  try {
    assertUuid(nonce);
    assertUuid(deployment.attemptId);
    scopedProviderJwks(provider);
    const {appId,appEnvironmentId,teamId,revision} = deployment;
    const {binding,key} = provider;
    const proof = {appId,appEnvironmentId,gatewayEnvironmentId:binding.gatewayEnvironmentId,
      attemptId:deployment.attemptId, revision,nonce,thumbprint:key.thumbprint};
    return binding.teamId===teamId && binding.appId===appId && binding.appEnvironmentId===appEnvironmentId &&
      typeof revision==='string' && !!revision.trim() && observed.attemptId===deployment.attemptId &&
      observed.pluginVersion===2 && observed.keyId===key.keyId && isDeepStrictEqual(observed.signedProbe,
        {...proof,reservationId:binding.reservationId,keyId:key.keyId,verified:true}) &&
      observed.mountedThumbprint===key.thumbprint && observed.status===401 &&
      isDeepStrictEqual(observed.body,proof);
  } catch { return false; }
}
