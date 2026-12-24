// Deployment wiring for enterprise sign-in. One service per FC process, so the
// WeCom suite_access_token cache outlives a request.
//
// WeCom (service provider / 第三方应用). Unset WECOM_SUITE_ID = WeCom sign-in
// off: the routes answer 501, and the client hides the button anyway unless
// the deployment's `auth.wecom` feature flag is on.
//
//   WECOM_SUITE_ID / WECOM_SUITE_SECRET   TeamClu's third-party app (install = bind)
//   WECOM_LOGIN_SUITE_ID / _SECRET        the provider's 登录授权 suite, if it is
//                                         not the same app (optional)
//   WECOM_CALLBACK_TOKEN / _AES_KEY       指令回调 Token + EncodingAESKey
//   WECOM_LOGIN_CALLBACK_TOKEN / _AES_KEY 登录授权 page's own pair, if it differs
//                                         from the app's (optional)
//   WECOM_PROVIDER_CORPID                 provider CorpID (optional; accepted as
//                                         a callback receiveId; required for
//                                         member names)
//   WECOM_CUSTOMIZED_SUITE_ID / _SECRET   代开发 template that reads member names
//   WECOM_PROVIDER_SECRET                 provider secret (get_customized_auth_url)
//                                         — names are on only with all three
//   WECOM_REDIRECT_BASE_URL               public origin registered as the trusted
//                                         domain (optional; else the request's)
//   WECOM_APPS_LOGIN_ENABLED              "1" after the app login migrations and
//                                         the third-party suite's trusted API
//                                         origin are configured
//   LOGIN_DOMAIN                          central login hostname, required for
//                                         app login with WeCom
//   WECOM_INSTALL_TEST_MODE               "1" while the app is unpublished
//   WECOM_LOGIN_TICKET_RELAY_URLS         other deployments' suite-callback URLs
//                                         (comma-separated https) that get the
//                                         登录授权 suite's suite_ticket forwarded;
//                                         set on prod so TeamClu dev can sign in
//   SSO_ALLOWED_REDIRECT_SCHEMES          extra client schemes, comma-separated
//   SSO_HANDOFF_PARTNER_SECRETS           JSON map {"betly": ["secret_v2", "secret_v1"]}
//                                         for S2S partner login handoff links
import { createClient as defaultCreateClient } from "@supabase/supabase-js";

import { ApiError } from "../http-utils.js";
import { REALTIME_TRANSPORT_OPTS } from "../supabase-repo/shared.js";
import {
  createSsoService,
  type HandoffSsoConfig,
  type SsoService,
  type WecomSsoConfig,
} from "./sso-service.js";
import { createSupabaseSsoStore } from "./supabase-store.js";
import { createWecomClient } from "./wecom-client.js";
import { createWecomEmailDelivery } from "./wecom-email-link-mail.js";
import { createWecomLinkManagement } from "./wecom-email-link-management.js";
import { createWecomLinkManagementStore } from "./wecom-email-link-store.js";

type Env = Record<string, string | undefined>;

export function readHandoffSsoConfig(env: Env): HandoffSsoConfig | null {
  const raw = env.SSO_HANDOFF_PARTNER_SECRETS?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never echo raw JSON: it holds S2S bearer secrets.
    console.error("sso: SSO_HANDOFF_PARTNER_SECRETS is not valid JSON; partner login handoff disabled");
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.error("sso: SSO_HANDOFF_PARTNER_SECRETS must be a JSON object; partner login handoff disabled");
    return null;
  }
  const partnerSecrets: Record<string, string[]> = {};
  for (const [provider, val] of Object.entries(parsed as Record<string, unknown>)) {
    const key = provider.trim().toLowerCase();
    if (!key) continue;
    if (typeof val === "string") {
      const s = val.trim();
      if (s) partnerSecrets[key] = [s];
    } else if (Array.isArray(val)) {
      const list = val
        .filter((item): item is string => typeof item === "string")
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length > 0) partnerSecrets[key] = list;
    }
  }
  if (Object.keys(partnerSecrets).length === 0) return null;
  return {
    partnerSecrets,
    publicOrigin: env.AUTH_BASE_URL?.trim() || undefined,
  };
}

