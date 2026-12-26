import { Hono } from 'hono';
import type postgres from 'postgres';
import { createHonoRouterAdapter } from '../hono-adapter.js';
import { registerAppApiStageOne } from '../routes/app-api-stage-one.js';
import { makeStageOneManagementRepo } from '../supabase-repo/app-api-stage-one.js';
import { assertUuid, type ServiceRpc } from './runtime-types.js';

const ACTIVE_IDENTITIES_URL = 'https://api.dev.teamclu.cn/v1/auth/identities';
const A = '2599f935-4f70-4090-9a2a-71fa42362699';
const B = '3bfbd199-a447-4f56-888a-b5b838211225';
const SHARED_ENVIRONMENT = '0f2f0e5b-119d-4507-bc38-d73374e95f30';
const PATH = '/internal/api/v1/stage-one-qa';

/** Invoke only the run-scoped operator function on the validated isolated connection. */
export function createQaOperatorManagementRpc(sql: postgres.Sql, runId: string): ServiceRpc {
  return async (operation, args) => {
    // Bind pre-serialized JSON as text so postgres.js does not serialize it again.
    const [row] = await sql<{ value: unknown }[]>`select teamclu_stage_one_qa.operator_management(
      ${runId}::uuid, ${operation}, ${JSON.stringify(args)}::text::jsonb
    ) as value`;
    return row?.value;
  };
}

type Options = {
  environmentId: string;
  routeId: string;
  managerUserId: string;
  memberUserId: string;
  cutoff: string;
  /** Only use an operator-provisioned SQL adapter for this run's isolated DB. */
  createRpc: () => ServiceRpc;
  fetcher?: typeof fetch;
  now?: () => number;
};

/** The normal Stage 1 management routes on a private, Job-local listener. */
export function createQaAcceptanceManagement({
  environmentId, routeId, managerUserId, memberUserId, cutoff, createRpc, fetcher = fetch, now = Date.now,
}: Options) {
  assertUuid(environmentId);
  assertUuid(routeId);
  assertUuid(managerUserId);
  assertUuid(memberUserId);
  const cutoffMs = Date.parse(cutoff);
  const remaining = () => cutoffMs - now();
  if (environmentId === SHARED_ENVIRONMENT || managerUserId === memberUserId || !Number.isFinite(cutoffMs) ||
      new Date(cutoffMs).toISOString() !== cutoff || !(remaining() > 0 && remaining() <= 12 * 60_000)) {
    throw Error('Invalid isolated QA management scope');
  }

  const app = new Hono();
  const router = createHonoRouterAdapter(app, {
    createRepository: ({ accessToken }) => makeStageOneManagementRepo({
      getCurrentUser: async () => {
        const timeout = Math.min(remaining(), 5000);
        if (!(timeout > 0) || accessToken.length > 4096) return null;
        // The normal dev Auth endpoint verifies this exact bearer and marks its
        // current identity. A merely linked identity does not confer authority.
        const response = await fetcher(ACTIVE_IDENTITIES_URL, {
          headers: { Authorization: 'Bearer ' + accessToken },
          redirect: 'error', signal: AbortSignal.timeout(timeout),
        });
        if (!response.ok || response.redirected) return null;
        const result = await response.json() as { items?: Array<{ userId?: string; isCurrent?: boolean }> };
        const current = Array.isArray(result?.items) ? result.items.filter(item => item?.isCurrent === true) : [];
        const userId = current[0]?.userId;
        if (current.length !== 1 || (userId !== managerUserId && userId !== memberUserId) || !(remaining() > 0)) return null;
        return { data: { user: { id: userId } } };
      },
      serviceRoleClient: async () => ({
        rpc: async (name: string, args: Record<string, unknown>) => {
          if (!(remaining() > 0) || args.p_environment_id !== environmentId ||
              args.p_target_app_id !== B || args.p_caller_user_id !== managerUserId) return denied();
          if (name === 'app_api_stage_one_put_route') {
            const input = args.p_input as { method?: string; path?: string; enabled?: boolean; callerAppIds?: string[] } | undefined;
            const callers = input?.callerAppIds;
            if (args.p_route_id !== routeId || input?.method !== 'GET' || input.path !== PATH || !Array.isArray(callers) ||
                !((args.p_expected_version === 0 && input.enabled === true && callers.length === 1 && callers[0] === A) ||
                  (args.p_expected_version === 1 && input.enabled === false && callers.length === 0))) return denied();
          } else if (name !== 'app_api_stage_one_list_routes') return denied();
          const rpc = createRpc();
          if (!(remaining() > 0)) return denied();
          try { return { data: await rpc(name, args) }; }
          catch (error) { return { error }; }
        },
      }),
    }),
    createAuthRepository: () => ({}),
  });
  registerAppApiStageOne(router, { environmentId, appAllowlist: new Set([A, B]) });
  return app;
}

function denied() {
  return { error: { code: 'PT403' } };
}
