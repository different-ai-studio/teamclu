/**
 * Public hostnames: `<appCode>.<APPS_PUBLIC_DOMAIN>`. The legacy
 * `<slug>-<id8>` form remains an alias and names existing FC origin resources.
 *
 * Why the id suffix rather than the bare slug: `apps_team_slug_uniq` makes a
 * slug unique WITHIN a team, not globally, so two teams can both own `website`
 * — and a hostname has no team in it. Eight hex characters of the app's uuid
 * make the label unique without making it unreadable.
 *
 * Why one label and not a nested one: the wildcard certificate/route covers
 * exactly one level under the domain. `a.b.<domain>` would not match
 * `*.<domain>`, so a label containing a dot is rejected rather than served
 * with a certificate that cannot exist.
 */
import { environmentCode } from "./app-environments/create.js";
import { domainToASCII, domainToUnicode } from "node:url";

type Env = NodeJS.ProcessEnv;

/** Blank disables vanity hostnames entirely — the app keeps its FC trigger URL. */
export const appsPublicDomain = (env: Env = process.env) => env.APPS_PUBLIC_DOMAIN?.trim() || "";

export const ID_PREFIX_LEN = 8;
export const APP_CODE_RE = /^a-[0-9a-hjkmnp-tv-z]{12}$/;
const LEGACY_APP_CODE_RE = /^[0-9a-hjkmnp-tv-z]{12}$/;

/** Accept either stored representation, but expose only the complete code. */
export function normalizeAppCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 14 && APP_CODE_RE.test(value)) return value;
  if (value.length === 12 && LEGACY_APP_CODE_RE.test(value)) return `a-${value}`;
  return null;
}

/** Complete then legacy storage candidates for the same public code. */
export function appCodeStorageCandidates(value: unknown): readonly string[] {
  const code = normalizeAppCode(value);
  return code ? [code, code.slice(2)] : [];
}

/** RFC 1035: one DNS label is at most 63 bytes, punycode included. */
const MAX_LABEL_BYTES = 63;

/**
 * The label, in the ASCII form DNS actually accepts.
 *
 * `slugify` keeps CJK on purpose — it is what stops every Chinese-named app in
 * a team collapsing to the same `app` slug and colliding on
 * `apps_team_slug_uniq` — so the slug is routinely not ASCII, and the label
 * built from it is not a legal hostname. Alibaba FC rejects the custom domain
 * outright, which is how a Chinese app name turned into a failed deploy.
 *
 * Punycode rather than stripping the non-ASCII: stripping would collapse those
 * slugs the same way, and could not fix an app that already has one. The stored
 * slug is untouched; only the name derived from it changes, so an existing app
 * starts working on its next deploy with no migration. An ASCII slug encodes to
 * itself, so nothing changes for the apps that already deploy.
 *
 * `null` when the label cannot be expressed — unencodable, or past the 63-byte
 * limit. Existing routing helpers may return no vanity hostname. Publishing
 * requires a valid label covered by the origin certificate and fails closed.
 */
export function appPublicLabel(slug: string, appId: string): string | null {
  const ascii = domainToASCII(`${slug}-${appId.slice(0, ID_PREFIX_LEN)}`);
  // WHATWG's answer for "this is not encodable" is the empty string.
  if (!ascii) return null;
  if (Buffer.byteLength(ascii) > MAX_LABEL_BYTES) return null;
  return ascii;
}

/**
 * The zone the app's FC custom domain lives in, e.g. `fc-apps.example.com`.
 *
 * Deliberately a DIFFERENT zone from `APPS_PUBLIC_DOMAIN`: the public name
 * resolves to our own proxy, so if the proxy forwarded to that same name it
 * would resolve straight back to itself. This zone resolves to Function
 * Compute instead, which is how the request reaches the app at all — Node's
 * fetch cannot override `Host`, so DNS has to carry the routing.
 *
 * Blank is supported for legacy routing/deletion only. New deploys require
 * a verified HTTP JWT origin and never publish a `*.fcapp.run`
 * trigger URL, which cannot forward redirects.
 */
export const appsFcRouteDomain = (env: Env = process.env) =>
  env.APPS_FC_ROUTE_DOMAIN?.trim() || "";

/**
 * The host FC matches against to find this app's function, or null when the
 * deployment has not configured a route domain.
 *
 * Same label as the public host so the two are trivially correlatable when
 * reading logs on either side.
 */
export function appFcRouteHost(
  slug: string | null | undefined,
  appId: string | null | undefined,
  env: Env = process.env,
): string | null {
  const domain = appsFcRouteDomain(env);
  if (!domain || !slug || !appId) return null;
  const label = appPublicLabel(slug, appId);
  return label && `${label}.${domain}`;
}

