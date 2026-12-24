// Per-deployment feature flags handed to clients at runtime.
//
// These live in the repo, not in an env var, because they must survive a
// deploy. A login method that vanishes during an unrelated rollout has a wide
// blast radius, so the durable copy is here, in git, reviewable.
//
// They are a TypeScript module rather than JSON files because the container
// image only copies `dist/` (services/fc/Dockerfile). Compiling the profiles
// guarantees both container targets receive them.
//
// `APP_FEATURES_JSON` still overrides these at runtime for emergencies. On
// Belayo and self-host both treat that as an emergency override, not the place
// for a durable decision.

export interface AuthFeatureFlags {
  google?: boolean;
  wechat?: boolean;
  /**
   * WeCom QR sign-in (service-provider app, lib/sso). The flag only shows the
   * button; the deployment must also carry the WECOM_* env (lib/sso/from-env.ts)
   * or the routes answer 501.
   */
  wecom?: boolean;
  phone?: boolean;
  password?: boolean;
  /**
   * ANDed with the client's build flag, never simply overriding it: the allowed
   * admin-console hosts are compiled into the desktop binary, so turning this on
   * server-side cannot on its own make it work — and must not be able to.
   */
  webSSO?: boolean;
}

export interface ChannelFeatureFlags {
  discord?: boolean;
  feishu?: boolean;
  email?: boolean;
  kook?: boolean;
  wecom?: boolean;
  wechat?: boolean;
  /**
   * Personal WeChat over a self-hosted iPad-protocol server. Unofficial and
   * risky for the account, so off unless a deployment opts in.
   */
  wechatpad?: boolean;
  seatalk?: boolean;
}

export interface FeatureFlags {
  auth?: AuthFeatureFlags;
  channels?: ChannelFeatureFlags;
  /**
   * Nav entry only (`NavRail`, sidebar apps column). Off hides the UI surface
   * for creating or browsing apps; existing app sessions, workspaces, and
   * already-deployed sites keep working — this is not a data or runtime kill
   * switch.
   */
  apps?: boolean;
  /**
   * Capability packs (能力包): the nav row, the list, and the detail. Off hides
   * that surface. The catalog API stays — this is not a data kill switch, same
   * as `apps`.
   *
   * The client treats an omitted key as on. The surface already ships in every
   * brand, and Hangzhou's flags live in `APP_FEATURES_JSON`, which will not
   * mention a new key. Defaulting off would hide packs on official TeamClu.
   * copilot361 sets it false. The copilot361 binary also hides the surface
   * before this answer arrives (`capabilityPacksVisible`).
   */
  capabilityPacks?: boolean;
  /**
   * Locks a build out of changing or leaving the team LLM config. Kept at
   * DEPLOYMENT scope, matching what it already meant as a build-config flag
   * (`team.lockLlmConfig`, i.e. per brand). Making it per-team is a product
   * change and a schema change, not a config move.
   */
  lockLlmConfig?: boolean;
  /**
   * Self-registration switch. It gates exactly one action — MINTING A NEW ORG
   * for a caller who does not belong to one yet (`ensure_personal_org`). Someone
   * who already has an org is always let through, because they were provisioned
   * by somebody: an invite, or an org they were already a member of. Gating
   * "create a team" instead would deadlock a fresh org whose first member cannot
   * create its default team, and nobody could ever get in.
   *
   * Off means: sign-in still succeeds (GOTRUE_DISABLE_SIGNUP must stay false or
   * invitees could not create an account at all), the bootstrap returns 403
   * `registration_disabled`, and the client shows the waiting-for-invite screen.
   *
   * Enforced in FC only. FC forwards the caller's bearer token, so these RPCs
   * run as `authenticated` and the grant cannot be narrowed to service_role;
   * the Supabase gateway is publicly reachable, so a hand-rolled
   * `POST /rest/v1/rpc/ensure_personal_org` bypasses this. Known and accepted:
   * it is a product-shape switch, not a security boundary. Do not "fix" it with
   * an SQL-side guard — see docs/plans/2026-08-17-login-org-team-redesign.md.
   *
   * Unset means allowed, which is what every deployment does today.
   */
  allowNewOrg?: boolean;
  /**
   * Kill switch for the desktop auto-restart update mode's *action* only (not
   * the updater itself, which stays build-time — see `updater` note below).
   * Trip this to pause auto-restart fleet-wide without a new client release;
   * tripped clients behave like auto-download (dialog shows, manual click
   * required) instead of erroring.
   */
  autoRestartPaused?: boolean;
}

