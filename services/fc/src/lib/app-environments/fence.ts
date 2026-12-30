import type { EnvironmentOperations, OperationFence } from "./operations.js";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { lifecycleRpc } from "../app-lifecycle.js";
import { ApiError } from "../http-utils.js";

export type Fence = { appId: string; environmentId: string; operationId: string; generation: number };
type Client = { rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }> };

function stale(): never {
  throw new ApiError(409, "stale_environment_operation", "This operation no longer owns the environment.");
}

export function operationFence(row: any, expected: string | null): Fence | null {
  if (!expected && !row?.environment_id) return null;
  if (!expected || row?.environment_id !== expected || !row.id || !row.app_id ||
      !Number.isSafeInteger(row.generation) || row.generation <= 0) stale();
  return { appId: row.app_id, environmentId: expected, operationId: row.id, generation: row.generation };
}

export async function assertFence(f: Fence | OperationFence, db?: Client): Promise<void> {
  const client = db ?? createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  }).schema("amux");
  await lifecycleRpc(client, "assert_environment_fence", {
    p_app: f.appId, p_environment: f.environmentId, p_op: f.operationId, p_generation: f.generation,
  });
}

export function finalizeRequestHash(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex");
}

export function environmentCommit(f: Fence | OperationFence, token: string, attempt: string, revision: string,
  requestHash: string, scoped?: EnvironmentOperations) {
  if ("attemptId" in f && (!scoped || !f.attemptId || !f.token || f.attemptId !== attempt || f.token !== token)) stale();
  type Proof = ReturnType<typeof import("./resources.js").functionBinding> & { triggerId?: string };
  let functionBinding: Proof | undefined;
  function args(deployment?: unknown, gateway?: unknown) {
    return { p_op: f.operationId, p_generation: f.generation, p_result: {
      ...(functionBinding && deployment ? { functionBinding } : {}),
      token, attempt, revision, requestHash, status: deployment ? "succeeded" : "failed", deployment, gateway,
    }};
  }
  return {
    bindFunction(proof: Proof) { functionBinding = proof; },
    finish: (db: Client, deployment?: unknown, gateway?: unknown) => "attemptId" in f
      ? scoped!.transition("finish", f, args(deployment, gateway).p_result)
      : lifecycleRpc(db, "finalize_environment_deploy", args(deployment)),
    // Preserve Stage 2A's receipt reconciliation and its separate gateway ID.
    receiptClient(db: Client) {
      return {
        rpc(name: string, values: Record<string, unknown>) {
          if (scoped || name !== "app_api_stage_one_finalize_deploy" || values.p_operation_id !== f.operationId ||
              values.p_token !== token || values.p_attempt_id !== attempt || !values.p_deployment) stale();
          const { p_deployment, ...gateway } = values;
          return db.rpc("finalize_environment_deploy", args(p_deployment, gateway));
        },
      };
    },
  };
}
