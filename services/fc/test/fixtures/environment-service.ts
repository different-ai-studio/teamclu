import assert from "node:assert/strict";

// A scoped read must use the canonical app and environment, even if it is the
// only visible environment left. No implicit app-wide projection is available.
export function mockEnvironmentDetail(db: any, appId: string, appEnvironmentId: string, level: string) {
  const original = db.rpc.bind(db);
  db.rpc = async (name: string, args: any) => {
    if (name === "environment_release_status") return { data: { state: "idle" } };
    if (name !== "environment_service") return original(name, args);
    assert.equal(args.p_environment, appEnvironmentId);
    assert.equal(args.p_app, appId);
    assert.equal(args.p_level, "read");
    const code = "e-k7m2q9vx4n8p";
    return { data: { level, projection: { auth_rules: [], environment_code: code, fc_endpoint: null },
      resources: { initial: true, environmentId: appEnvironmentId, code, generation: "1", currentDeploymentId: null,
        bindings: [], app: { id: appId, slug: "sample", app_code: "a-k7m2q9vx4n8p", org_id: appId,
          infra_profile: null, function_naming_mode: "app_code", oss_bucket: null } } } };
  };
}