/** Public URL for an app, or null when this deployment has no apps domain. */
export function appPublicUrl(
  slug: string | null | undefined,
  appId: string | null | undefined,
  env: Env = process.env,
  appCode?: string | null,
): string | null {
  const domain = appsPublicDomain(env);
  if (appCode != null) {
    const code = normalizeAppCode(appCode);
    return domain && code ? `https://${code}.${domain}` : null;
  }
  if (!domain || !slug || !appId) return null;
  const label = appPublicLabel(slug, appId);
  return label && `https://${label}.${domain}`;
}

/** The current public address; backfilled or absent mode metadata stays legacy. */
export function appCurrentPublicUrl(
  app: { id: string; slug: string; appCode?: string | null; usesAppCodeDomain?: boolean;
    functionNamingMode?: string; environmentCode?: string | null },
  env: Env = process.env,
): string | null {
  if (app.functionNamingMode === "environment_code") {
    const domain = appsPublicDomain(env);
    const code = environmentCode(app.environmentCode ?? "");
    return domain ? `https://${code}.${domain}` : null;
  }
  return appPublicUrl(app.slug, app.id, env, app.usesAppCodeDomain === true ? app.appCode : null);
}

/**
 * Every origin this app legitimately answers on.
 *
 * ONE definition, deliberately: the central login service validates the return
 * address against this list, and the app-domain gateway builds the address it
 * asks to return to out of the same list. Two copies that drift by so much as a
 * scheme would make every login fail the redirect check with a 400 — and the
 * two halves live in different files, so drift would be invisible until a real
 * login was attempted.
 *
 * Batch 4 appends the verified custom domain here, and nothing else changes.
 */
export function appOrigins(
  app: {
    id: string;
    slug: string;
    appCode?: string | null;
    usesAppCodeDomain?: boolean;
    functionNamingMode?: string;
    environmentCode?: string | null;
    environmentId?: string;
    initialEnvironmentId?: string;
    customDomain?: string | null;
    customDomainVerifiedAt?: string | null;
  },
  env: Env = process.env,
): string[] {
  const out: string[] = [];
  const vanity = appCurrentPublicUrl(app, env);
  if (vanity) out.push(vanity);
  const legacy = app.functionNamingMode === "environment_code" ? null : appPublicUrl(app.slug, app.id, env);
  if (legacy && legacy !== vanity) out.push(legacy);
  // An unverified domain is stored but not served, so it is not an origin the
  // login service may return a visitor to either — the same gate that keeps a
  // certificate from being issued for it.
  if ((!app.environmentId || app.environmentId === app.initialEnvironmentId) && app.customDomain && app.customDomainVerifiedAt) {
    out.push(`https://${app.customDomain.toLowerCase()}`);
  }
  return out;
}

/**
 * Split a request's Host back into the parts that identify an app, or null
 * when the host is not a vanity app host at all (the Cloud API's own domain,
 * an IP, the container name — all of which must fall through to the API).
 */
export function parseAppPublicHost(
  host: string | null | undefined,
  env: Env = process.env,
): { slug: string; idPrefix: string; appCode?: never; environmentCode?: never }
  | { appCode: string; slug?: never; idPrefix?: never; environmentCode?: never }
  | { environmentCode: string; appCode?: never; slug?: never; idPrefix?: never } | null {
  const domain = appsPublicDomain(env);
  if (!domain || !host) return null;
  // Host carries the port on non-443 listeners; the label never does.
  const name = host.split(":")[0].trim().toLowerCase();
  const suffix = `.${domain.toLowerCase()}`;
  if (!name.endsWith(suffix)) return null;
  const asciiLabel = name.slice(0, -suffix.length);
  // Exactly one level: `*.<domain>` matches `x.<domain>`, never `x.y.<domain>`.
  if (!asciiLabel || asciiLabel.includes(".")) return null;
  if (/^e-[0-9a-hjkmnp-tv-z]{12}$/.test(asciiLabel)) return { environmentCode: asciiLabel };
  if (APP_CODE_RE.test(asciiLabel)) {
    return { appCode: asciiLabel };
  }
  // DNS and the Host header carry the punycode form, and the id prefix is
  // encoded *inside* it — `xn--teamclu--cb4f314d-nx65apz36b` has no readable
  // `-cb4f314d` to split on. Decode first, then split, or every non-ASCII app
  // fails to route no matter how correctly its hostname was created.
  const label = asciiLabel.startsWith("xn--")
    ? domainToUnicode(asciiLabel) || asciiLabel
    : asciiLabel;
  const cut = label.lastIndexOf("-");
  if (cut <= 0) return null;
  const slug = label.slice(0, cut);
  const idPrefix = label.slice(cut + 1);
  // uuid text is lowercase hex; anything else cannot be an app id prefix and
  // must not reach the database as a LIKE pattern.
  if (!new RegExp(`^[0-9a-f]{${ID_PREFIX_LEN}}$`).test(idPrefix)) return null;
  return { slug, idPrefix };
}
