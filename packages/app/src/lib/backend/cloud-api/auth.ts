import type {
  AuthBackend,
  AuthClaimResult,
  AuthSession,
  DeviceLoginState,
  DeviceLoginTicket,
  MyIdentity,
  PendingInvite,
  Unsubscribe,
  StepUpChallenge,
  WecomAccountLinkStatus,
} from "@/lib/backend/types";
import { BackendError } from "@/lib/backend/errors";
import type { CloudApiClient } from "@/lib/backend/cloud-api/http";
import { isChromeExtension } from "@/lib/config/platform";
import {
  adoptRefreshToken,
  createAuthClient,
  getSession as getStoreSession,
  runDesktopOAuth,
  runExtensionOAuth,
  subscribe as subscribeStore,
  type AuthClient,
  type OAuthProvider,
  type PhoneLoginResult,
  type Session,
} from "@/lib/auth";

function mapSession(session: Session | null): AuthSession | null {
  if (!session) return null;
  const user = session.user;
  // Defensive: a partial session (no user, or user without id) is treated as
  // signed-out rather than crashing the caller. This can happen with stale
  // localStorage entries written by an earlier broken build.
  if (!user || typeof user.id !== "string" || !user.id) return null;
  return {
    user: {
      id: user.id,
      email: user.email ?? null,
      // The Cloud API speaks snake_case; everything above this line is
      // camelCase. This is the ONLY place the two names may both appear.
      isAnonymous: Boolean((user as { is_anonymous?: boolean }).is_anonymous),
      userMetadata:
        (user as { user_metadata?: Record<string, unknown> | null }).user_metadata ?? null,
      providerData: user,
    },
    accessToken: session.access_token ?? null,
    refreshToken: session.refresh_token ?? null,
    expiresAt: session.expires_at ?? null,
    providerData: session,
  };
}