export function readWecomSsoConfig(env: Env): WecomSsoConfig | null {
  const suiteId = env.WECOM_SUITE_ID?.trim();
  const suiteSecret = env.WECOM_SUITE_SECRET?.trim();
  const token = env.WECOM_CALLBACK_TOKEN?.trim();
  const encodingAesKey = env.WECOM_CALLBACK_AES_KEY?.trim();
  if (!suiteId) return null;
  if (!suiteSecret || !token || !encodingAesKey) {
    // Half-configured is a deploy mistake; say so instead of silently
    // switching the feature off.
    console.error("sso: WECOM_SUITE_ID is set but WECOM_SUITE_SECRET / WECOM_CALLBACK_TOKEN / WECOM_CALLBACK_AES_KEY are not; WeCom sign-in disabled");
    return null;
  }
  const loginSuiteId = env.WECOM_LOGIN_SUITE_ID?.trim();
  const loginSuiteSecret = env.WECOM_LOGIN_SUITE_SECRET?.trim();
  const customizedSuiteId = env.WECOM_CUSTOMIZED_SUITE_ID?.trim();
  const customizedSuiteSecret = env.WECOM_CUSTOMIZED_SUITE_SECRET?.trim();
  const providerSecret = env.WECOM_PROVIDER_SECRET?.trim();
  const providerCorpId = env.WECOM_PROVIDER_CORPID?.trim() || undefined;
  if (customizedSuiteId && !(customizedSuiteSecret && providerSecret && providerCorpId)) {
    console.error("sso: WECOM_CUSTOMIZED_SUITE_ID is set but WECOM_CUSTOMIZED_SUITE_SECRET / WECOM_PROVIDER_SECRET / WECOM_PROVIDER_CORPID are not; WeCom member names disabled");
  }
  const loginCallbackToken = env.WECOM_LOGIN_CALLBACK_TOKEN?.trim();
  const loginCallbackAesKey = env.WECOM_LOGIN_CALLBACK_AES_KEY?.trim();
  return {
    suite: { suiteId, suiteSecret },
    loginSuite: loginSuiteId && loginSuiteSecret ? { suiteId: loginSuiteId, suiteSecret: loginSuiteSecret } : undefined,
    callback: { token, encodingAesKey },
    loginCallback: loginCallbackToken && loginCallbackAesKey
      ? { token: loginCallbackToken, encodingAesKey: loginCallbackAesKey }
      : undefined,
    providerCorpId,
    directory:
      customizedSuiteId && customizedSuiteSecret && providerSecret && providerCorpId
        ? { template: { suiteId: customizedSuiteId, suiteSecret: customizedSuiteSecret }, providerSecret }
        : undefined,
    redirectBaseUrl: env.WECOM_REDIRECT_BASE_URL?.trim() || undefined,
    installTestMode: env.WECOM_INSTALL_TEST_MODE === "1" || env.WECOM_INSTALL_TEST_MODE === "true",
    loginTicketRelayUrls: readRelayUrls(env.WECOM_LOGIN_TICKET_RELAY_URLS),
  };
}

function readRelayUrls(raw: string | undefined): string[] | undefined {
  const urls: string[] = [];
  for (const item of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    let u: URL;
    try {
      u = new URL(item);
    } catch {
      console.error(`sso: ignoring WECOM_LOGIN_TICKET_RELAY_URLS entry that is not a URL: ${item}`);
      continue;
    }
    if (u.protocol !== "https:") {
      console.error(`sso: ignoring non-https WECOM_LOGIN_TICKET_RELAY_URLS entry: ${u.host}`);
      continue;
    }
    urls.push(u.toString());
  }
  return urls.length ? urls : undefined;
}

let cached: { key: string; service: SsoService | null } | null = null;

