import { appShortName } from "@/lib/config/build-config";

/**
 * Whether the capability-packs surface (nav row, list, detail) is shown.
 *
 * Two gates, both required:
 *
 * - The copilot361 brand never offers it. That decision is on the binary so
 *   the row is gone before `/v1/config/bootstrap` answers, and stays gone when
 *   a deployment's flags live in `APP_FEATURES_JSON` and therefore omit a new
 *   key. Turning it back on for this brand is a client change.
 * - Any other brand follows `features.capabilityPacks`. An omitted flag stays
 *   on (`!== false`): the surface already ships, and Hangzhou will not mention
 *   a new key. The copilot361 Cloud API profile sends `false`, so a non-brand
 *   client pointed at that deployment hides it too.
 */
export function capabilityPacksVisible(
  features: { capabilityPacks?: boolean },
  shortName: string = appShortName,
): boolean {
  if (shortName === "copilot361") return false;
  return features.capabilityPacks !== false;
}
