import { isInternalApiVariable } from './internal-variables.js';
import { isDeepStrictEqual } from 'node:util';
import { isBindingRevision } from '../app-environments/access.js';
import { ApiError } from '../http-utils.js';
import type { FinalizeInput } from '../provisioning/app-deploy.js';
import { isContainerKind } from '../provisioning/app-runtime-spec.js';
import { buildScopedDeployment, type ScopedDeployment } from './deploy-receipt.js';

type DeploymentTarget = ScopedDeployment & {
  generation: string;
  // The attempt reserves a staging key. Only the sealed manifest supplies FC code.
  artifactKey: string | null;
  sealedArchive?: { locator: string; digest: string };
  image: string | null;
  gitCommitSha: string | null;
};

/** Per-operation dependency. The trusted worker pins team and source revision
 * from the claimed operation and reads the complete fenced credential set. */
export type ScopedDeploymentSource = {
  target: DeploymentTarget;
  read(signal?: AbortSignal): Promise<{
    target: DeploymentTarget;
    apigTargets?: string[];
    originSecret?: Parameters<typeof buildScopedDeployment>[5];
    callers: Parameters<typeof buildScopedDeployment>[1];
    providers: Parameters<typeof buildScopedDeployment>[2];
  } | null>;
};

export class ScopedWriteRejected extends ApiError {}

function unavailable(): never {
  throw new ScopedWriteRejected(409, 'app_runtime_identity_unverified', 'Scoped deployment could not be verified');
}

export async function prepareScopedDeployment(
  source: ScopedDeploymentSource,
  input: FinalizeInput,
  env = process.env,
) {
  async function snapshot() {
    try {
      const r = input.resources;
      const material = structuredClone(await source.read(input.verificationSignal));
      if (
        !material ||
        !isDeepStrictEqual(material.target, source.target) ||
        !r ||
        !input.requireConfirmedDeployment ||
        !input.declaration ||
        !input.verifyRuntimeSecrets ||
        input.stageOneEnv
      )
        unavailable();
      const { target, callers, providers } = material;
      const { appId, appEnvironmentId, attemptId, revision, generation, artifactKey, sealedArchive, image, gitCommitSha } =
        target;
      if (
        appId !== input.appId ||
        appId !== r.appId ||
        r.orgId !== input.orgId ||
        appEnvironmentId !== input.deploymentEnvironmentId ||
        appEnvironmentId !== r.environmentId ||
        attemptId !== r.deploymentAttemptId ||
        generation !== String(r.generation) ||
        !isBindingRevision(generation) ||
        r.functionName !== input.fcFunctionName ||
        artifactKey !== r.artifactKey ||
        image !== (input.image ?? null) ||
        gitCommitSha !== (input.gitCommitSha ?? null) ||
        !(/^sha256:[a-f0-9]{64}$/.test(revision) || (/^[a-f0-9]{40}$/.test(revision) && revision === gitCommitSha))
      )
        unavailable();
      const prefix =
        r.functionNamingMode === 'environment_code'
          ? 'env-deployments/' + appEnvironmentId + '/'
          : 'apps/' + appId + '/deploys/';
      if (
        isContainerKind(input.declaration.build.kind)
          ? !image || artifactKey !== null || sealedArchive !== undefined || input.ossObjectName !== ''
          : image !== null ||
            artifactKey !== prefix + attemptId + '/code.zip' ||
            !sealedArchive ||
            !/^sha256:[a-f0-9]{64}$/.test(revision) ||
            sealedArchive.digest !== revision ||
            sealedArchive.digest !== input.archiveEvidence?.digest ||
            sealedArchive.locator !== input.archiveEvidence.locator
      )
        unavailable();
      return { material, variables: buildScopedDeployment(target, callers, providers, env, material.apigTargets, material.originSecret) };
    } catch {
      // Neither reader errors nor credential details may escape to the client.
      unavailable();
    }
  }
  const first = await snapshot();
  return async (variables: Record<string, string>) => {
    const current = await snapshot();
    if (
      !isDeepStrictEqual(first, current) ||
      Object.keys(variables).some((key) => isInternalApiVariable(key))
    )
      unavailable();
    Object.assign(variables, current.variables);
  };
}
