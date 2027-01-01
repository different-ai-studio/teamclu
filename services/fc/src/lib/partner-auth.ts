/**
 * S2S authentication for Partner Catalog publish/rollback routes.
 *
 * Uses `PARTNER_CATALOG_PUBLISH_SECRETS` (JSON object mapping partner provider
 * slugs to one or more bearer secrets for zero-downtime key rotation),
 * deliberately separate from `SSO_HANDOFF_PARTNER_SECRETS` so a handoff key
 * cannot publish capability packs and vice versa.
 */
import crypto from "crypto";
import { ApiError } from "./http-utils.js";

type Env = Record<string, string | undefined>;

export function readPartnerPublishSecrets(
  env: Env = process.env,
): Record<string, string[]> {
  const raw = env.PARTNER_CATALOG_PUBLISH_SECRETS?.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never echo raw JSON: it holds S2S bearer secrets.
    console.error(
      "partner-catalog: PARTNER_CATALOG_PUBLISH_SECRETS is not valid JSON; partner publishing disabled",
    );
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.error(
      "partner-catalog: PARTNER_CATALOG_PUBLISH_SECRETS must be a JSON object; partner publishing disabled",
    );
    return {};
  }
  const map: Record<string, string[]> = {};
  for (const [provider, val] of Object.entries(parsed as Record<string, unknown>)) {
    const key = provider.trim().toLowerCase();
    if (!key) continue;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) map[key] = [trimmed];
    } else if (Array.isArray(val)) {
      const list = val
        .filter((item): item is string => typeof item === "string")
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length > 0) map[key] = list;
    }
  }
  return map;
}

function timingSafeMatchesAny(candidate: string, allowed: readonly string[]): boolean {
  const a = Buffer.from(candidate);
  let matched = false;
  for (const secret of allowed) {
    const b = Buffer.from(secret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      matched = true;
    }
  }
  return matched;
}

export function assertPartnerPublishAuthorized(
  provider: string,
  bearerToken: string | null | undefined,
  env: Env = process.env,
): void {
  const normalized = provider.trim().toLowerCase();
  const secretsMap = readPartnerPublishSecrets(env);
  const secrets = secretsMap[normalized];
  if (!secrets || secrets.length === 0) {
    throw new ApiError(
      501,
      "not_implemented",
      `partner catalog publishing is not configured for ${normalized || "(empty)"}`,
    );
  }
  const token = bearerToken?.trim() ?? "";
  if (!token || !timingSafeMatchesAny(token, secrets)) {
    throw new ApiError(401, "unauthorized", "invalid partner publish credential");
  }
}
