import { create } from "zustand";
// The default i18next instance (initialised by @/lib/i18n at startup); imported
// directly so this store does not pull the i18n bootstrap into every importer.
import i18n from "i18next";
import { cancelDesktopOAuth, cancelExtensionOAuth, type OAuthProvider } from "@/lib/auth";
import { isChromeExtension } from "@/lib/config/platform";
import type { PhoneUser } from "@/lib/auth/auth-client";
import { cancelWebSso as libCancelWebSso, runWebSso } from "@/lib/auth/web-sso";
import {
  BACKEND_CONFIG_MISSING_MESSAGE,
  getBackend,
  hasBackendConfig,
} from "@/lib/backend";
import type { AuthClaimResult, AuthSession, PendingInvite } from "@/lib/backend";
import type { MyIdentity } from "@/lib/backend/types";
import { accessTokenMatchesBackend } from "@/lib/auth/auth-client";
import { CloudApiError } from "@/lib/backend/cloud-api/http";
import { clearBootstrapAppliedFields, fetchAndApplyBootstrap } from "@/lib/config/bootstrap";
import {
  clearIntrospectAuthBridge,
  syncIntrospectAuthBridge,
} from "@/lib/daemon/introspect-auth-bridge";
import { clearSessionFeatures } from "@/lib/config/remote-features";
import { getEffectiveServerConfig, getEffectiveServerConfigSync } from "@/lib/config/server-config";
import { revokeGitCredential, syncGitCredential } from "@/lib/apps/git-credential";
import { clearPendingConnectorBootstrap } from "@/lib/auth/connector-bootstrap";
import { logSignOut, type SignOutReason } from "@/lib/auth/sign-out-log";
import { markStartup } from "@/lib/telemetry/startup-perf";

export type { AuthClaimResult } from "@/lib/backend";

type AuthFlow = "idle" | "invite";

// Held outside the store because the subscription is process-wide, not part of
// the rendered state: `hydrate` may run more than once (StrictMode) and each
// run must replace the previous listener rather than stack another one.
let unsubscribeAuthState: (() => void) | null = null;

type StoreAuthSession = AuthSession & {
  access_token?: string | null;
  refresh_token?: string | null;
  expires_at?: number | null;
};

interface AuthState {
  session: StoreAuthSession | null;
  loading: boolean;
  authFlow: AuthFlow;
  // Which OAuth provider is mid-flight (browser open, loopback awaiting), if any.
  // Drives a cancel affordance so a broken provider page doesn't leave every
  // sign-in button disabled until the long loopback timeout.
  oauthPending: OAuthProvider | null;
  /** True while the Web SSO webview is open and being polled. */
  webSsoPending: boolean;
  signInWithWebSso: () => Promise<boolean>;
  cancelWebSso: () => void;
  /** Redeem a one-time partner login handoff code (`POST /v1/auth/sso/handoff/redeem`). */
  signInWithHandoffCode: (code: string) => Promise<{ ok: true } | { ok: false; code?: string; message: string }>;
  errorMessage: string | null;
  otpEmail: string | null;
  otpPhone: string | null;
  /** Users returned when a phone maps to multiple accounts. Non-empty shows the picker. */
  phoneMultiUsers: PhoneUser[];
  /** Stashed OTP token while the multi-user picker is shown. */
  pendingPhoneOTPToken: string;
  selectPhoneUser: (userId: string) => Promise<void>;
  /**
   * The signed-in person's identities (one per org) when there is more than
   * one to choose from after an email / password / OAuth sign-in. Non-null
   * shows the org picker and holds team bootstrap until a choice is made.
   */
  identityChoices: MyIdentity[] | null;
  chooseIdentity: (userId: string) => Promise<void>;
  /** Invite token to claim once the user signs in with a real account. */
  pendingInviteToken: string | null;
  hydrate: () => Promise<void>;
  sendOtp: (email: string) => Promise<boolean>;
  verifyOtp: (code: string) => Promise<void>;
  sendPhoneOtp: (phone: string) => Promise<boolean>;
  verifyPhoneOtp: (code: string) => Promise<void>;
  resetOtp: () => void;
  signInWithOAuth: (provider: OAuthProvider) => Promise<boolean>;
  /** Email + password. Trims and lowercases the email before the request. */
  signInWithPassword: (email: string, password: string) => Promise<void>;
  cancelOAuth: () => void;
  claimInvite: (token: string) => Promise<AuthClaimResult | null>;
  /** Stash an invite token to claim after the user signs in (real account). */
  setPendingInviteToken: (token: string | null) => void;
  /** Claim the pending invite once the user holds a session. No-op without one. */
  claimPendingInvite: () => Promise<AuthClaimResult | null>;
  /**
   * Invites the server matched to this user's verified email/phone. Unlike
   * `pendingInviteToken` (a link the user opened), these are discovered
   * server-side at login — the user never saw a token.
   */
  pendingInvites: PendingInvite[];
  pendingInvitesLoading: boolean;
  /** Matching keys off the account's verified email/phone. */
  refreshPendingInvites: () => Promise<void>;
  acceptPendingInvite: (inviteId: string) => Promise<AuthClaimResult | null>;
  declinePendingInvite: (inviteId: string) => Promise<boolean>;
  /** `reason` goes to the desktop log file; see `SignOutReason`. */
  signOut: (reason?: SignOutReason, detail?: string) => Promise<void>;
}

