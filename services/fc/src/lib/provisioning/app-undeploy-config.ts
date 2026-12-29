import { infraEnv } from "../app-platform/infra.js";
import { suspendEnvironmentRoles } from "./app-database-retirement.js";
import { makeTeardownAppDeps } from './app-delete.js';
import { makeGotrueOAuthClient, readGotrueOAuthConfig } from './gotrue-oauth.js';
import { resolveAppPlatform } from '../app-platform/index.js';
import type { AppUndeployDeps } from './app-undeploy.js';
import type { InfraProfile } from '../app-platform/infra.js';
/**
 * Called by the authenticated heartbeat, which intentionally has no business
 * repository. `profile` is the infra profile the deployment being removed was
 * made under (the lifecycle snapshot's `infraProfile`), so the delete calls go
 * to the account that holds it.
 */
export function makeAppUndeployDeps(profile?: InfraProfile): AppUndeployDeps {
    const resolved = resolveAppPlatform(profile);
    if (resolved.error)
        return {};
    const platform = resolved.platform;
    const fcOps = platform.compute.configured() ? platform.compute.ops() : undefined;
    const teardown = makeTeardownAppDeps({ bucket: platform.bucket, s3: platform.objectStore.client, fcOps });
    const oauth = readGotrueOAuthConfig();
    const gotrue = oauth.error ? undefined : makeGotrueOAuthClient(oauth.config);
    return {
        suspendDatabase: (resources, slug, operation) => suspendEnvironmentRoles({
            appId: resources.appId, orgId: resources.orgId, resources, slug,
        }, infraEnv(profile), operation),
        async cleanupManaged(...args) {
            const cleanup = platform.compute.fcVersions?.().cleanupManaged;
            if (!cleanup) throw Error("fc_version_unverified");
            return cleanup(...args);
        },
        deleteChildren: platform.compute.deleteChildren,
        verifyRemoval: platform.compute.verifyRemoval, deleteHttpTrigger: teardown.fcOps?.deleteHttpTrigger, deleteFunction: teardown.fcOps?.deleteFunction, deleteCustomDomain: teardown.fcOps?.deleteCustomDomain, deleteArtifact: teardown.deleteOssObject, disableOAuthClient: gotrue?.disableOAuthClient };
}
