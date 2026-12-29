import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { environmentPilotEnabled } from "../lib/app-environments/access.js";
import { adoptFcEntry, fcEnabled, type FcBaseline } from "../lib/app-environments/fc-switch.js";
import { uuid } from "../lib/app-environments/inventory.js";
import { environmentUnavailable } from "../lib/app-environments/resolve.js";
import { usesPrivateFcOrigin } from "../lib/apps-origin-auth.js";
import type { makeAppsRepo } from "../lib/app-platform/service/apps.js";
import type { AppTarget, SourcePin } from "../lib/repository-contract.js";
import { createServiceRoleClient } from "../lib/supabase.js";

type Scope = { appId: string; environmentId: string; attemptId: string };
type Repository = Pick<ReturnType<typeof makeAppsRepo>, "actionScope" | "finalizeDeploy" | "appEnvironmentId"> & {
  getAdminWhoami(): Promise<{operator: boolean; userId: string; support: unknown}>;
  resolveBuildSource(target: AppTarget): Promise<SourcePin>;
};
type Dependencies = {
  repository(): Promise<Repository>;
  admin: Parameters<typeof adoptFcEntry>[0]["admin"];
};

/** Finalize a fresh B2 attempt. No recoverable witness is issued. In
 * particular, a replay of a successful finalize cannot authorize adoption. */
export async function prepareFcAdoption(deps: Dependencies, { appId, environmentId, attemptId }: Scope,
  input: Parameters<Repository["finalizeDeploy"]>[1]) {
  const scope = { appId, environmentId };
  async function authorize() {
    if (![appId, environmentId, attemptId].every(id => typeof id === "string" && uuid.test(id)) ||
        !usesPrivateFcOrigin() || !environmentPilotEnabled(appId) ||
        !fcEnabled(scope, "adopt") || fcEnabled(scope, "deploy")) environmentUnavailable();
    const repo = await deps.repository();
    const actor = await repo.getAdminWhoami();
    if (!actor.userId || actor.operator !== true || actor.support !== null || repo.appEnvironmentId !== environmentId ||
        await repo.actionScope(appId, "admin") !== environmentId) environmentUnavailable();
    return { repo, userId: actor.userId };
  }

  if (!input || ["appId","appEnvironmentId","environmentId","gatewayEnvironmentId"].some(k => Object.hasOwn(input, k)) ||
      input.attemptId !== attemptId || input.sourcePin?.appId !== appId ||
      input.sourcePin.appEnvironmentId !== environmentId) environmentUnavailable();
  const { repo, userId } = await authorize();
  let captured: FcBaseline | undefined;
  const result = await repo.finalizeDeploy(appId, input, value => { captured = value; });
  const baseline = captured;
  if (!baseline || result?.status !== "live" || result.appEnvironmentId !== environmentId ||
      result.attemptId !== attemptId || baseline.deploymentId !== attemptId || baseline.releaseId !== result.releaseId ||
      baseline.target.appId !== appId || baseline.target.environmentId !== environmentId) environmentUnavailable();

  // A separate, single-use operation. Consume the capability synchronously
  // before any await, including reauthentication and read-only preflight.
  let consumed = false;
  return {
    releaseId: baseline.releaseId,
    async adopt() {
      if (consumed) environmentUnavailable();
      consumed = true;
      const fresh = await authorize();
      if (fresh.userId !== userId) environmentUnavailable();
      const source = await fresh.repo.resolveBuildSource({ appId, appEnvironmentId: environmentId });
      if (source.repositoryId !== baseline.repositoryId || source.bindingRevision !== baseline.bindingRevision)
        environmentUnavailable();
      return adoptFcEntry({
        admin: deps.admin, userId,
        async expected(site, deploymentId) {
          if (site.appId !== appId || site.environmentId !== environmentId || deploymentId !== attemptId)
            environmentUnavailable();
          return baseline;
        },
      }, scope, randomUUID());
    },
  };
}

async function main() {
  const [action, appId, environmentId, attemptId, ...extra] = process.argv.slice(2);
  if (action !== "--finalize-baseline" || extra.length || process.stdin.isTTY) environmentUnavailable();
  const lines = createInterface({ input: process.stdin, terminal: false });
  try {
    const stream = lines[Symbol.asyncIterator]();
    const { accessToken, finalize } = JSON.parse((await stream.next()).value);
    if (typeof accessToken !== "string" || !accessToken.trim()) environmentUnavailable();
    const { makeBusinessRepoFactory } = await import("../index.js");
    const factory = makeBusinessRepoFactory();
    const pending = await prepareFcAdoption({
      repository: async () => (await factory({accessToken})).withAppEnvironment(environmentId),
      admin: createServiceRoleClient(),
    }, { appId, environmentId, attemptId }, finalize);
    const challenge = randomUUID();
    process.stdout.write(JSON.stringify({ status:"baseline_live", appId, environmentId, attemptId,
      releaseId:pending.releaseId, challenge }) + "\n");
    const answer = await stream.next();
    if (answer.done || answer.value !== "ADOPT " + challenge) environmentUnavailable();
    const receipt = await pending.adopt();
    process.stdout.write(JSON.stringify({ status:"adopted", operationId:receipt.operationId,
      generation:receipt.generation, versionId:receipt.to }) + "\n");
  } finally {
    lines.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("Stopped. Check the original deployment and adoption state before any further action.\n");
    process.exitCode = 1;
  });
}