function configuredServerUrl(): string | undefined {
  try {
    return getEffectiveServerConfigSync().cloudApiUrl;
  } catch {
    return undefined;
  }
}

/**
 * Codes the Cloud API returns for a rejected sign-in that the user can act on.
 * Shown instead of the raw upstream message, which reads like a server fault.
 */
const FRIENDLY_AUTH_ERRORS: Record<string, { key: string; fallback: string }> = {
  invalid_credentials: { key: "auth.errors.invalidCredentials", fallback: "Incorrect email or password." },
  email_not_confirmed: { key: "auth.errors.emailNotConfirmed", fallback: "This email address has not been verified yet." },
  rate_limited: { key: "auth.errors.rateLimited", fallback: "Too many attempts. Please wait a minute and try again." },
  upstream_unavailable: { key: "auth.errors.serverUnavailable", fallback: "The sign-in service is temporarily unavailable. Please try again." },
  wecom_sign_in_timeout: { key: "auth.errors.wecomSignInTimeout", fallback: "WeCom sign-in timed out. Scan again to continue. If your email is already linked, you can sign in directly." },
};

function errorMessageFor(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && FRIENDLY_AUTH_ERRORS[code]) {
    const { key, fallback } = FRIENDLY_AUTH_ERRORS[code];
    return i18n.t(key, fallback);
  }
  if (error instanceof Error) return error.message;
  // A rejected `invoke()` carries whatever the command's `Err(E)` serialized
  // to, and every native command this store calls is `Result<_, String>` — so
  // the rejection is a bare string, never an Error. Dropping it collapsed
  // every native failure into the same "Authentication failed.", which is how
  // a Web SSO webview that refused to open reached users with its reason
  // ("Host '…' is not reachable: …") discarded on the way.
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Authentication failed.";
}

/**
 * After a sign-in that names a person rather than an identity (email, password,
 * OAuth): which of their identities to act as. An email user's later identities
 * sit on synthetic accounts nobody signs in to directly
 * (docs/plans/2026-10-08-staff-only-identity-model.md). Several → let them
 * pick; exactly one that is not this account → become it. Best effort: a
 * failed lookup keeps the session as it is.
 */
async function resolveIdentityChoice(
  session: AuthSession | null,
): Promise<{ session: AuthSession | null; choices: MyIdentity[] | null }> {
  if (!session) return { session, choices: null };
  try {
    const identities = await getBackend().auth.listMyIdentities();
    if (identities.length > 1) return { session, choices: identities };
    if (identities.length === 1 && !identities[0].isCurrent) {
      return { session: await getBackend().auth.switchIdentity(identities[0].userId), choices: null };
    }
  } catch (error) {
    console.warn("[auth] identity lookup failed; keeping the signed-in account", error);
  }
  return { session, choices: null };
}

