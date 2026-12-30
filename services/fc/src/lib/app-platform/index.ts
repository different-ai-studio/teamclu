import { resolveAliyunAppPlatform } from "./aliyun/index.js";
import { infraEnv, InfraProfileError, type InfraProfile } from "./infra.js";
import type { AppPlatformResolution } from "./provider.js";

export type * from "./provider.js";
export type { InfraProfile } from "./infra.js";

let override: ((profile: string | null) => AppPlatformResolution) | null = null;

/**
 * The cloud the app platform runs on, resolved from the environment on every
 * call (the environment is read lazily so importing this module needs none).
 *
 * `profile` is the app's infra profile (`amux.apps.infra_profile`, see
 * app-platform/infra.ts); omitted or null is the default profile, which is the
 * deployment's own APPS_* environment.
 *
 * `error` names the missing configuration, for the 503 the caller returns.
 */
export function resolveAppPlatform(profile?: InfraProfile): AppPlatformResolution {
  const name = profile?.trim() && profile.trim() !== "default" ? profile.trim() : null;
  if (override) return override(name);
  let env: NodeJS.ProcessEnv;
  try {
    env = infraEnv(name);
  } catch (e) {
    if (e instanceof InfraProfileError) return { error: e.message };
    throw e;
  }
  return resolveAliyunAppPlatform(env);
}

/**
 * Replace the provider for the rest of the test (pass `null` to restore).
 * Tests only: production has exactly one provider, chosen above. The resolver
 * receives the requested infra profile (null = default).
 */
export function setAppPlatformForTests(resolver: ((profile: string | null) => AppPlatformResolution) | null): void {
  override = resolver;
}
export { appComputeAccount } from "./aliyun/fc.js";
export { resolveApigTransport, type ApigCall } from "./aliyun/apig-client.js";