export function ssoServiceFromEnv(args: {
  env: Env;
  supabaseUrl: string;
  publishableKey: string;
  fetchImpl?: typeof fetch;
  createClient?: (url: string, key: string, opts?: any) => any;
}): SsoService | null {
  const { env, supabaseUrl, publishableKey } = args;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY || "";
  const wecomConfig = readWecomSsoConfig(env);
  const handoffConfig = readHandoffSsoConfig(env);
  const loginDomain = env.LOGIN_DOMAIN?.trim().toLowerCase();
  const wecomAppLoginOrigin = env.WECOM_APPS_LOGIN_ENABLED === "1" && loginDomain && /^[a-z0-9.-]+$/.test(loginDomain)
    ? `https://${loginDomain}`
    : undefined;
  const wecomLinkRequired = env.WECOM_EMAIL_LINKING_ENABLED === "1";
  const key = JSON.stringify([supabaseUrl, publishableKey, serviceRoleKey, wecomConfig, handoffConfig, wecomAppLoginOrigin,
    wecomLinkRequired, env.WECOM_EMAIL_OTP_KEY, env.WECOM_EMAIL_SMTP_HOST,
    env.WECOM_EMAIL_SMTP_PORT, env.WECOM_EMAIL_SMTP_FROM, env.WECOM_EMAIL_SMTP_USER, env.WECOM_EMAIL_SMTP_PASSWORD]);
  if (cached?.key === key) return cached.service;

  let service: SsoService | null = null;
  if ((wecomConfig || handoffConfig) && serviceRoleKey && supabaseUrl && publishableKey) {
    const fetchImpl = args.fetchImpl ?? globalThis.fetch;
    const store = createSupabaseSsoStore({
      supabaseUrl,
      publishableKey,
      serviceRoleKey,
      createClient: args.createClient ?? defaultCreateClient,
    });
    const client = wecomConfig
      ? createWecomClient({ fetchImpl, loadSuiteTicket: (suiteId) => store.loadSuiteTicket("wecom", suiteId) })
      : null;
    const smtp = wecomConfig && wecomLinkRequired ? createWecomEmailDelivery(env) : null;
    const otpKey = env.WECOM_EMAIL_OTP_KEY ?? "";
    const origin = wecomConfig?.redirectBaseUrl?.replace(/\/$/, "");
    const wecomLink = smtp && /^[a-fA-F0-9]{64}$/.test(otpKey) && origin && /^https:\/\/[a-zA-Z0-9.-]+$/.test(origin)
      ? createWecomLinkManagement({
          store: createWecomLinkManagementStore((args.createClient ?? defaultCreateClient)(supabaseUrl, serviceRoleKey,
            { auth: { persistSession: false, autoRefreshToken: false }, realtime: REALTIME_TRANSPORT_OPTS })),
          apiOrigin: origin, challengeKey: Buffer.from(otpKey, "hex"), deliverCode: smtp, notify: smtp.notify,
        })
      : undefined;
    service = createSsoService({
      store,
      wecomAppLoginOrigin,
      wecomLink, wecomLinkRequired,
      wecom: wecomConfig && client
        ? {
            config: wecomConfig,
            client,
          }
        : undefined,
      handoff: handoffConfig ?? undefined,
      relayFetch: fetchImpl,
      allowedRedirectSchemes: (env.SSO_ALLOWED_REDIRECT_SCHEMES ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      // The raw GoTrue session, the same shape /v1/auth/oauth/exchange returns.
      refreshSession: async (refreshToken) => {
        const res = await fetchImpl(`${supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: { "Content-Type": "application/json", apikey: publishableKey },
          body: JSON.stringify({ refresh_token: refreshToken }),
        });
        const body: any = await res.json().catch(() => null);
        if (!res.ok || !body?.access_token) {
          throw new ApiError(502, "upstream_error", `session refresh failed: HTTP ${res.status}`);
        }
        return body;
      },
    });
  }
  cached = { key, service };
  return service;
}