function storeSession(session: AuthSession | null): StoreAuthSession | null {
  if (!session) return null;
  return {
    ...session,
    access_token: session.accessToken ?? null,
    refresh_token: session.refreshToken ?? null,
    expires_at: session.expiresAt ?? null,
  };
}

// A claim that can never succeed, no matter how many times it is replayed:
// `claim_team_invite` raises for a consumed token, an expired one, and for a
// user who is already a member of the team — the FC repo maps those to 400
// (validation_failed) / 404 (invite invalid) / 409 (already claimed).
// Distinguishing them from a transient failure (offline, 5xx, expired bearer)
// is what lets `claimPendingInvite` drop a dead token instead of retrying it on
// every launch forever.
function isPermanentClaimFailure(error: unknown): boolean {
  return error instanceof CloudApiError && (error.status === 400 || error.status === 404 || error.status === 409);
}

type ClaimFailure = { errorMessage: string; permanent: boolean };

async function claimInviteToken(token: string): Promise<AuthClaimResult | ClaimFailure> {
  try {
    return await getBackend().auth.claimInvite(token);
  } catch (error) {
    return { errorMessage: errorMessageFor(error), permanent: isPermanentClaimFailure(error) };
  }
}

// Pending invite token — stashed when an unauthenticated/anonymous user opens an
// invite, claimed once they sign in with a real account. Persisted so it
// survives the OAuth loopback round-trip and reloads.
const PENDING_INVITE_KEY = "teamclu.pendingInviteToken";

function readPendingInviteToken(): string | null {
  try {
    return localStorage.getItem(PENDING_INVITE_KEY);
  } catch {
    return null;
  }
}

function persistPendingInviteToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(PENDING_INVITE_KEY, token);
    else localStorage.removeItem(PENDING_INVITE_KEY);
  } catch {
    // best-effort: private mode / no localStorage. In-memory state still drives
    // the claim within this session.
  }
}

// After a successful claim, switch into the team and re-onboard the daemon.
async function enterClaimedTeam(teamId: string): Promise<void> {
  const { useCurrentTeamStore } = await import("@/stores/current-team");
  // claim_team_invite moves `public.users.org_id` server-side, but the caller's
  // JWT was minted before that and the claim returns no refresh token on the
  // existing-account path. Activate so this client actually authenticates as
  // the new org — otherwise the team is entered locally and refused remotely.
  await useCurrentTeamStore.getState().enterTeam(teamId);
  try {
    const { isTauri } = await import("@/lib/utils");
    if (isTauri()) {
      const { markLocalAgentInstallPending } = await import("@/stores/local-agent-install");
      markLocalAgentInstallPending(teamId);
      const { refreshDaemonUnlessSkipped } = await import("@/lib/daemon/local-agent-install");
      await refreshDaemonUnlessSkipped();
    }
  } catch (e) {
    console.warn("[invite] daemon refresh after claim failed", e);
  }
}

/** The git token follows the person, never a shared support account. */
async function syncGitCredentialForSession(session: AuthSession | null): Promise<void> {
  if (!session) return;
  const support = await import("@/lib/admin/support-session");
  await syncGitCredential(session, { isSupportSession: support.isInSupportSession(session.user?.id ?? null) });
}

