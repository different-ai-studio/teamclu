// Partner login handoff link parser and preview helper.
//
// Accepts both:
//   - native deep links: `teamclu://login?code=<code>[&cloud_api_url=<url>]`
//     (and `amux://login?...` when typed/pasted)
//   - web landing links: `https://<host>/login/<code>` (when typed/pasted)
//
// Mirrors `invite-deeplink.ts` and `join-link.ts`: OS-delivered deep links only
// match this build's own scheme (`deeplinkOnly: true`), and preview is strictly
// read-only so SEC-3 confirmation dialogs never consume the one-time code.

import { appScheme } from "@/lib/config/build-config";
import { getEffectiveServerConfigSync } from "@/lib/config/server-config";

const DEEPLINK_SCHEMES: ReadonlySet<string> = new Set([`${appScheme}:`]);
const PASTED_SCHEMES: ReadonlySet<string> = new Set([`${appScheme}:`, "amux:"]);
const LOGIN_HOST = "login";
const CLOUD_API_PARAM = "cloud_api_url";

export interface ParsedLoginLink {
  code: string;
  cloudApiUrl: string | null;
}

export interface LoginHandoffPreview {
  provider: string;
  orgName: string;
  displayName: string;
  role: "owner" | "admin" | "member";
  willProvisionOrg: boolean;
  expiresAt: string;
}

export class LoginLinkHttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "LoginLinkHttpError";
    this.status = status;
    this.code = code;
  }
}

export function parseLoginLink(
  raw: string,
  opts: { deeplinkOnly?: boolean } = {},
): ParsedLoginLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (!opts.deeplinkOnly && (url.protocol === "https:" || url.protocol === "http:")) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2 || parts[0] !== LOGIN_HOST || !parts[1]) return null;
    try {
      const code = decodeURIComponent(parts[1]).trim();
      if (!code) return null;
      return { code, cloudApiUrl: url.origin };
    } catch {
      return null;
    }
  }

  const allowed = opts.deeplinkOnly ? DEEPLINK_SCHEMES : PASTED_SCHEMES;
  if (!allowed.has(url.protocol)) return null;
  if (url.hostname !== LOGIN_HOST && url.pathname !== `//${LOGIN_HOST}`) return null;
  const code = url.searchParams.get("code")?.trim();
  if (!code) return null;
  return {
    code,
    cloudApiUrl: url.searchParams.get(CLOUD_API_PARAM)?.trim() || null,
  };
}

export function resolveLoginLinkOrigin(cloudApiUrl: string | null): string | null {
  const raw = (cloudApiUrl ?? getEffectiveServerConfigSync().cloudApiUrl ?? "").replace(/\/+$/, "");
  return raw || null;
}

function errorCodeFromBody(data: unknown): string {
  if (!data || typeof data !== "object") return "internal";
  const record = data as { error?: { code?: unknown }; code?: unknown };
  if (typeof record.error?.code === "string") return record.error.code;
  if (typeof record.code === "string") return record.code;
  return "internal";
}

function errorMessageFromBody(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { error?: { message?: unknown }; message?: unknown };
  if (typeof record.error?.message === "string" && record.error.message) return record.error.message;
  if (typeof record.message === "string" && record.message) return record.message;
  return null;
}

export async function previewLoginHandoff(
  origin: string,
  code: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LoginHandoffPreview> {
  const base = origin.replace(/\/+$/, "");
  const res = await fetchImpl(
    `${base}/v1/auth/sso/handoff/preview?code=${encodeURIComponent(code)}`,
  );
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const errCode = errorCodeFromBody(data);
    throw new LoginLinkHttpError(
      res.status,
      errCode,
      errorMessageFromBody(data) ?? `Login link preview failed (${res.status})`,
    );
  }
  return data as LoginHandoffPreview;
}
