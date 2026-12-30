import { resolveAppFunctionName, type FunctionNamingMode } from '../apps-function-identity.js';
import type { OriginTarget } from '../apps-origin-auth.js';

type OriginBinding = {
  targetAppId: string;
  targetAppEnvironmentId: string;
  initial: boolean;
  environmentCode: string;
  appCode: string | null;
  slug: string;
  functionNamingMode: FunctionNamingMode;
  fcFunctionName: string;
  profile: string | null;
};
type Target = OriginTarget & { fcFunctionName: string };

export function originTarget(row: OriginBinding): Target {
  const { initial, environmentCode, appCode, slug, functionNamingMode, fcFunctionName } = row;
  if (
    typeof initial !== 'boolean' ||
    typeof slug !== 'string' ||
    typeof fcFunctionName !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(fcFunctionName) ||
    !['legacy', 'app_code', 'environment_code'].includes(functionNamingMode) ||
    (!initial && functionNamingMode !== 'environment_code') ||
    (row.profile !== null && (typeof row.profile !== 'string' || !row.profile.trim()))
  )
    throw Error('Scoped origin unavailable');
  // Same immutable initial-environment rule as app-deploy. Never consult a default pointer.
  const target = {
    appId: row.targetAppId,
    environmentCode,
    appCode,
    slug,
    functionNamingMode,
    fcFunctionName,
    ...(!initial && { originEnvironmentId: row.targetAppEnvironmentId }),
  };
  if (resolveAppFunctionName(target) !== fcFunctionName) throw Error('Scoped origin unavailable');
  return target;
}
