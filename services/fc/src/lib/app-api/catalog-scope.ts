import { ApiError } from '../http-utils.js';
import { stageOneUuid } from './stage-one.js';

/** Only the server supplies these current membership and deployment associations. */
type VerifiedActor = { userId: string; teamIds: readonly string[] };
type AppContext = {
  appId: string;
  teamId: string;
  environments: readonly {
    /** Null identifies the pre-A1 single deployment context only. */
    appEnvironmentId: string | null;
    gatewayEnvironmentIds: readonly string[];
  }[];
};
type EnvironmentSelection = { targetAppEnvironmentId: string; callerAppEnvironmentId?: string };

const conflict = () => new ApiError(409, 'app_api_ambiguous_environment', 'A unique deployment context is required');
const hidden = () => new ApiError(404, 'app_api_not_found', 'Internal API resource not found');

function selectEnvironment(app: AppContext, selectedId?: string) {
  if (selectedId === undefined) {
    const [only] = app.environments;
    if (app.environments.length !== 1 || only.appEnvironmentId !== null || only.gatewayEnvironmentIds.length !== 1) {
      throw conflict();
    }
    return only;
  }
  const id = stageOneUuid(selectedId);
  const matches = app.environments.filter(env => env.appEnvironmentId === id);
  if (!matches.length) throw hidden();
  if (matches.length !== 1) throw conflict();
  return matches[0];
}

/**
 * Resolve resource scope, never grant permission. The operation's transaction must
 * recheck membership, associations and the required provider or caller role.
 * A missing or expired authenticated session is represented by null.
 */
export function resolveApiScope(
  actor: VerifiedActor | null,
  { target, caller }: { target: AppContext; caller?: AppContext },
  selection?: EnvironmentSelection,
) {
  if (!actor?.userId) throw new ApiError(401, 'unauthorized', 'Sign in again');
  if (!actor.teamIds.includes(target.teamId)) throw new ApiError(403, 'app_api_forbidden', 'Team membership required');
  if (caller && caller.teamId !== target.teamId) throw hidden();
  if (selection && (!selection.targetAppEnvironmentId || Boolean(caller) !== Boolean(selection.callerAppEnvironmentId))) {
    throw conflict();
  }
  const provider = selectEnvironment(target, selection?.targetAppEnvironmentId);
  const consumer = caller && selectEnvironment(caller, selection?.callerAppEnvironmentId);
  const shared = new Set(provider.gatewayEnvironmentIds.filter(id => !consumer || consumer.gatewayEnvironmentIds.includes(id)));
  if (shared.size !== 1) throw conflict();
  const [gatewayEnvironmentId] = shared;
  return {
    userId: stageOneUuid(actor.userId),
    teamId: stageOneUuid(target.teamId),
    targetAppId: stageOneUuid(target.appId),
    targetAppEnvironmentId: provider.appEnvironmentId,
    gatewayEnvironmentId: stageOneUuid(gatewayEnvironmentId),
    ...(caller && { callerAppId: stageOneUuid(caller.appId), callerAppEnvironmentId: consumer.appEnvironmentId }),
  };
}
