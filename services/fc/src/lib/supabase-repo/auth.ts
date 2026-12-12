// Supabase auth repository (GoTrue-backed sign-in / OAuth / invite claim),
// extracted from supabase-repo.ts. Self-contained: its own anon client and
// per-token client, independent of the business repository's bearer client.
import { createClient as defaultCreateClient } from "@supabase/supabase-js";

import { ApiError } from "../http-utils.js";
import { createPhoneAuthRepository } from "./phone-auth.js";
import { makeDysmsSender } from "../sms.js";

import { REALTIME_TRANSPORT_OPTS, requiredRow, requiredString, requiredInteger } from "./shared.js";
import { assignSystemOrgRole } from "./org-roles.js";
import { deviceLoginQr, newDeviceLoginSecret, sha256Hex } from "../device-login.js";

/** GoTrue refresh budget; past it the client gets 503, not a sign-out. */
const REFRESH_TIMEOUT_MS = 10_000;

export function shouldAssignMemberRole(result: { alreadyMember: boolean }): boolean {
  return result.alreadyMember === false;
}

// Both pending-invite RPCs guard by visibility: an invite not addressed to the
// caller's verified contact raises 23503 exactly like a nonexistent id, so a
// caller cannot distinguish "not yours" from "not there" — 404 for both.
function mapPendingInviteError(error, fallback: string) {
  const code = error?.code || "";
  const msg = error?.message ?? fallback;
  if (code === "23503") return new ApiError(404, "not_found", msg);
  if (code === "23505") return new ApiError(409, "conflict", msg);
  if (code === "23514") return new ApiError(409, "conflict", msg);
  if (code === "42501") return new ApiError(401, "unauthorized", msg);
  return new ApiError(400, "validation_failed", msg);
}