/**
 * The ONLY place a feature flag is defined. The build configs used to carry a
 * `features` block as well and every flag had to be written twice; they no
 * longer do, so a profile here is the complete answer rather than an override
 * on top of whatever the client baked. A flag omitted from a profile resolves
 * to OFF at the client — it is not inherited from the build any more.
 *
 * Selected by `APP_FEATURES_PROFILE`. One profile per RUNNING Cloud API, not
 * per brand — though today each deployment happens to serve one brand:
 *
 *   self-host   deploy/self-host Compose    official TeamClu
 *                                            (build.config.production.json)
 *   belayo      teamclaw-api.ucar.cc        betly
 *                                            (branding repo brands/betly)
 *   copilot361  copilot.accounting.i.test.shopee.io
 *                                            (branding repo brands/copilot361)
 *
 * Self-host defaults the name to `self-host`; each hosted container deployment
 * sets its own profile explicitly (TeamClu dev/prod on Hangzhou ACK set
 * APP_FEATURES_JSON in teamclu-k8s instead). Unset means "no overrides".
 *
 * Each profile below RESTATES what that brand's build config already bakes, so
 * turning this on changes nothing: the server tells every client exactly what
 * it already believed. From here a flag is changed by editing this file — the
 * client no longer has to be repackaged.
 *
 * Keep them in sync when a brand's build config changes. They are defaults on
 * one side and overrides on the other; drift shows up as a flag that flips the
 * moment the network answers, which is confusing to debug and trivial to avoid.
 *
 * One thing you still cannot express here, by design: `updater`. It gates the
 * startup auto-check itself, so a remote mistake would strand every installed
 * client with no way to update out of it.
 *
 * Everything else, `auth.webSSO` included, is settable here. Where Web SSO may
 * point is server-side too — the WEBSSO_LOGIN_URL env, delivered by
 * /v1/config/{public,bootstrap}. The desktop binary no longer carries a second
 * host allowlist to keep in step with it.
 */
export const FEATURE_PROFILES: Record<string, FeatureFlags> = {
  // Mirrors build.config.production.json (in this repo).
  "self-host": {
    // wecom: offered only where WECOM_SUITE_ID is set (see routes/config.ts),
    // so a self-hosted install without a WeCom provider app never shows it.
    auth: { google: true, wechat: false, wecom: true, phone: false, password: false, webSSO: false },
    // SeaTalk is Copilot 361 only — official TeamClu never shipped it.
    // WeChat over the iPad protocol is self-host only: it needs a protocol
    // server beside the daemon, which only a self-hosted operator runs.
    channels: { discord: true, feishu: true, email: true, kook: true, wecom: true, wechat: true, wechatpad: true, seatalk: false },
    // Entry point only. Creating an app needs GITEA_* (see makeForgeDeps in
    // src/index.ts); deploy needs ACCESS_KEY_ID + APPS_FC_ENDPOINT (see
    // makeDeployDeps). With those unset this box answers 503 naming the empty
    // variable while listing still works.
    apps: true,
    capabilityPacks: true,
    lockLlmConfig: false,
    allowNewOrg: true,
    autoRestartPaused: false,
  },

  // Mirrors the branding repo's brands/betly/build.config.json. `webSSO: true`
  // is now the whole story — the host comes from WEBSSO_LOGIN_URL on that
  // deployment, not from anything baked into the build.
  belayo: {
    // Quick sign-in (webSSO) and phone only. Google is off on purpose: it does
    // not work for this deployment's users.
    auth: { google: false, wechat: false, wecom: false, phone: true, password: false, webSSO: true },
    channels: { discord: true, feishu: true, email: true, kook: true, wecom: true, wechat: true, wechatpad: false, seatalk: false },
    // Entry point only, same as self-host. Creating an app needs GITEA_*, which
    // this deployment now has (its own Gitea, reached over the VPC). Deploying
    // one additionally needs ACCESS_KEY_ID + APPS_FC_ENDPOINT, which it does
    // NOT have yet — so the deploy step answers 503 naming the empty variable
    // while creating, listing and pushing work. That is the intended rollout
    // order, not an oversight.
    apps: true,
    capabilityPacks: true,
    lockLlmConfig: false,
    allowNewOrg: true,
    autoRestartPaused: false,
  },

  // Mirrors the branding repo's brands/copilot361/build.config.json, which
  // carries no `auth` block at all — every alternative sign-in method is off and
  // only email OTP remains. Restated explicitly here so it is a decision on the
  // record rather than an omission.
  //
  // SeaTalk is this brand's channel: self-host and belayo keep it off.
  copilot361: {
    auth: { google: false, wechat: false, wecom: false, phone: false, password: false, webSSO: false },
    channels: { discord: true, feishu: true, email: true, kook: true, wecom: true, wechat: true, wechatpad: false, seatalk: true },
    apps: false,
    // Capability packs are a TeamClu / betly surface. This brand does not offer them.
    capabilityPacks: false,
    lockLlmConfig: false,
    allowNewOrg: true,
    autoRestartPaused: false,
  },
};