export function createAuthModule(
  client: CloudApiClient,
  authClient: AuthClient,
): AuthBackend {
  return {
    async getSession(): Promise<AuthSession | null> {
      return mapSession(getStoreSession());
    },
    onAuthStateChange(listener: (session: AuthSession | null) => void): Unsubscribe {
      return subscribeStore((_event, session) => listener(mapSession(session)));
    },
    async sendOtp(email: string): Promise<void> {
      await authClient.sendOtp(email, { shouldCreateUser: true });
    },
    async verifyOtp(email: string, code: string): Promise<AuthSession | null> {
      const next = await authClient.verifyOtp(email, code, "email");
      return mapSession(next);
    },
    async sendPhoneOtp(phone: string): Promise<void> {
      await authClient.sendPhoneOtp(phone, { shouldCreateUser: true });
    },
    async verifyPhoneOtp(phone: string, code: string): Promise<AuthSession | null> {
      const next = await authClient.verifyPhoneOtp(phone, code);
      return mapSession(next);
    },
    async verifyPhoneOtpResult(phone: string, code: string): Promise<PhoneLoginResult> {
      return authClient.verifyPhoneOtpResult(phone, code);
    },
    async loginWithPhoneUser(phone: string, code: string, userId: string): Promise<AuthSession | null> {
      const next = await authClient.loginWithPhoneUser(phone, code, userId);
      return mapSession(next);
    },
    async signInWithPassword(email: string, password: string): Promise<AuthSession | null> {
      const next = await authClient.signInWithPassword(email, password);
      return mapSession(next);
    },
    async signInWithOAuth(provider: OAuthProvider): Promise<AuthSession | null> {
      // Same PKCE endpoints either way — only the redirect capture differs, so
      // the runner is picked by platform rather than branching inside it.
      const run = isChromeExtension() ? runExtensionOAuth : runDesktopOAuth;
      const next = await run(authClient, provider);
      return mapSession(next);
    },
    async signOut(): Promise<void> {
      await authClient.signOut();
    },
    async updatePassword(password: string): Promise<void> {
      await authClient.updateUser({ password });
    },
    wecomLink: {
      status: () => client.get<WecomAccountLinkStatus>("/v1/auth/sso/wecom/link"),
      authorize: () => client.post<{ url: string }>("/v1/auth/sso/wecom/link/authorize", {}),
      sendUnlinkCode: () => client.post<{ flowId: string; challengeId: string; maskedEmail: string }>(
        "/v1/auth/sso/wecom/link/unlink/send", {},
      ),
      async unlink(input) {
        await client.post("/v1/auth/sso/wecom/link/unlink", input);
      },
    },
    stepUp: {
      sendCode: () => client.post<StepUpChallenge>("/v1/auth/step-up/send", {}),
      async verify(input) {
        await client.post("/v1/auth/step-up/verify", input);
      },
    },
    async adoptSession(refreshToken: string): Promise<AuthSession | null> {
      const next = await adoptRefreshToken(refreshToken);
      return mapSession(next);
    },
    async listMyIdentities(): Promise<MyIdentity[]> {
      const page = await client.get<{ items: MyIdentity[] }>("/v1/auth/identities");
      return page?.items ?? [];
    },
    async switchIdentity(userId: string): Promise<AuthSession | null> {
      const out = await client.post<{ refreshToken: string }>(
        `/v1/auth/identities/${encodeURIComponent(userId)}/session`,
        {},
      );
      if (!out?.refreshToken) {
        throw new BackendError({
          category: "Unknown",
          operation: "auth.switchIdentity",
          message: "Identity switch returned no session.",
        });
      }
      return mapSession(await adoptRefreshToken(out.refreshToken));
    },
    async webHandoffUrl(url: string): Promise<string | null> {
      const out = await client.post<{ url: string | null }>("/v1/auth/web-handoff", { url });
      return typeof out?.url === "string" && out.url ? out.url : null;
    },
    async redeemLoginHandoff(code: string): Promise<AuthSession | null> {
      const next = await authClient.redeemLoginHandoff(code);
      return mapSession(next);
    },
    async startDeviceLogin(): Promise<DeviceLoginTicket> {
      const out = await client.post<DeviceLoginTicket>("/v1/auth/device-login", {});
      if (!out?.id || !out.qr) {
        throw new BackendError({
          category: "Unknown",
          operation: "auth.startDeviceLogin",
          message: "Device login returned no QR code.",
        });
      }
      return out;
    },
    async getDeviceLogin(id: string): Promise<DeviceLoginState> {
      const out = await client.get<DeviceLoginState>(`/v1/auth/device-login/${encodeURIComponent(id)}`);
      if (!out?.status) {
        throw new BackendError({
          category: "Unknown",
          operation: "auth.getDeviceLogin",
          message: "Device login returned no status.",
        });
      }
      return { status: out.status, deviceLabel: out.deviceLabel ?? null, expiresAt: out.expiresAt };
    },
    async decideDeviceLogin(
      id: string,
      approve: boolean,
      matchCode?: string,
    ): Promise<{ status: string; mismatch: boolean }> {
      const out = await client.post<{ status: string; mismatch?: boolean }>(
        `/v1/auth/device-login/${encodeURIComponent(id)}/decision`,
        approve ? { approve, matchCode } : { approve },
      );
      return { status: out?.status ?? (approve ? "approved" : "denied"), mismatch: out?.mismatch === true };
    },
    async claimInvite(token: string): Promise<AuthClaimResult> {
      const claim = await client.post<AuthClaimResult>("/v1/invites/claim", { token });
      if (!claim) {
        throw new BackendError({
          category: "Unknown",
          operation: "auth.claimInvite",
          message: "Invite claim returned no team.",
        });
      }
      // No local `team_mode` is persisted into teamclu.json after a join. The
      // cloud share-mode flag that used to decide it is gone entirely: whether
      // a team can sync is decided by its team secret, in the daemon.
      return claim;
    },
    async listPendingInvites(): Promise<PendingInvite[]> {
      const page = await client.get<{ items: PendingInvite[] }>("/v1/invites/pending");
      return page?.items ?? [];
    },
    async acceptPendingInvite(inviteId: string): Promise<AuthClaimResult> {
      const claim = await client.post<AuthClaimResult>(
        `/v1/invites/${encodeURIComponent(inviteId)}/accept`,
        {},
      );
      if (!claim) {
        throw new BackendError({
          category: "Unknown",
          operation: "auth.acceptPendingInvite",
          message: "Invite accept returned no team.",
        });
      }
      return claim;
    },
    async declinePendingInvite(inviteId: string): Promise<void> {
      await client.post<void>(`/v1/invites/${encodeURIComponent(inviteId)}/decline`, {});
    },
  };
}

export { createAuthClient };