export function createSupabaseAuthRepository(options) {
  const {
    supabaseUrl,
    // Browser-facing GoTrue base for OAuth redirects. Falls back to supabaseUrl.
    // Must be publicly reachable: supabaseUrl is often an internal/VPC address
    // (fast for server-to-server calls) that a user's browser cannot reach, so
    // the OAuth `authorize` redirect needs a public URL instead.
    supabasePublicUrl = supabaseUrl,
    publishableKey,
    fetchImpl = globalThis.fetch,
    createClient = defaultCreateClient,
    // Phone-auth (partner-aligned) config. Optional: phone login is only enabled
    // when serviceRoleKey + defaultOrgId + phoneEmailDomain + encryptionKey are
    // present. The repo is built lazily so environments/tests lacking these
    // still construct fine.
    serviceRoleKey = undefined,
    // Optional override for roles_users bootstrap writes (tests inject a stub).
    createServiceRoleClient: createServiceRoleClientOpt = undefined,
    defaultOrgId = undefined,
    phoneEmailDomain = undefined,
    phoneAuthEncryptionKey = undefined,
    smsDebugMode = false,
    smsConfigOrgId = undefined,
    sendSms = undefined,
    verifyCaptcha = undefined,
    // Re-sync a team's apps to Gitea after someone joins it
    // (forge/gitea/sync-runner.ts). Absent: nothing to mirror to.
    syncTeamToGitea = undefined as undefined | ((teamId: string) => Promise<void>),
    // Enterprise IM sign-in (lib/sso). A process-wide service handed in by the
    // factory; null/absent = not configured on this deployment.
    ssoService = undefined as undefined | (() => unknown),
  } = options;

  if (!supabaseUrl) throw new Error("SUPABASE_URL is required");
  if (!publishableKey) throw new Error("SUPABASE_PUBLISHABLE_KEY is required");

  let _phoneRepo: ReturnType<typeof createPhoneAuthRepository> | null = null;
  function phoneRepo() {
    if (_phoneRepo) return _phoneRepo;
    if (!serviceRoleKey || !defaultOrgId || !phoneEmailDomain || !phoneAuthEncryptionKey) {
      throw new ApiError(
        501,
        "not_implemented",
        "phone login is not configured (needs SUPABASE_SERVICE_ROLE_KEY, DEFAULT_ORG_ID, PHONE_EMAIL_DOMAIN, PHONE_AUTH_ENCRYPTION_KEY)",
      );
    }
    _phoneRepo = createPhoneAuthRepository({
      supabaseUrl,
      publishableKey,
      serviceRoleKey,
      defaultOrgId,
      phoneEmailDomain,
      encryptionKey: phoneAuthEncryptionKey,
      smsDebugMode,
      smsConfigOrgId,
      sendSms: sendSms ?? makeDysmsSender({ createClient, supabaseUrl, serviceRoleKey }),
      verifyCaptcha,
      createClient,
    });
    return _phoneRepo;
  }

  // Anonymous Supabase client (no Authorization header). Used for the
  // `claim_team_invite` SECURITY DEFINER RPC which the daemon must call
  // before it owns any auth token.
  const anonClient = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "amux" }, realtime: REALTIME_TRANSPORT_OPTS,
  });

  // Build a Supabase client authorized as the caller, so the SECURITY DEFINER
  // RPC sees `auth.uid()` (required for `kind='member'` claims). Lazily created
  // per access token; the daemon's agent-claim flow has no token and reuses the
  // shared anonClient.
  function clientForToken(accessToken) {
    if (!accessToken) return anonClient;
    return createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      db: { schema: "amux" }, realtime: REALTIME_TRANSPORT_OPTS,
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
  }

  // roles_users INSERT requires is_org_role_manager — invitees are not managers
  // yet, so claim/accept must write with service_role (same as createTeam).
  function serviceRoleClient(what: string) {
    if (createServiceRoleClientOpt) return createServiceRoleClientOpt();
    const key = serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    if (!key) {
      throw new Error(`SUPABASE_SERVICE_ROLE_KEY is not configured on FC; cannot ${what}`);
    }
    return createClient(supabaseUrl, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      db: { schema: "amux" },
      realtime: REALTIME_TRANSPORT_OPTS,
    });
  }

  async function assignMemberRoleOnClaim(client: any, result: { teamId: string; actorId: string; actorType: string }, accessToken?: string) {
    if (result.actorType !== "member") return;
    if (!accessToken) {
      throw new ApiError(
        401,
        "missing_auth",
        "member invite claim requires an access token to assign org role",
      );
    }
    const { data: userData } = await client.auth.getUser();
    const userId = userData?.user?.id;
    if (!userId) {
      throw new ApiError(
        401,
        "missing_auth",
        "authenticated user required to assign member org role",
      );
    }
    const admin = serviceRoleClient("assign member org role on invite claim");
    // The role belongs to the identity the actor was created on, which is the
    // caller's own account only when it had no identity yet: claim_team_invite
    // joins as the caller's identity IN the team's org, minting one if needed.
    const { data: actorRow, error: actorErr } = await admin
      .from("actors")
      .select("user_id")
      .eq("id", result.actorId)
      .maybeSingle();
    if (actorErr) throw actorErr;
    await assignSystemOrgRole(admin, {
      teamId: result.teamId,
      userId: actorRow?.user_id ?? userId,
      code: "member",
    });
  }

  return {
    ssoService() {
      return ssoService ? ssoService() : null;
    },

    // ctx.accessToken (optional): the joining user's bearer. Forwarded so the
    // `claim_team_invite` RPC resolves `auth.uid()` for member invites. Absent
    // for agent invites (daemon `amuxd init`), which the RPC self-provisions.
    async previewJoinLink(token) {
      const { data, error } = await anonClient.rpc("preview_team_join_link", { p_token: token });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new ApiError(404, "not_found", "link_not_found");
      return {
        teamName: row.team_name,
        inviterDisplayName: row.inviter_display_name,
        expiresAt: row.expires_at ?? null,
        status: row.status,
      };
    },

    async joinTeamByLink(token, ctx: { accessToken?: string } = {}) {
      if (!ctx.accessToken) {
        throw new ApiError(401, "missing_auth", "authenticated user required");
      }
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("join_team_by_link", { p_token: token });
      if (error) {
        const msg = error.message || "";
        if (error.code === "P0002" || msg.includes("link_not_found")) throw new ApiError(404, "not_found", "link_not_found");
        if (msg.includes("link_revoked")) throw new ApiError(410, "link_revoked", "link_revoked");
        if (msg.includes("link_expired")) throw new ApiError(410, "link_expired", "link_expired");
        if (msg.includes("link_exhausted")) throw new ApiError(410, "link_exhausted", "link_exhausted");
        if (msg.includes("authenticated") || msg.includes("anonymous")) {
          throw new ApiError(401, "missing_auth", msg);
        }
        throw new ApiError(400, "validation_failed", msg);
      }
      const row = requiredRow(data, "auth.joinTeamByLink");
      const result = {
        teamId: requiredString(row.team_id, "auth.joinTeamByLink", "team_id"),
        actorId: requiredString(row.actor_id, "auth.joinTeamByLink", "actor_id"),
        displayName: requiredString(row.display_name, "auth.joinTeamByLink", "display_name"),
        alreadyMember: row.already_member === true,
      };
      if (shouldAssignMemberRole(result)) {
        await assignMemberRoleOnClaim(
          client,
          { teamId: result.teamId, actorId: result.actorId, actorType: "member" },
          ctx.accessToken,
        );
      }
      if (!result.alreadyMember) await syncTeamToGitea?.(result.teamId);
      return result;
    },

    async claimInvite(token, ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("claim_team_invite", { p_token: token });
      if (error) {
        const msg = error.message || "claim_team_invite failed";
        const lower = msg.toLowerCase();
        if (lower.includes("not found") || lower.includes("invite invalid") || lower.includes("invalid invite")) {
          throw new ApiError(404, "not_found", `invite invalid or expired: ${msg}`);
        }
        if (lower.includes("already claimed") || lower.includes("claimed")) {
          throw new ApiError(409, "conflict", `invite already claimed: ${msg}`);
        }
        throw new ApiError(400, "validation_failed", msg);
      }
      const row = requiredRow(data, "auth.claimInvite");
      const result = {
        actorId: requiredString(row.actor_id, "auth.claimInvite", "actor_id"),
        teamId: requiredString(row.team_id, "auth.claimInvite", "team_id"),
        actorType: requiredString(row.actor_type, "auth.claimInvite", "actor_type"),
        displayName: requiredString(row.display_name, "auth.claimInvite", "display_name"),
        refreshToken: row.refresh_token ?? null,
      };
      // Member invites write collaboration bindings via service-role.
      // Agent inheritance is handled atomically inside the claim RPC.
      await assignMemberRoleOnClaim(client, result, ctx.accessToken);
      // A new member reads the team's team-visible apps through its Gitea team;
      // a newly connected agent can finally use the grants it was given.
      await syncTeamToGitea?.(result.teamId);
      return result;
    },

    // Invites addressed to the caller's verified email/phone. Lives here rather
    // than in the business repository because the RPC keys off `auth.uid()`, so
    // it needs the caller's bearer — the business client is service-role.
    async listPendingInvites(ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("list_pending_invites_for_me");
      if (error) throw new ApiError(400, "validation_failed", error.message ?? "list_pending_invites_for_me failed");
      return {
        items: (data ?? []).map((row) => ({
          inviteId: requiredString(row.invite_id, "auth.listPendingInvites", "invite_id"),
          teamId: requiredString(row.team_id, "auth.listPendingInvites", "team_id"),
          teamName: row.team_name ?? null,
          teamRole: row.team_role ?? null,
          displayName: row.display_name ?? null,
          invitedByDisplayName: row.invited_by_display_name ?? null,
          inviteEmail: row.invite_email ?? null,
          invitePhone: row.invite_phone ?? null,
          expiresAt: row.expires_at ?? null,
          matchedVia: row.matched_via ?? null,
        })),
      };
    },

    // amux.list_my_identities: the caller's person's identities (one per org).
    async listMyIdentities(ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("list_my_identities");
      if (error) throw error;
      return (data ?? []).map((r: any) => ({
        userId: requiredString(r.user_id, "auth.listMyIdentities", "user_id"),
        orgId: r.org_id ?? null,
        orgName: r.org_name ?? null,
        orgLogo: r.org_logo ?? null,
        adminType: Number(r.admin_type ?? 0),
        isCurrent: r.is_current === true,
      }));
    },

    // amux.mint_identity_session: a refresh token for one of the caller's own
    // identities; anything else is 42501.
    async mintIdentitySession(userId, ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("mint_identity_session", { p_user_id: userId });
      if (error) {
        if ((error.code || "") === "42501") {
          throw new ApiError(403, "forbidden", error.message ?? "not one of your identities");
        }
        throw new ApiError(400, "validation_failed", error.message ?? "identity switch failed");
      }
      return { refreshToken: requiredString(data, "auth.mintIdentitySession", "refresh_token") };
    },

    // One-time magic-link token_hash for the caller, for a partner console to
    // verify into a session of its own (routes/auth.ts web-handoff). The
    // caller is whoever the bearer resolves to — never a body field.
    async createWebHandoffToken(ctx: { accessToken?: string } = {}) {
      if (!ctx.accessToken) throw new ApiError(401, "missing_auth", "access token required");
      const { data: userData, error: userErr } = await clientForToken(ctx.accessToken).auth.getUser();
      if (userErr || !userData?.user?.id) {
        throw new ApiError(401, "unauthorized", userErr?.message ?? "invalid access token");
      }
      const email = userData.user.email;
      if (!email) {
        throw new ApiError(409, "conflict", "this account has no email, so it cannot sign in to the web console");
      }
      const admin = serviceRoleClient("create a web handoff link");
      const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
      const tokenHash = data?.properties?.hashed_token;
      if (error || !tokenHash) {
        throw new ApiError(500, "internal", `generateLink failed: ${error?.message ?? "no hashed_token"}`);
      }
      return { tokenHash };
    },

    // ── Device login (QR code from a signed-in desktop; lib/device-login.ts) ──
    // start / status / decide run as the desktop (bearer → auth.uid());
    // claim / redeem run as service_role because the phone has no session.

    async startDeviceLogin(ctx: { accessToken?: string; origin?: string | null } = {}) {
      if (!ctx.accessToken) throw new ApiError(401, "missing_auth", "access token required");
      const code = newDeviceLoginSecret();
      const { data, error } = await clientForToken(ctx.accessToken).rpc("device_login_start", {
        p_code_hash: sha256Hex(code),
      });
      if (error) {
        if ((error.code || "") === "42501") throw new ApiError(403, "forbidden", error.message ?? "not allowed");
        throw new ApiError(400, "validation_failed", error.message ?? "device_login_start failed");
      }
      const row = requiredRow(data, "auth.startDeviceLogin");
      return {
        id: requiredString(row.id, "auth.startDeviceLogin", "id"),
        qr: deviceLoginQr(code, ctx.origin),
        expiresAt: requiredString(row.expires_at, "auth.startDeviceLogin", "expires_at"),
      };
    },

    async getDeviceLogin(id: string, ctx: { accessToken?: string } = {}) {
      if (!ctx.accessToken) throw new ApiError(401, "missing_auth", "access token required");
      const { data, error } = await clientForToken(ctx.accessToken).rpc("device_login_status", { p_id: id });
      if (error) {
        if ((error.code || "") === "22P02") throw new ApiError(404, "not_found", "device login not found");
        throw new ApiError(400, "validation_failed", error.message ?? "device_login_status failed");
      }
      const row = Array.isArray(data) ? data[0] : data;
      if (!row) throw new ApiError(404, "not_found", "device login not found");
      return {
        status: requiredString(row.status, "auth.getDeviceLogin", "status"),
        deviceLabel: row.device_label ?? null,
        expiresAt: requiredString(row.expires_at, "auth.getDeviceLogin", "expires_at"),
      };
    },

    // Approving needs the number the claiming phone shows; a wrong one denies
    // the login (status "denied", mismatch true).
    async decideDeviceLogin(
      id: string,
      approve: boolean,
      matchCode: string | null,
      ctx: { accessToken?: string } = {},
    ) {
      if (!ctx.accessToken) throw new ApiError(401, "missing_auth", "access token required");
      const { data, error } = await clientForToken(ctx.accessToken).rpc("device_login_decide", {
        p_id: id,
        p_approve: approve,
        p_match_code: matchCode,
      });
      if (error) {
        const code = error.code || "";
        if (code === "P0002" || code === "22P02") {
          throw new ApiError(404, "not_found", "no device login waiting for a decision");
        }
        throw new ApiError(400, "validation_failed", error.message ?? "device_login_decide failed");
      }
      const status = requiredString(data, "auth.decideDeviceLogin", "status");
      if (status === "mismatch") return { status: "denied", mismatch: true };
      return { status, mismatch: false };
    },

    async claimDeviceLogin(code: string, deviceLabel: string | null) {
      const claimToken = newDeviceLoginSecret();
      const admin = serviceRoleClient("claim a device login");
      const { data, error } = await admin.rpc("device_login_claim", {
        p_code_hash: sha256Hex(code),
        p_claim_hash: sha256Hex(claimToken),
        p_device_label: deviceLabel ?? "",
      });
      if (error) {
        if ((error.code || "") === "P0002") {
          throw new ApiError(404, "not_found", "this QR code is invalid or has expired");
        }
        throw new ApiError(400, "validation_failed", error.message ?? "device_login_claim failed");
      }
      const row = requiredRow(data, "auth.claimDeviceLogin");
      return {
        claimToken,
        displayName: row.display_name ?? null,
        orgName: row.org_name ?? null,
        expiresAt: requiredString(row.expires_at, "auth.claimDeviceLogin", "expires_at"),
        matchCode: requiredString(row.match_code, "auth.claimDeviceLogin", "match_code"),
      };
    },

    async redeemDeviceLogin(claimToken: string) {
      const admin = serviceRoleClient("redeem a device login");
      const { data, error } = await admin.rpc("device_login_redeem", { p_claim_hash: sha256Hex(claimToken) });
      if (error) {
        const code = error.code || "";
        if (code === "P0002") throw new ApiError(404, "not_found", "unknown device login");
        if (code === "42501") throw new ApiError(403, "forbidden", error.message ?? "not allowed");
        throw new ApiError(400, "validation_failed", error.message ?? "device_login_redeem failed");
      }
      const row = requiredRow(data, "auth.redeemDeviceLogin");
      return {
        status: requiredString(row.status, "auth.redeemDeviceLogin", "status"),
        refreshToken: row.refresh_token ?? null,
      };
    },

    async acceptPendingInvite(inviteId, ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("accept_pending_invite", { p_invite_id: inviteId });
      if (error) throw mapPendingInviteError(error, "accept_pending_invite failed");
      const row = requiredRow(data, "auth.acceptPendingInvite");
      const result = {
        actorId: requiredString(row.actor_id, "auth.acceptPendingInvite", "actor_id"),
        teamId: requiredString(row.team_id, "auth.acceptPendingInvite", "team_id"),
        actorType: requiredString(row.actor_type, "auth.acceptPendingInvite", "actor_type"),
        displayName: requiredString(row.display_name, "auth.acceptPendingInvite", "display_name"),
        refreshToken: row.refresh_token ?? null,
      };
      await assignMemberRoleOnClaim(client, result, ctx.accessToken);
      // A new member reads the team's team-visible apps through its Gitea team;
      // a newly connected agent can finally use the grants it was given.
      await syncTeamToGitea?.(result.teamId);
      return result;
    },

    async declinePendingInvite(inviteId, ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { error } = await client.rpc("decline_pending_invite", { p_invite_id: inviteId });
      if (error) throw mapPendingInviteError(error, "decline_pending_invite failed");
    },

    // Switch the caller's active team (and org), minting a fresh server session.
    // `switch_active_team` is a SECURITY DEFINER function in the `amux` schema;
    // like `claim_team_invite` above it resolves via a plain `.rpc(...)` since
    // clientForToken's default schema is `amux`. The caller bearer is
    // forwarded so `auth.uid()` resolves to the switching user (member check +
    // org swap). 42501 (non-member / unauthenticated) maps to 403.
    async switchActiveTeam(teamId, ctx: { accessToken?: string } = {}) {
      const client = clientForToken(ctx.accessToken);
      const { data, error } = await client.rpc("switch_active_team", { p_team_id: teamId });
      if (error) {
        const code = error?.code || "";
        if (code === "42501") {
          throw new ApiError(403, "forbidden", error.message ?? "not a member of this team");
        }
        throw new ApiError(400, "validation_failed", error.message ?? "switch failed");
      }
      const row = requiredRow(data, "teams.switchActiveTeam");
      return {
        actorId: row.actor_id ?? null,
        teamId: requiredString(row.team_id, "teams.switchActiveTeam", "team_id"),
        refreshToken: requiredString(row.refresh_token, "teams.switchActiveTeam", "refresh_token"),
      };
    },

    /**
     * Error mapping (#2050). Clients sign the user out only on 400/401, so a
     * GoTrue outage must not look like a rejected refresh token:
     *   GoTrue 400/401/403 (invalid_grant, refresh_token_not_found,
     *     refresh_token_already_used, session_not_found, …) → 401 missing_auth
     *   GoTrue 429                                          → 429 rate_limited
     *   GoTrue 5xx or any other status                      → 503 auth_upstream_unavailable
     *   network error / timeout                             → 503 auth_upstream_unreachable
     */
    async refreshAccessToken({ refreshToken }) {
      const url = `${supabaseUrl}/auth/v1/token?grant_type=refresh_token`;
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: publishableKey,
          },
          body: JSON.stringify({ refresh_token: refreshToken }),
          signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        });
      } catch (cause) {
        throw new ApiError(503, "auth_upstream_unreachable",
          `Token refresh could not reach the auth service: ${(cause as Error)?.message ?? cause}`, { cause });
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          throw new ApiError(401, "missing_auth", `Token refresh failed: ${text}`);
        }
        if (res.status === 429) {
          const retryAfter = Number.parseInt(res.headers?.get?.("retry-after") ?? "", 10);
          throw new ApiError(429, "rate_limited", "Token refresh is rate limited; retry later",
            Number.isFinite(retryAfter) ? { details: { retryAfterSeconds: retryAfter } } : {});
        }
        throw new ApiError(503, "auth_upstream_unavailable",
          `Token refresh failed: auth service answered HTTP ${res.status}`);
      }

      const body = await res.json();
      return {
        accessToken: requiredString(body.access_token, "auth.refreshAccessToken", "access_token"),
        refreshToken: requiredString(body.refresh_token, "auth.refreshAccessToken", "refresh_token"),
        expiresAt: requiredInteger(body.expires_at, "auth.refreshAccessToken", "expires_at"),
      };
    },

    async signInAnonymous() {
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "POST",
        path: "/auth/v1/signup",
        body: { data: {} },
        operation: "auth.signInAnonymous",
      });
    },

    // ── Phone login (partner-aligned, see phone-auth.ts) ──────────────────────
    async phoneSendCode({ phone, captchaVerify }) {
      return phoneRepo().sendCode({ phone, captchaVerify });
    },
    async phoneLogin({ phone, code, userId }) {
      return phoneRepo().login({ phone, code, userId });
    },

    async signInOtp({ email, phone, options }) {
      // GoTrue /otp accepts either `email` or `phone` (E.164). For phone the
      // `channel` option ("sms" | "whatsapp") selects delivery; default sms.
      const body: Record<string, any> = {};
      if (typeof email === "string" && email.length > 0) body.email = email;
      if (typeof phone === "string" && phone.length > 0) {
        body.phone = phone;
        if (!options || typeof options !== "object" || !("channel" in options)) {
          body.channel = "sms";
        }
      }
      if (options && typeof options === "object") {
        Object.assign(body, options);
      }
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "POST",
        path: "/auth/v1/otp",
        body,
        operation: "auth.signInOtp",
      });
    },

    async verifyOtp({ email, phone, token, type = "email" }) {
      // For phone OTP, GoTrue expects { phone, token, type: "sms" }.
      const body: Record<string, any> = { token, type };
      if (typeof email === "string" && email.length > 0) body.email = email;
      if (typeof phone === "string" && phone.length > 0) body.phone = phone;
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "POST",
        path: "/auth/v1/verify",
        body,
        operation: "auth.verifyOtp",
      });
    },

    async signOut({ accessToken }) {
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "POST",
        // GoTrue's default scope is `global`: it deletes every session the
        // user holds, so signing out on one device signed them out of all the
        // others. `local` ends only the session behind this bearer.
        path: "/auth/v1/logout?scope=local",
        bearerToken: accessToken,
        body: null,
        operation: "auth.signOut",
      });
    },

    async updateUser({ accessToken, body }) {
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "PUT",
        path: "/auth/v1/user",
        bearerToken: accessToken,
        body: body ?? {},
        operation: "auth.updateUser",
      });
    },

    // Sign in (or sign up) with an OIDC ID token from a native provider.
    // GoTrue's `grant_type=id_token` endpoint verifies the token signature
    // against the provider, then mints / returns a Supabase session.
    async signInWithIdToken({ provider, idToken, nonce, accessToken }) {
      const body: any = { provider, id_token: idToken };
      if (nonce) body.nonce = nonce;
      // When a bearer is forwarded, GoTrue links the OIDC identity to the
      // existing (e.g. anonymous) user instead of minting a new one — this
      // backs the anonymous → Apple upgrade flow.
      return goTrueRequest({
        fetchImpl,
        supabaseUrl,
        apiKey: publishableKey,
        method: "POST",
        path: "/auth/v1/token?grant_type=id_token",
        bearerToken: accessToken,
        body,
        operation: "auth.signInWithIdToken",
      });
    },

    async signInWithPassword({ email, password }) {
      return goTrueRequest({
        fetchImpl, supabaseUrl, apiKey: publishableKey,
        method: "POST", path: "/auth/v1/token?grant_type=password",
        body: { email, password }, operation: "auth.signInWithPassword",
      });
    },

    async signUp({ email, password }) {
      return goTrueRequest({
        fetchImpl, supabaseUrl, apiKey: publishableKey,
        method: "POST", path: "/auth/v1/signup",
        body: { email, password }, operation: "auth.signUp",
      });
    },

    oauthAuthorizeUrl({ provider, redirect, codeChallenge }) {
      // Use the public base — this URL is opened in the user's browser.
      const u = new URL(`${supabasePublicUrl}/auth/v1/authorize`);
      u.searchParams.set("provider", provider);
      u.searchParams.set("redirect_to", redirect);
      u.searchParams.set("code_challenge", codeChallenge);
      u.searchParams.set("code_challenge_method", "s256");
      return u.toString();
    },

    async exchangePkceCode({ code, codeVerifier }) {
      return goTrueRequest({
        fetchImpl, supabaseUrl, apiKey: publishableKey,
        method: "POST", path: "/auth/v1/token?grant_type=pkce",
        body: { auth_code: code, code_verifier: codeVerifier },
        operation: "auth.exchangePkceCode",
      });
    },
  };
}

