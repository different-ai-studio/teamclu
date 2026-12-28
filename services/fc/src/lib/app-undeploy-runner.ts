import { purgeQueue } from "./app-environments/purge.js";
import type { PurgeRepository } from "./teamclu-apps/forge-repos.js";
import { environmentQueue } from "./app-environments/uninstall.js";
import { resourceTarget } from "./app-environments/resources.js";
import { environmentUnavailable } from "./app-environments/resolve.js";
import { appDeploymentOriginHost } from "./apps-origin-auth.js";
import { infraEnv } from "./app-platform/infra.js";
import { assertFence, operationFence } from "./app-environments/fence.js";
import { CleanupYield, CleanupOutcomeUnknown, cleanupAppDeployment, type AppUndeployDeps } from './provisioning/app-undeploy.js';
import { lifecycleRpc, type UndeploySteps } from './app-lifecycle.js';
export interface UndeployStore {
    purge?: ReturnType<typeof purgeQueue>;
    scoped?: ReturnType<typeof environmentQueue>;
    list(): Promise<any[]>;
    claim(id: string): Promise<any | null>;
    save(id: string, owner: string, steps: UndeploySteps, phase?: {
        step: string;
        inFlight: boolean;
    }): Promise<void>;
    failUnknown?(id: string, owner: string): Promise<void>;
    finish(id: string, owner: string, steps: UndeploySteps): Promise<void>;
}
export function makeUndeployStore(db: any, remove?: PurgeRepository): UndeployStore {
    return {
        purge: purgeQueue(db, remove),
        scoped: environmentQueue(db),
        async list() { await lifecycleRpc(db, 'report_expired_app_undeploy_calls', {}); const { data, error } = await db.from('app_lifecycle_operations').select('id').eq('kind', 'undeploy').in('status', ['pending', 'running']).eq('in_flight', false).order('started_at').limit(4); if (error)
            throw error; return data ?? []; },
        async claim(id) {
            const row = await lifecycleRpc(db, 'claim_app_undeploy', { p_operation_id: id });
            try {
                const fence = operationFence(row, row?.environment_id);
                if (fence) {
                    await assertFence(fence, db);
                    const { appId, environmentId } = fence;
                    const resources = await resourceTarget({ appId, environmentId, mode: "active" }, null, db);
                    const { data: app, error } = await db.from("apps")
                        .select("slug,app_code,fc_endpoint,oauth_client_id").eq("id", appId).maybeSingle();
                    const snapshot = row.snapshot;
                    if (error || !app || snapshot?.appId !== appId || resources.generation !== fence.generation ||
                        (snapshot.infraProfile ?? null) !== resources.infraProfile ||
                        (row.steps?.oauthClient?.status !== "succeeded" && app.oauth_client_id !== snapshot.oauthClientId)) environmentUnavailable();
                    if (resources.functionId) {
                        const origin = appDeploymentOriginHost({ appId, slug: app.slug, appCode: app.app_code,
                            functionNamingMode: resources.functionNamingMode, environmentCode: resources.environmentCode },
                            app.fc_endpoint, infraEnv(resources.infraProfile));
                        const endpoint = resources.bindings.find(b => b.purpose === "endpoint");
                        if (snapshot.functionName !== resources.functionName ||
                            (snapshot.originDomain && (snapshot.originDomain !== origin ||
                                (endpoint && endpoint.external_id !== origin)))) environmentUnavailable();
                    }
                    return { ...row, resources };
                }
                return row;
            } catch (error) {
                if (row?.environment_id) {
                    await lifecycleRpc(db, "fail_environment_undeploy_check", {
                        p_operation_id: id, p_owner: row.lease_owner, p_generation: row.generation,
                    });
                }
                throw error;
            }
        },
        // Each external step starts only after the lease-owner CAS. The DB
        // trigger checks generation and lease expiry in that same UPDATE.
        async save(id, owner, steps, phase) { const { data, error } = await db.from('app_lifecycle_operations').update({ steps, in_flight: phase?.inFlight ?? false, lease_until: new Date(Date.now() + 120000).toISOString(), updated_at: new Date().toISOString() }).eq('id', id).eq('lease_owner', owner).eq('status', 'running').select('id').maybeSingle(); if (error)
            throw error; if (!data)
            throw new Error('lifecycle lease lost'); },
        async failUnknown(id, owner) { await lifecycleRpc(db, 'fail_app_undeploy_unknown', { p_operation_id: id, p_owner: owner }); },
        async finish(id, owner, steps) { await lifecycleRpc(db, 'finish_app_undeploy', { p_operation_id: id, p_owner: owner, p_steps: steps }); },
    };
}
export async function runAppUndeployTick({ store, deps, maxTickMs = 45000 }: {
    store: UndeployStore;
    /**
     * The cleanup adapters, or a factory taking the operation's infra profile
     * (`snapshot.infraProfile`, null = default) so each deployment is removed
     * from the account it was made in.
     */
    deps: AppUndeployDeps | ((infraProfile: string | null) => AppUndeployDeps);
    maxTickMs?: number;
}): Promise<{
    processed: number;
}> {
    let processed = 0;
    const deadline = Date.now() + maxTickMs;
    for (const candidate of await store.list()) {
        if (Date.now() >= deadline)
            break;
        let op;
        try {
            op = await store.claim(candidate.id);
        } catch {
            // A failed claim must not block other apps in this heartbeat.
            // Failed persistence still leaves the durable lease/fence intact.
            console.warn("Uninstall could not claim or verify an operation", candidate.id);
            continue;
        }
        if (!op) continue;
        try {
            const opDeps = typeof deps === 'function' ? deps(op.snapshot?.infraProfile ?? null) : deps;
            if (op.environment_id && !op.resources) environmentUnavailable();
            const steps = await cleanupAppDeployment({ ...opDeps, resources: op.resources, deadline }, op.snapshot, op.steps ?? {}, (s, p) => store.save(op.id, op.lease_owner, s, p));
            await store.finish(op.id, op.lease_owner, steps);
            processed++;
        }
        catch (e) {
            if (e instanceof CleanupYield)
                break;
            if (!(e instanceof CleanupOutcomeUnknown))
                throw e;
            await store.failUnknown?.(op.id, op.lease_owner);
        }
    }
    if (store.scoped && Date.now() < deadline) {
        for (const fence of await store.scoped.list()) {
            if (Date.now() >= deadline) break;
            try {
                if (await store.scoped.uninstallEnvironment(fence, deps, deadline) !== "pending") processed++;
            } catch {
                console.warn("Could not verify or checkpoint environment uninstall", fence.operationId);
            }
        }
    }
    if (store.purge && Date.now() < deadline) {
        for (const job of await store.purge.claimPurge(deadline, 2)) {
            if (await store.purge.runPurge(job, deadline) === "done") processed++;
        }
    }
    return { processed };
}
