import { infraEnv } from "../app-platform/infra.js";
import { ApiError } from "../http-utils.js";
import { checkPgAdmin } from "../provisioning/pg-name.js";
import { needsDatabase } from "../validation/app-type.js";
import type { CopyGit, CopyScope, CopySourcePin } from "./contract.js";
import type { CopySource } from "./runner.js";
import { captureSchemaSnapshot, schemaSnapshotDigest } from "./postgres-snapshot.js";

/** Only called between the authorized probe and its transactional comparison.
 * The provider inputs and scope come from the server, never the request body. */
export async function captureCopySource(scope: CopyScope, source: CopySource, git: CopyGit,
  env: NodeJS.ProcessEnv, signal = AbortSignal.timeout(29_000)): Promise<CopySourcePin> {
  if (!scope.branch || source.resources?.environmentId !== scope.appEnvironmentId) {
    throw new ApiError(409, "app_copy_source_changed", "Source environment is unavailable.");
  }
  const {defaultBranch, commitSha: sha, repositoryId} = await git.pinSource(source, signal);
  if (!repositoryId || defaultBranch !== scope.branch) throw new ApiError(409, "app_copy_source_changed", "Source branch changed.");
  const {treeId: tree, migrations} = await git.inspectSource({...source, repositoryId}, sha, signal);
  const admin = infraEnv(scope.infraProfile, env).APPS_DB_ADMIN_URL?.trim();
  if (admin) checkPgAdmin(source, admin);
  const schema = admin ? await captureSchemaSnapshot(admin, source, migrations, signal) : null;
  if (!schema && (scope.databaseExpected || (!admin && needsDatabase(scope.sourceType)))) {
    throw new ApiError(503, "app_copy_schema_unavailable", "Cannot verify the source schema.");
  }
  if (schema && !needsDatabase(scope.sourceType)) {
    throw new ApiError(409, "app_copy_schema_unsupported", "Source type does not support a database.");
  }
  return {...scope, repositoryId, sha, tree, schemaRef: schema ? schemaSnapshotDigest(schema) : null};
}