async function goTrueRequest({
  fetchImpl,
  supabaseUrl,
  apiKey,
  method,
  path,
  body,
  bearerToken = undefined,
  operation,
}: any) {
  const headers: any = {
    "Content-Type": "application/json",
    apikey: apiKey,
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  const init: any = { method, headers };
  if (body !== undefined && body !== null) {
    init.body = JSON.stringify(body);
  } else if (method !== "GET" && method !== "HEAD") {
    init.body = "{}";
  }
  const res = await fetchImpl(`${supabaseUrl}${path}`, init);

  // Logout returns 204 No Content on success.
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  if (!res.ok) {
    const message = parsed?.msg || parsed?.message || parsed?.error_description || parsed?.error || text || `GoTrue ${path} failed`;
    const code = goTrueErrorCode(res.status, parsed);
    throw new ApiError(res.status, code, `${operation}: ${message}`, { details: parsed });
  }

  return parsed ?? {};
}

/**
 * Map a GoTrue failure onto our API error code.
 *
 * Every 4xx used to come back as `upstream_unavailable`, so a mistyped password
 * read as "the auth service is down" — which is how the Chrome Web Store
 * reviewer saw sign-in (Red Potassium). A 4xx is the caller's request being
 * rejected, not the upstream failing: surface GoTrue's own `error_code` for the
 * cases the client distinguishes and keep `upstream_unavailable` for 5xx only.
 */
export function goTrueErrorCode(status: number, parsed: any): string {
  const upstreamCode = typeof parsed?.error_code === "string" ? parsed.error_code : null;
  if (upstreamCode === "invalid_credentials" || parsed?.error === "invalid_grant") return "invalid_credentials";
  if (upstreamCode === "email_not_confirmed") return "email_not_confirmed";
  if (upstreamCode === "user_banned") return "forbidden";
  if (status === 429 || (upstreamCode && /rate_limit/.test(upstreamCode))) return "rate_limited";
  if (status === 401) return "missing_auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 422) return "validation_failed";
  if (status >= 400 && status < 500) return upstreamCode ?? "bad_request";
  return "upstream_unavailable";
}
