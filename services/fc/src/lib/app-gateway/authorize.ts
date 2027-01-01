import { isIP } from "node:net";
import { infraEnv } from "../app-platform/infra.js";
import { appsRegion } from "../app-platform/region.js";
import { applyAuthGate, type GateDeps } from "../apps-auth-gate.js";
import { APP_COOKIE, isWecomPlaceholderEmail } from "../apps-auth-session.js";
import { APP_EMBED_TOKEN_HEADER } from "../apps-embed-token.js";
import { normalizeCustomDomain } from "../apps-custom-domain.js";
import { appOrigins, parseAppPublicHost } from "../apps-public-host.js";
import { isServable, type LookupVanityApp } from "../apps-vanity.js";
import { privateFcTriggerUrl, readAppsOriginAuthConfig, signOriginToken, usesPrivateFcOrigin } from "../apps-origin-auth.js";
import { verifyAppPrivateOrigin } from "../provisioning/app-runtime-info.js";

type Dependencies = {
  gate: Omit<GateDeps, "env" | "secureCookies">;
  lookup: LookupVanityApp;
  env?: NodeJS.ProcessEnv;
  verifyOrigin?: typeof verifyAppPrivateOrigin;
};

type Decision =
  | { decision: "respond"; status: 400 | 403 | 404 | 503 }
  | { decision: "respond"; status: 302; location: string }
  | {
      decision: "allow";
      appId: string;
      environmentId: string | null;
      originHost: string;
      originAuthorization: string;
      identity: { userId: string; email?: string; orgId?: string } | null;
      renewalCookie: string | null;
    };

const fields = new Set(["host", "method", "requestTarget", "requestId", "appSession", "embedToken"]);
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const token = /^[a-zA-Z0-9._~-]+$/;

function parseMetadata(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (Object.entries(raw).some(([k,v]) => !fields.has(k) || typeof v !== "string" || !v || v.length > 8192)) return null;
  const { host, method, requestTarget, requestId, appSession, embedToken } = raw as Record<string,string>;
  if (!host || host.length > 253 || isIP(host) || !host.includes(".") ||
      !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  if (!methods.has(method) || !requestId || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) return null;
  if (!requestTarget?.startsWith("/") || /[^!-~]|#/.test(requestTarget)) return null;
  const path = requestTarget.split("?", 1)[0];
  if (/[%\\;]|\/\//.test(path) || path.split("/").some(part => part === "." || part === "..")) return null;
  const origin = "https://" + host;
  const url = new URL(origin + requestTarget);
  if (url.origin !== origin || url.pathname + url.search !== requestTarget) return null;
  const headers = new Headers();
  if (appSession) {
    if (!token.test(appSession)) return null;
    headers.set("cookie", APP_COOKIE + "=" + appSession);
  }
  if (embedToken) {
    if (!token.test(embedToken)) return null;
    headers.set(APP_EMBED_TOKEN_HEADER, embedToken);
  }
  return { host, path, origin, request: new Request(url, { method, headers }) };
}

// Only for the future authenticated internal listener. Never fall through to API routes.
export async function authorizeAppRequest(raw: unknown, deps: Dependencies): Promise<Decision> {
  const env = deps.env ?? process.env;
  const unavailable = { decision: "respond", status: 503 } as const;
  const missing = { decision: "respond", status: 404 } as const;
  try {
    const input = parseMetadata(raw);
    if (!input) return { decision: "respond", status: 400 };
    const { host, origin, path, request } = input;
    if (/^\/(internal|__teamclu)(\/|$)/i.test(path) || host === env.LOGIN_DOMAIN?.trim().toLowerCase()) return missing;
    if (!parseAppPublicHost(host, env)) {
      try {
        if (normalizeCustomDomain(host, env) !== host) return missing;
      } catch {
        return missing;
      }
    }
    const app = await deps.lookup(host);
    if (!app || !appOrigins(app, env).includes(origin)) return missing;
    const status = app.fcStatus;
    if (!isServable(app)) {
      return ["uninstalling", "uninstall_failed", "uninstalled"].includes(status ?? "") ? unavailable : missing;
    }
    const gate = await applyAuthGate(request, app, { ...deps.gate, env, secureCookies: true });
    if (gate.response) {
      const {status, headers} = gate.response;
      if (status === 403 || status === 404) return {decision:"respond", status};
      const location = headers.get("location");
      if (status !== 302 || !location || !env.LOGIN_DOMAIN) return unavailable;
      const login = new URL(location);
      if (login.origin !== "https://" + env.LOGIN_DOMAIN.trim().toLowerCase() ||
          login.username || login.password || login.searchParams.get("r") !== origin ||
          login.searchParams.get("app") !== app.id) return unavailable;
      return {decision:"respond", status, location};
    }

    const infra = infraEnv(app.infraProfile, env);
    const region = appsRegion(infra);
    const endpoint = privateFcTriggerUrl(app.fcEndpoint, region);
    if (!usesPrivateFcOrigin(infra) || !endpoint) return unavailable;
    const target = {
      appId: app.id, slug: app.slug, appCode: app.appCode, fcFunctionName: app.fcFunctionName,
      environmentCode: app.environmentCode, functionNamingMode: app.functionNamingMode,
      originEnvironmentId: app.environmentId && app.environmentId !== app.initialEnvironmentId
        ? app.environmentId : undefined,
    };
    const config = readAppsOriginAuthConfig(infra);
    await (deps.verifyOrigin ?? verifyAppPrivateOrigin)(endpoint, target, config, region, app.infraProfile);
    const originHost = new URL(endpoint).hostname;
    const jwt = await signOriginToken(config, target, originHost);
    const user = gate.identity;
    return {
      decision: "allow", appId: app.id, environmentId: app.environmentId ?? null,
      originHost, originAuthorization: "Bearer " + jwt, renewalCookie: gate.setCookie,
      identity: user ? {
        userId: user.userId,
        ...(user.email && !isWecomPlaceholderEmail(user.email) ? {email: user.email} : {}),
        ...(user.orgId ? {orgId: user.orgId} : {}),
      } : null,
    };
  } catch {
    return unavailable;
  }
}