export const useAuthStore = create<AuthState>((set, get) => ({
  session: null,
  loading: true,
  authFlow: "idle",
  oauthPending: null,
  webSsoPending: false,
  errorMessage: null,
  otpEmail: null,
  otpPhone: null,
  phoneMultiUsers: [],
  identityChoices: null,
  pendingPhoneOTPToken: "",
  pendingInviteToken: readPendingInviteToken(),
  hydrate: async () => {
    set({ loading: true, authFlow: "idle", errorMessage: null });
    markStartup("auth-hydrate:start");
    let session: AuthSession | null;
    try {
      session = await getBackend().auth.getSession();
      // Drop sessions minted for a different backend (e.g. cloud.ucar.cc) so a
      // local self-host `.env.local` switch doesn't keep sending stale JWTs.
      if (session?.accessToken) {
        const { cloudApiUrl } = await getEffectiveServerConfig();
        if (!accessTokenMatchesBackend(session.accessToken, cloudApiUrl)) {
          logSignOut("session_from_other_backend", { user: session.user?.id, server: cloudApiUrl });
          await getBackend().auth.signOut();
          session = null;
        }
      }
    } catch (error) {
      // Every await above must land in a defined state. An unhandled throw here
      // used to leave `loading` stuck at true with `session` null while
      // AuthGate's `.finally()` still flipped `authHydrated` — the exact
      // combination that renders the login screen for an already-signed-in user
      // on cold start, and tears the startup skeleton down with it.
      session = null;
      set({ errorMessage: errorMessageFor(error) });
    }
    markStartup("auth-session:end");
    set({ session: storeSession(session), loading: false });
    if (session) {
      void fetchAndApplyBootstrap({ accessToken: session.accessToken });
    }
    void syncIntrospectAuthBridge(session);
    void syncGitCredentialForSession(session);
    // StrictMode double-invokes the effect that calls hydrate, and this
    // subscription outlives it. Drop the previous one first so a cold start
    // doesn't accumulate listeners that each re-run bootstrap on every auth
    // event.
    unsubscribeAuthState?.();
    unsubscribeAuthState = getBackend().auth.onAuthStateChange((session) => {
      set({ session: storeSession(session) });
      if (session) {
        void fetchAndApplyBootstrap({ accessToken: session.accessToken });
      }
      void syncIntrospectAuthBridge(session);
      void syncGitCredentialForSession(session);
    });
  },
  sendOtp: async (email) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return false;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      await getBackend().auth.sendOtp(email);
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
      return false;
    }
    set({ loading: false, otpEmail: email });
    return true;
  },
  verifyOtp: async (code) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return;
    }
    const email = get().otpEmail;
    if (!email) {
      set({ errorMessage: "No pending sign-in. Re-enter your email." });
      return;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      const verified = await getBackend().auth.verifyOtp(email, code);
      const { session, choices } = await resolveIdentityChoice(verified);
      set({ session: storeSession(session), identityChoices: choices, loading: false, otpEmail: null });
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
      return;
    }
  },
  sendPhoneOtp: async (phone) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return false;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      await getBackend().auth.sendPhoneOtp(phone);
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
      return false;
    }
    set({ loading: false, otpPhone: phone });
    return true;
  },
  verifyPhoneOtp: async (code) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return;
    }
    const phone = get().otpPhone;
    if (!phone) {
      set({ errorMessage: "No pending sign-in. Re-enter your phone number." });
      return;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      const result = await getBackend().auth.verifyPhoneOtpResult(phone, code);
      if (result.type === 'multiUser') {
        set({ loading: false, phoneMultiUsers: result.users, pendingPhoneOTPToken: code });
        return;
      }
      set({ session: storeSession(result.session), loading: false, otpPhone: null, phoneMultiUsers: [], pendingPhoneOTPToken: "" });
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
      return;
    }
  },
  selectPhoneUser: async (userId) => {
    const phone = get().otpPhone;
    const token = get().pendingPhoneOTPToken;
    if (!phone || !token) return;
    set({ loading: true, errorMessage: null });
    try {
      const session = await getBackend().auth.loginWithPhoneUser(phone, token, userId);
      set({ session: storeSession(session), loading: false, otpPhone: null, phoneMultiUsers: [], pendingPhoneOTPToken: "" });
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
    }
  },
  chooseIdentity: async (userId) => {
    const choice = get().identityChoices?.find((identity) => identity.userId === userId);
    if (!choice) return;
    if (choice.isCurrent) {
      set({ identityChoices: null });
      return;
    }
    set({ loading: true, errorMessage: null });
    try {
      const session = await getBackend().auth.switchIdentity(userId);
      set({ session: storeSession(session), identityChoices: null, loading: false });
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
    }
  },
  resetOtp: () => set({ otpEmail: null, otpPhone: null, phoneMultiUsers: [], pendingPhoneOTPToken: "", errorMessage: null }),
  signInWithPassword: async (email, password) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return;
    }
    const normalized = email.trim().toLowerCase();
    if (!normalized || password.length === 0) {
      set({ loading: false, errorMessage: i18n.t("auth.errors.invalidCredentials", "Incorrect email or password.") });
      return;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      const signedIn = await getBackend().auth.signInWithPassword(normalized, password);
      if (!signedIn) {
        set({
          loading: false,
          errorMessage: i18n.t("auth.errors.invalidCredentials", "Incorrect email or password."),
        });
        return;
      }
      const { session, choices } = await resolveIdentityChoice(signedIn);
      set({ session: storeSession(session), identityChoices: choices, loading: false, otpEmail: null });
    } catch (error) {
      set({ loading: false, errorMessage: errorMessageFor(error) });
    }
  },
  signInWithOAuth: async (provider) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return false;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null, oauthPending: provider });
    try {
      const signedIn = await getBackend().auth.signInWithOAuth(provider);
      const { session, choices } = await resolveIdentityChoice(signedIn);
      set({ session: storeSession(session), identityChoices: choices, loading: false, otpEmail: null, oauthPending: null });
    } catch (error) {
      // A user-initiated cancel is not an error to surface — just re-enable the
      // controls. friendlyError tags cancellations with code "oauth_cancelled".
      const cancelled =
        error instanceof Error &&
        (error as { code?: string }).code === "oauth_cancelled";
      set({
        loading: false,
        oauthPending: null,
        errorMessage: cancelled ? null : errorMessageFor(error),
      });
      return false;
    }
    return true;
  },
  cancelOAuth: () => {
    if (!get().oauthPending) return;
    // Fire-and-forget: the abort makes the in-flight signInWithOAuth promise
    // reject with oauth_cancelled, whose catch block resets the state. The
    // extension has no abort API, so cancelExtensionOAuth races the flow rather
    // than stopping it — Chrome's auth window may outlive this call.
    if (isChromeExtension()) {
      cancelExtensionOAuth();
      return;
    }
    void cancelDesktopOAuth();
  },
  signInWithWebSso: async () => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return false;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null, webSsoPending: true });
    try {
      const refreshToken = await runWebSso();
      const session = await getBackend().auth.adoptSession(refreshToken);
      set({ session: storeSession(session), loading: false, otpEmail: null, webSsoPending: false });
    } catch (error) {
      const cancelled =
        error instanceof Error && (error as { code?: string }).code === "websso_cancelled";
      set({
        loading: false,
        webSsoPending: false,
        errorMessage: cancelled ? null : errorMessageFor(error),
      });
      return false;
    }
    return true;
  },
  cancelWebSso: () => {
    if (!get().webSsoPending) return;
    libCancelWebSso();
  },
  signInWithHandoffCode: async (code) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return { ok: false, code: "no_backend", message: BACKEND_CONFIG_MISSING_MESSAGE };
    }
    const prevUserId = get().session?.user?.id ?? null;
    set({ loading: true, authFlow: "idle", errorMessage: null });
    try {
      const auth = getBackend().auth;
      if (!auth.redeemLoginHandoff) {
        const msg = "Login links are not supported by this backend.";
        set({ loading: false, errorMessage: msg });
        return { ok: false, code: "not_implemented", message: msg };
      }
      const session = await auth.redeemLoginHandoff(code);
      if (!session) {
        const msg = "Login link did not return a session.";
        set({ loading: false, errorMessage: msg });
        return { ok: false, code: "no_session", message: msg };
      }
      // Same-account handoff link: keep the current team & workspace open so
      // clicking "Open TeamClu" again smoothly refreshes connector credentials.
      // Different-account switch: reset current team so the new user never
      // inherits the previous account's team context.
      if (prevUserId && prevUserId !== session.user.id) {
        logSignOut("handoff_switch", { user: prevUserId, server: configuredServerUrl() });
        try {
          const { useCurrentTeamStore } = await import("@/stores/current-team");
          useCurrentTeamStore.setState({
            team: null,
            currentMember: null,
            loading: false,
            error: null,
          });
        } catch (error) {
          console.warn("[auth] reset current-team on handoff switch failed:", error);
        }
      }
      set({
        session: storeSession(session),
        loading: false,
        otpEmail: null,
        otpPhone: null,
        phoneMultiUsers: [],
        pendingPhoneOTPToken: "",
        identityChoices: null,
        errorMessage: null,
      });
      return { ok: true };
    } catch (error) {
      const maybeCode = (error as { code?: unknown } | null)?.code;
      const errCode = typeof maybeCode === "string" ? maybeCode : undefined;
      const message = errorMessageFor(error);
      set({ loading: false, errorMessage: message });
      return { ok: false, code: errCode, message };
    }
  },
  claimInvite: async (token) => {
    if (!hasBackendConfig()) {
      set({ loading: false, errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return null;
    }
    set({ loading: true, authFlow: "idle", errorMessage: null });
    const result = await claimInviteToken(token);
    if ("errorMessage" in result) {
      set({ loading: false, errorMessage: result.errorMessage });
      return null;
    }
    set({ loading: false });
    return result;
  },
  setPendingInviteToken: (token) => {
    persistPendingInviteToken(token);
    set({ pendingInviteToken: token });
  },
  claimPendingInvite: async () => {
    const token = get().pendingInviteToken;
    if (!token) return null;
    const session = get().session;
    // Member invites require an account. Keep the token pending until sign-in.
    if (!session) return null;
    if (!hasBackendConfig()) {
      set({ errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return null;
    }
    set({ loading: true, authFlow: "invite", errorMessage: null });
    const result = await claimInviteToken(token);
    if ("errorMessage" in result) {
      // Drop a token the server will never accept. Keeping it stranded the
      // account: AuthGate skips team bootstrap while a token is pending, so a
      // dead token left `bootstrap` at "idle" and the gate rendered nothing —
      // a white screen on every launch, after the startup skeleton had already
      // been torn down for the claim splash. Transient failures still retry.
      if (result.permanent) {
        persistPendingInviteToken(null);
        set({ pendingInviteToken: null });
      }
      set({ loading: false, authFlow: "idle", errorMessage: result.errorMessage });
      return null;
    }
    // Consume the token only on success so a transient failure can retry.
    persistPendingInviteToken(null);
    set({ pendingInviteToken: null });
    await enterClaimedTeam(result.teamId);
    set({ loading: false, authFlow: "idle" });
    return result;
  },
  pendingInvites: [],
  pendingInvitesLoading: false,
  refreshPendingInvites: async () => {
    const session = get().session;
    if (!session) {
      set({ pendingInvites: [] });
      return;
    }
    if (!hasBackendConfig()) return;
    set({ pendingInvitesLoading: true });
    try {
      const items = await getBackend().auth.listPendingInvites();
      set({ pendingInvites: items, pendingInvitesLoading: false });
    } catch (error) {
      // Non-fatal and deliberately silent: a failed lookup must not block a
      // sign-in that otherwise succeeded. The user can still join via a link.
      console.warn("[invite] pending invite lookup failed", error);
      set({ pendingInvitesLoading: false });
    }
  },
  acceptPendingInvite: async (inviteId) => {
    if (!hasBackendConfig()) {
      set({ errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return null;
    }
    set({ loading: true, authFlow: "invite", errorMessage: null });
    let result: AuthClaimResult;
    try {
      result = await getBackend().auth.acceptPendingInvite(inviteId);
    } catch (error) {
      set({ loading: false, authFlow: "idle", errorMessage: errorMessageFor(error) });
      return null;
    }
    set({ pendingInvites: get().pendingInvites.filter((i) => i.inviteId !== inviteId) });
    await enterClaimedTeam(result.teamId);
    set({ loading: false, authFlow: "idle" });
    return result;
  },
  declinePendingInvite: async (inviteId) => {
    if (!hasBackendConfig()) {
      set({ errorMessage: BACKEND_CONFIG_MISSING_MESSAGE });
      return false;
    }
    try {
      await getBackend().auth.declinePendingInvite(inviteId);
    } catch (error) {
      set({ errorMessage: errorMessageFor(error) });
      return false;
    }
    set({ pendingInvites: get().pendingInvites.filter((i) => i.inviteId !== inviteId) });
    return true;
  },
  signOut: async (reason = "unspecified", detail) => {
    // Support mode: the signed-in account is a customer org's support account,
    // shared by every operator helping that org. A GoTrue sign-out of it could
    // end their sessions too, so "sign out" here means leaving support mode.
    // When leaving itself fails it signs out with the reason below, and that
    // call lands past this branch because the record is already gone.
    const support = await import("@/lib/admin/support-session");
    if (support.isInSupportSession(get().session?.user?.id ?? null)) {
      await support.exitSupportSession();
      return;
    }
    // An operator signing out forgets any support session kept for later.
    support.forgetSupportSession();
    logSignOut(reason, { user: get().session?.user?.id, server: configuredServerUrl(), detail });
    clearPendingConnectorBootstrap();
    // Before the session goes: revoking needs it to authenticate.
    await revokeGitCredential();
    await getBackend().auth.signOut();
    set({ session: null, authFlow: "idle", otpEmail: null, otpPhone: null, phoneMultiUsers: [], pendingPhoneOTPToken: "", pendingInvites: [], identityChoices: null });
    void clearIntrospectAuthBridge();
    // Reset the current team so the NEXT login doesn't inherit
    // the previous user's team. Without this the current-team store kept the old
    // team (its RLS-lag guard preserves it while the new user's team list is
    // momentarily empty), and AuthGate's `if (team) return` then skipped
    // switching — so team actions (e.g. enable OSS share) targeted the previous
    // user's already-locked team and failed with "share mode already locked".
    try {
      const { useCurrentTeamStore } = await import("@/stores/current-team");
      useCurrentTeamStore.setState({
        team: null,
        currentMember: null,
        loading: false,
        error: null,
      });
    } catch (error) {
      console.warn("[auth] reset current-team on signOut failed:", error);
    }
    try {
      const { useWorkspaceStore } = await import("@/stores/workspace");
      await useWorkspaceStore.getState().clearWorkspace();
    } catch (error) {
      console.warn("[auth] clearWorkspace on signOut failed:", error);
    }
    try {
      await clearBootstrapAppliedFields();
    } catch (error) {
      console.warn("[auth] clearBootstrapAppliedFields on signOut failed:", error);
    }
    try {
      // Only the post-sign-in flags. The public snapshot (login methods) is
      // deployment config, not account data — clearing it would send the login
      // screen we are about to show back to the baked defaults.
      clearSessionFeatures();
    } catch (error) {
      console.warn("[auth] clearSessionFeatures on signOut failed:", error);
    }
    try {
      const { resetClientChatState } = await import("@/lib/session/reset-client-chat-state");
      resetClientChatState();
    } catch (error) {
      console.warn("[auth] resetClientChatState on signOut failed:", error);
    }
    try {
      const { resetMqttReconnectRecovery } = await import("@/stores/mqtt-reconnect");
      resetMqttReconnectRecovery();
    } catch (error) {
      console.warn("[auth] resetMqttReconnectRecovery on signOut failed:", error);
    }
  },
}));
