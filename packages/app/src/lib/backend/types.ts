import type { AppTarget, EnvironmentMode, EnvironmentPage } from "@/lib/apps/environment-target";
import type { TeamSkillsBackend } from "@/lib/backend/cloud-api/team-skills";
import type { MarketplaceBackend } from "@/lib/backend/cloud-api/marketplace";
import type { TeamMcpBackend } from "@/lib/backend/cloud-api/team-mcp";
import type { CapabilityPacksBackend } from "@/lib/backend/cloud-api/capability-packs";
import type { KnowledgeAclBackend } from "@/lib/backend/cloud-api/knowledge-acl";
import type { DocumentLibrariesBackend } from "@/lib/backend/cloud-api/document-libraries";
import type { DocumentTrashBackend } from "@/lib/backend/cloud-api/document-trash";
import type { WikiMaintainerBackend } from "@/lib/backend/cloud-api/wiki-maintainer";
import type { TeamMemoriesBackend } from "@/lib/backend/cloud-api/team-memories";
import type { TeamEnvSecretsBackend } from "@/lib/backend/cloud-api/team-env-secrets";
import type { MemberRoleRef, OrgRolesBackend } from "@/lib/backend/cloud-api/org-roles";
import type { ApprovalsBackend } from "@/lib/backend/cloud-api/approvals";
import type { OrgSsoBackend } from "@/lib/backend/cloud-api/org-sso";
import type { AdminBackend } from "@/lib/backend/cloud-api/admin";
import type { OAuthProvider } from "@/lib/auth";
import type { AppTypeId } from "@/lib/apps/app-types";

export type { MemberRoleRef, OrgRole, OrgRoleCreate, OrgRolePatch, OrgRolesBackend } from "@/lib/backend/cloud-api/org-roles";
export type { ApprovalsBackend } from "@/lib/backend/cloud-api/approvals";
export type {
  AdminBackend,
  AdminMemberQuota,
  AdminOrg,
  AdminQuotaInput,
  AdminTeamCredits,
  AdminTeamRow,
  PlatformWhoami,
  ProviderPool,
  ProviderPoolCooldown,
  ProviderPoolKey,
  ProviderPoolKeyUsage,
  ProviderPoolUsageWindow,
  ProviderBackendSummary,
  ProviderTierRouteRef,
  ProviderUsageProbeSummary,
  SupportSessionGrant,
} from "@/lib/backend/cloud-api/admin";

export type BackendKind = "cloud_api";

export interface AuthUser {
  id: string;
  email?: string | null;
  /**
   * Canonical camelCase, set by `mapSession`. The Cloud API sends snake_case
   * `is_anonymous`; only the raw payload under `providerData` uses that name.
   */
  isAnonymous?: boolean;
  /** Provider profile fields (avatar_url, full_name, name, …) — the raw
   *  `user_metadata` block, renamed to match the camelCase convention. */
  userMetadata?: Record<string, unknown> | null;
  /** The untouched provider user, for anything not surfaced above. */
  providerData?: unknown;
  // NO index signature. It used to be `[key: string]: unknown`, which let
  // `user.is_anonymous` and `user.user_metadata` type-check while being
  // permanently undefined — mapSession emits neither. Every anonymous-user
  // guard in the app was silently dead as a result, so guests were pushed
  // through team bootstrap and hit a 403 they could only retry forever.
}

export interface AuthSession {
  user: AuthUser;
  accessToken?: string | null;
  refreshToken?: string | null;
  expiresAt?: number | null;
  providerData?: unknown;
}

export interface AuthClaimResult {
  actorId: string;
  teamId: string;
  actorType: string;
  displayName: string;
  refreshToken: string | null;
}

/**
 * An invite addressed to the signed-in user's verified email or phone, which
 * they have not yet accepted or declined. Distinct from the token path: the
 * server matched this to the user's own identity, so no link is involved.
 */
export interface PendingInvite {
  inviteId: string;
  teamId: string;
  teamName: string | null;
  teamRole: string | null;
  /** The name the inviter typed for this person. */
  displayName: string | null;
  invitedByDisplayName: string | null;
  inviteEmail: string | null;
  invitePhone: string | null;
  expiresAt: string | null;
  /** Which of the user's verified contacts the invite was matched on. */
  matchedVia: "email" | "phone" | null;
}

export type Unsubscribe = () => void;

/** One identity of the signed-in person — one per org (GET /v1/auth/identities). */
export interface MyIdentity {
  userId: string;
  orgId: string | null;
  orgName: string | null;
  orgLogo: string | null;
  adminType: number;
  /** The identity the current session belongs to. */
  isCurrent: boolean;
}

export type WecomAccountLinkStatus = {
  enabled: boolean;
  binding: { companyName: string | null; maskedMemberId: string; linkedAt: string } | null;
};

export type StepUpChallenge = { flowId: string; challengeId: string; maskedEmail: string };

export interface AuthBackend {
  getSession(): Promise<AuthSession | null>;
  onAuthStateChange(listener: (session: AuthSession | null) => void): Unsubscribe;
  sendOtp(email: string): Promise<void>;
  verifyOtp(email: string, code: string): Promise<AuthSession | null>;
  /** Send an SMS OTP to an E.164 phone number (e.g. +8613800138000). */
  sendPhoneOtp(phone: string): Promise<void>;
  /** Verify the SMS OTP and establish a session. */
  verifyPhoneOtp(phone: string, code: string): Promise<AuthSession | null>;
  /** Verify OTP and return a discriminated union for multi-account phone login. */
  verifyPhoneOtpResult(phone: string, code: string): Promise<import("@/lib/auth/auth-client").PhoneLoginResult>;
  /** Log in as a specific user when the phone is linked to multiple accounts. */
  loginWithPhoneUser(phone: string, code: string, userId: string): Promise<AuthSession | null>;
  signInWithOAuth(provider: OAuthProvider): Promise<AuthSession | null>;
  /** Email + password. Returns null when the response carries no session. */
  signInWithPassword(email: string, password: string): Promise<AuthSession | null>;
  signOut(): Promise<void>;
  /**
   * Set or replace the signed-in account's password. The current session is
   * the proof; the previous password is not sent.
   */
  updatePassword(password: string): Promise<void>;
  /** Current account only. The optional module is absent on older clients or backends. */
  wecomLink?: {
    status(): Promise<WecomAccountLinkStatus>;
    authorize(): Promise<{ url: string }>;
    sendUnlinkCode(): Promise<{ flowId: string; challengeId: string; maskedEmail: string }>;
    unlink(input: { flowId: string; challengeId: string; code: string }): Promise<void>;
  };
  /** Mailbox re-verification for sessions minted by WeCom sign-in. */
  stepUp?: {
    sendCode(): Promise<StepUpChallenge>;
    verify(input: { flowId: string; challengeId: string; code: string }): Promise<void>;
  };
  claimInvite(token: string): Promise<AuthClaimResult>;
  /** Invites matched to the signed-in user's verified email/phone. */
  listPendingInvites(): Promise<PendingInvite[]>;
  acceptPendingInvite(inviteId: string): Promise<AuthClaimResult>;
  declinePendingInvite(inviteId: string): Promise<void>;
  /** Attach an email identity to the current (anonymous) user. Triggers an OTP. */
  /** Install a session minted server-side (e.g. by activateTeam) from its
   *  refresh token, so the client adopts a fresh JWT (new org_id). */
  adoptSession(refreshToken: string): Promise<AuthSession | null>;
  /** The signed-in person's identities, one per org (login-time org picker). */
  listMyIdentities(): Promise<MyIdentity[]>;
  /** Become one of the caller's own identities: mints its session and adopts it. */
  switchIdentity(userId: string): Promise<AuthSession | null>;
  /** A one-time sign-in URL for `url` when it is on a partner web console this
   *  deployment hands sessions to (POST /v1/auth/web-handoff); null otherwise. */
  webHandoffUrl(url: string): Promise<string | null>;
  /** Redeem a one-time partner login handoff code (`POST /v1/auth/sso/handoff/redeem`). */
  redeemLoginHandoff?(code: string): Promise<AuthSession | null>;
  /** Device login (#2322): open a QR code another device of this account can
   *  scan (POST /v1/auth/device-login). */
  startDeviceLogin(): Promise<DeviceLoginTicket>;
  /** Where a device login stands (GET /v1/auth/device-login/:id). */
  getDeviceLogin(id: string): Promise<DeviceLoginState>;
  /** Approve (with the 2-digit number the scanning phone shows) or deny the
   *  device that scanned it. A wrong number denies the login: mismatch true. */
  decideDeviceLogin(id: string, approve: boolean, matchCode?: string): Promise<{ status: string; mismatch: boolean }>;
}

export interface DeviceLoginTicket {
  id: string;
  /** The QR payload, `teamclu://device-login?code=…`. */
  qr: string;
  expiresAt: string;
}

export type DeviceLoginStatus = "pending" | "claimed" | "approved" | "denied" | "consumed" | "expired";

export interface DeviceLoginState {
  status: DeviceLoginStatus;
  /** The phone that scanned it, e.g. "iPhone"; set once claimed. */
  deviceLabel: string | null;
  expiresAt: string;
}

export interface SessionListEntry {
  id: string;
  title: string;
  team_id: string;
  last_message_at: string | null;
  last_message_preview: string | null;
  mode: "solo" | "collab" | "control";
  idea_id: string | null;
  has_unread: boolean;
  /** Unread message named this actor in mention_actor_ids. */
  has_mention: boolean;
  /** How the session was created: 'user' | 'cron' | 'gateway'. */
  source?: string | null;
  /** For source='cron', the cron job id that created it. */
  cron_job_id?: string | null;
  /** App id when this is an app session. */
  app_id?: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SessionSyncRow {
  id: string;
  team_id: string;
  title?: string | null;
  mode?: string | null;
  primary_agent_id?: string | null;
  idea_id?: string | null;
  summary?: string | null;
  last_message_preview?: string | null;
  last_message_at?: string | null;
  created_by_actor_id?: string | null;
  source?: string | null;
  cron_job_id?: string | null;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
}

export type SessionListCursor =
  | string
  | {
      lastMessageAt: string | null;
      createdAt: string | null;
      id: string;
    };

export interface SessionListPage {
  rows: SessionListEntry[];
  nextCursor?: SessionListCursor | null;
}

export interface SessionCreateInput {
  id: string;
  teamId: string;
  createdByActorId: string;
  title: string;
  additionalActorIds: string[];
  ideaId?: string | null;
  appId?: string;
  /** Cloud workspace UUID for each agent participant (ADR-0005). */
  workspaceByActorId?: Record<string, string>;
}

export interface SessionParticipant {
  session_id: string;
  actor_id: string;
  role?: string | null;
  /** Agent's working state for this session (ADR-0005); null on member rows. */
  workspaceId?: string | null;
  model?: string | null;
  lastProcessedMessageId?: string | null;
}

export interface SessionDisplayRow {
  id: string;
  title: string | null;
}

export interface SessionDetailRow {
  app_id?: string | null;
  id: string;
  team_id: string;
  title: string;
  mode: string;
  idea_id: string | null;
  primary_agent_id: string | null;
  created_by_actor_id: string | null;
  summary: string | null;
  last_message_at: string | null;
  last_message_preview: string | null;
  acp_session_id: string | null;
  binding: string | null;
  source?: string | null;
  cron_job_id?: string | null;
  parent_session_id?: string | null;
  thread_root_message_id?: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** Set when archived; absent on older FC responses (treat as live). */
  archived_at?: string | null;
  /** Team library lookup; absent on servers without the setting. */
  knowledge_mode?: "auto" | "off";
}

export interface SessionsBackend {
  /**
   * `teamId` narrows the page to one team. The filter is applied server-side,
   * before LIMIT, so it stays correct under pagination — a client-side filter
   * over page 1 silently drops matches that live on page 2.
   *
   * Required here because this client has no team-less state: AuthGate holds
   * the startup skeleton until team bootstrap resolves and refuses to render
   * the app at all without a current team (AuthGate.tsx, `bootstrap ===
   * "ready"`).
   *
   * It is required on the wire too, as of the drop of the un-scoped fallback
   * (list_current_actor_sessions_all_teams): without a team the query cannot
   * use an index and degraded linearly with the caller's history — 4.5s at 6k
   * sessions, a statement-timeout 500 past ~13k. Omitting it is now a 400.
   */
  listCurrentActorSessions(args: {
    limit: number;
    cursor: SessionListCursor | null;
    teamId: string;
    kind?: "all" | "regular" | "cron";
  }): Promise<SessionListPage>;
  /**
   * Desktop session-list v2. `kind` is required and mutually exclusive
   * (regular / channel / app / cron). Hits GET /v2/sessions.
   */
  listCurrentActorSessionsV2(args: {
    limit: number;
    cursor: SessionListCursor | null;
    teamId: string;
    kind: "regular" | "channel" | "app" | "cron";
  }): Promise<SessionListPage>;
  markCurrentActorSessionViewed(sessionId: string, lastReadMessageId?: string | null): Promise<void>;
  createSessionShell(input: SessionCreateInput): Promise<{
    sessionId: string;
    participantWorkspaces?: Record<string, { workspaceId: string; workspacePath: string | null }>;
  }>;
  addParticipants(sessionId: string, actorIds: string[]): Promise<void>;
  updateSessionTitle(
    sessionId: string,
    title: string,
    options?: { lock?: boolean },
  ): Promise<boolean>;
  /**
   * `archivedAt` stamps the archive. `null` clears it — the same field the
   * chat list filters on (`archived_at is null`).
   */
  archiveSession(sessionId: string, archivedAt: string | null): Promise<void>;
  /** Whether agents in this session look things up in the team library. */
  setSessionKnowledgeMode(sessionId: string, mode: "auto" | "off"): Promise<void>;
  /**
   * Link an existing session to an app (`POST /v1/sessions/:id/app`). Linking
   * to the app it already has is a no-op; another app is a 409. It only links:
   * seating the agent on the checkout is `openAppSession` (#1885).
   */
  linkApp(sessionId: string, appId: string): Promise<void>;
  getSessionParticipants(sessionId: string): Promise<SessionParticipant[]>;
  getSession(sessionId: string, teamId?: string | null): Promise<SessionDetailRow | null>;
  joinSession(sessionId: string): Promise<SessionDetailRow>;
  listSessionsForTeamSince(teamId: string, updatedAfter: string): Promise<SessionSyncRow[]>;
  listSessionDisplayRows(teamId: string, sessionIds: string[]): Promise<SessionDisplayRow[]>;
  createThread(
    parentSessionId: string,
    rootMessageId: string,
  ): Promise<SessionDetailRow>;
  listThreadSummaries(parentSessionId: string): Promise<
    Array<{
      threadSessionId: string;
      rootMessageId: string;
      messageCount: number;
      lastMessageAt: string | null;
      participantCount: number;
    }>
  >;
}

export interface OutgoingMessageInput {
  id?: string;
  teamId: string;
  sessionId: string;
  senderActorId: string;
  content: string;
  kind?: string;
  metadata?: Record<string, unknown> | null;
  turnId?: string | null;
  replyToMessageId?: string | null;
  attachments?: AttachmentRef[];
  createdAt?: string;
  model?: string | null;
  mentionActorIds?: string[];
}

export interface MessageHistoryRow {
  id: string;
  team_id: string;
  session_id: string;
  turn_id: string | null;
  sender_actor_id: string | null;
  reply_to_message_id: string | null;
  kind: string;
  content: string;
  metadata: Record<string, unknown> | null;
  model?: string | null;
  mentions?: string[] | null;
  parts?: unknown[] | null;
  attachments?: AttachmentRef[] | null;
  created_at: string;
  updated_at: string | null;
}

export interface MessageSyncRow {
  id: string;
  team_id: string;
  session_id: string;
  turn_id?: string | null;
  sender_actor_id?: string | null;
  reply_to_message_id?: string | null;
  kind: string;
  content: string;
  metadata?: unknown | null;
  model?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * One page of history, walking backward from the newest message.
 *
 * `rows` is oldest-first (what the transcript renders); `nextCursor` reaches the
 * page immediately OLDER than this one, and is null once the session's start is
 * reached. GET /v1/sessions/:id/messages used to return the entire history in
 * one response — 6k messages measured 6.1s / 3.7MB and 40k timed out into a 500.
 */
export interface MessageHistoryPage {
  rows: MessageHistoryRow[];
  nextCursor: string | null;
}

export interface MessagesBackend {
  insertOutgoingMessage(input: OutgoingMessageInput): Promise<MessageHistoryRow>;
  listMessages(
    sessionId: string,
    opts?: { limit?: number; cursor?: string | null },
  ): Promise<MessageHistoryPage>;
  updateMessageContent(messageId: string, content: string): Promise<void>;
  listMessagesForSessionSince(sessionId: string, updatedAfter?: string | null): Promise<MessageSyncRow[]>;
}

export interface AgentDefaultRow {
  id: string;
  agent_types: string[] | null;
  default_agent_type: string | null;
}

export interface RuntimeBackend {
  listAgentDefaults(agentActorIds: string[]): Promise<AgentDefaultRow[]>;
}

export interface AttachmentUploadProgress {
  loaded: number;
  total: number;
  /** 0–100 integer percentage when total is known. */
  percent?: number;
}

export interface AttachmentUploadInput {
  file: File;
  teamId: string;
  sessionId: string;
  signal?: AbortSignal;
  /** Inactivity/request timeout in milliseconds. */
  timeoutMs?: number;
  onProgress?: (progress: AttachmentUploadProgress) => void;
}

export interface AttachmentRef {
  attachmentId: string;
  fileName: string;
  signedUrl: string;
  mimeType: string;
  size: number;
}

export interface AttachmentsBackend {
  uploadAttachment(input: AttachmentUploadInput): Promise<AttachmentRef>;
  /** Authenticated download from team attachments storage (`bucket_path`). */
  downloadByStoragePath(storagePath: string): Promise<{ bytes: Uint8Array; contentType: string }>;
}

export interface DirectoryMemberActor {
  id: string;
  team_id?: string;
}

export interface CurrentTeamMemberSummary {
  id: string;
  displayName: string;
  /** Org role assignments — source of truth for permission UI. */
  roles?: MemberRoleRef[];
  /** Transitional derived highest privilege among `roles`. Prefer `roles`. */
  role: string | null;
  joinedAt: string | null;
}

export interface DirectoryBackend {
  resolveCurrentMemberActor(teamId: string, userId: string): Promise<DirectoryMemberActor | null>;
  resolveFirstMemberActorForUser(userId: string): Promise<DirectoryMemberActor | null>;
  getCurrentTeamMember(teamId: string, userId: string): Promise<CurrentTeamMemberSummary | null>;
}

export interface TeamSummary {
  id: string;
  name: string;
  slug?: string | null;
  created_at?: string | null;
  visibility?: "public" | "private";
}

export interface MembershipTeam {
  id: string;
  name: string;
  slug?: string | null;
  orgId?: string | null;
  orgName?: string | null;
  visibility?: "public" | "private";
  /**
   * `false` marks a PUBLIC team in the caller's own org that they can join
   * self-service (via `joinTeam`) but are not yet a member of. Absent or
   * `true` means the caller is already an actor in the team.
   */
  isMember?: boolean;
  /** Same value as `id`; kept for callers that read it explicitly. */
  teamId?: string | null;
  /*
   * The next three exist because a team's name is not unique. Every team an org
   * creates is named after the org, so a picker can legitimately show several
   * rows with identical text; these are what a human recognises them apart by.
   * All null on an empty-org row, which has no team behind it.
   */
  /** ISO timestamp the team was created. */
  createdAt?: string | null;
  /** Number of member actors (agents excluded). */
  memberCount?: number | null;
  /** Display name of the team's owner. */
  ownerName?: string | null;
  /**
   * True when the team sits in the signed-in identity's home org (FC's
   * `homeOrgId`). The list itself spans every identity sharing the caller's
   * phone, so the login chooser narrows to these rows to honour the account
   * the user just picked. Absent on every row when the server could not say
   * (or the home org is the shared tenant) — then nothing is narrowed.
   */
  inHomeOrg?: boolean;
}

export interface TeamInviteResult {
  token: string;
  inviteUrl?: string | null;
  deeplink?: string | null;
  expiresAt?: string | null;
  actorId?: string | null;
}

type TeamInviteBaseInput = {
  teamId: string;
  displayName?: string | null;
  ttlSeconds?: number | null;
  targetActorId?: string | null;
};

/**
 * Optional invitee contact, member invites only. When supplied, the invitee can
 * discover and accept the invite after signing in (`listPendingInvites`) instead
 * of needing the token delivered out-of-band. Agent invites are claimed by a
 * daemon that provisions its own identity, so there is nobody to match.
 */
type TeamInviteContactInput = {
  inviteEmail?: string | null;
  invitePhone?: string | null;
};

export type TeamInviteInput =
  | (TeamInviteBaseInput & TeamInviteContactInput & {
      kind: "member";
      actorType?: "member";
      teamRole: "owner" | "admin" | "member";
      agentKind?: null;
    })
  | (TeamInviteBaseInput & TeamInviteContactInput & {
      actorType: "member";
      kind?: "member";
      teamRole: "owner" | "admin" | "member";
      agentKind?: null;
    })
  | (TeamInviteBaseInput & {
      kind: "agent";
      actorType?: "agent";
      agentKind: string;
      teamRole?: null;
    })
  | (TeamInviteBaseInput & {
      actorType: "agent";
      kind?: "agent";
      agentKind: string;
      teamRole?: null;
    });


// ── Team credits (AI gateway) ───────────────────────────────────────────────
// Replaces the LiteLLM usage shape. The headline number is CREDITS, not a
// currency amount: credits are our own pricing unit and are not anchored to
// upstream cost, so a dollar figure here would be a different thing entirely.

export type CreditUsageRange = "day" | "week" | "month" | "year";

interface CreditUsageSummary {
  credits: number;
  inputTokens: number;
  /**
   * Subset of inputTokens that hit the upstream prompt cache. Recorded for
   * margin analysis and NOT billed differently — the tier price is what the
   * customer pays. Surfaced so support can explain a cost, never as a discount.
   */
  cachedInputTokens: number;
  outputTokens: number;
  requests: number;
}

interface CreditUsageByModel extends CreditUsageSummary {
  /** The public tier (`default` / `pro` / `max`), never the upstream model. */
  publicModelId: string;
}

interface CreditUsageByActor extends CreditUsageSummary {
  /**
   * Attributed actor for the leaderboard. Agent usage is rolled up to
   * `agents.owner_member_id` (the human owner); member usage stays on the
   * member. null = the unattributed bucket; render a localized label, never a
   * raw id.
   */
  actorId: string | null;
  displayName: string | null;
}

export interface CreditUsageReport {
  range: CreditUsageRange;
  startUtc: string;
  endUtc: string;
  summary: CreditUsageSummary;
  byModel: CreditUsageByModel[];
  byActor: CreditUsageByActor[];
}

export interface TeamCredits {
  teamId: string;
  balanceCredits: number;
  usedCredits: number;
  period: { range: string; startUtc: string; endUtc: string };
  /** True when the wallet is below the low-balance threshold. */
  lowBalance?: boolean;
  lowBalanceThresholdCredits?: number | null;
}

export interface CreditLedgerEntry {
  id: string;
  kind: "top_up" | "grant" | "adjustment" | "refund";
  /** Signed: refunds are negative. */
  amountCredits: number;
  note: string | null;
  createdAt: string;
}

/** One buyable credit package, resolved server-side from the deployment's
 *  Stripe Price allowlist. Never hardcoded here: a price baked into a shipped
 *  client is wrong the day it changes and cannot be corrected without a
 *  release. */
export interface CreditPackage {
  priceId: string;
  /** Credits granted on purchase. */
  credits: number;
  /** MINOR currency units (cents, 分) — Stripe's own unit, unconverted. */
  unitAmount: number | null;
  currency: string;
  name: string;
}

export interface TeamQuotas {
  /** Team-level, not per-member: mixed periods make "used this period" incomparable. */
  period: "week" | "month";
  /** null = unlimited. */
  defaultLimitCredits: number | null;
  lowBalanceCredits: number | null;
  members: Array<{ actorId: string; limitCredits: number | null }>;
}

export type TeamJoinLinkTtl = "7d" | "30d" | "never";

export interface TeamJoinLink {
  token: string;
  url: string;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  status: string;
  createdAt: string;
}

export interface TeamJoinLinkInput {
  ttl: TeamJoinLinkTtl;
  maxUses: number | null;
  rotate: boolean;
}

export interface TeamsBackend {
  listCurrentUserTeams(args?: { limit?: number }): Promise<TeamSummary[]>;
  getTeam(teamId: string): Promise<TeamSummary | null>;
  createTeam(input: { name?: string | null; slug?: string | null; displayName?: string | null }): Promise<TeamSummary>;
  /**
   * Login onboarding. Resolves the caller's org — minting one named after them
   * when they have none — and returns that org's public default team, creating
   * it on first use. One transaction, server side.
   *
   * Throws 403 `registration_disabled` when the deployment has self-registration
   * turned off and the caller has no org yet.
   */
  bootstrapTeam(input?: {
    displayName?: string | null;
    /** First-run name for the org AND its default team. Null = derive server-side. */
    teamName?: string | null;
  }): Promise<TeamSummary>;
  renameTeam(teamId: string, name: string): Promise<TeamSummary>;
  /**
   * Graduate the caller out of the shared DEFAULT_ORG into their own org:
   * create the org (name + contact), reparent + rename their default-org team.
   * See docs/specs/2026-06-17-teamclu-phone-login-and-tenancy.md §8.
   */
  upgradeAccount(input: { teamId: string; orgName: string; contact?: string | null }): Promise<{ orgId: string; teamId: string; teamName: string }>;
  createTeamInvite(input: TeamInviteInput): Promise<TeamInviteResult>;
  getTeamJoinLink(teamId: string): Promise<TeamJoinLink>;
  putTeamJoinLink(teamId: string, input: TeamJoinLinkInput): Promise<TeamJoinLink>;
  revokeTeamJoinLink(teamId: string): Promise<void>;
  removeTeamActor(teamId: string, actorId: string): Promise<void>;
  listAllMyTeams(): Promise<MembershipTeam[]>;
  /**
   * Self-service join of a PUBLIC team in the caller's own org (offered in the
   * post-login picker alongside the caller's own teams). Idempotent, and
   * refused server-side for a team in another org.
   */
  joinTeam(teamId: string): Promise<TeamSummary>;
  /** Toggle a team's visibility (public | private) via PATCH /v1/teams/:id. */
  setTeamVisibility(teamId: string, visibility: "public" | "private"): Promise<TeamSummary>;
  activateTeam(teamId: string): Promise<{ actorId: string | null; teamId: string; refreshToken: string }>;

  // Team credits. Balance and usage are readable by any member — an exhausted
  // wallet stops their work, so they must be able to see why. The ledger and
  // every mutation are owner-only and 403 otherwise.
  getTeamCredits(teamId: string): Promise<TeamCredits>;
  getCreditUsage(teamId: string, opts?: { range?: CreditUsageRange; date?: string }): Promise<CreditUsageReport>;
  getCreditLedger(teamId: string, opts?: { limit?: number }): Promise<{ items: CreditLedgerEntry[] }>;
  topUpCredits(teamId: string, input: { amountCredits: number; idempotencyKey: string; kind?: string; note?: string | null }): Promise<{ applied: boolean; balanceCredits: number }>;
  /** Empty when the deployment has no Stripe configured — render "top-up
   *  unavailable", not an error. */
  listCreditPackages(teamId: string): Promise<{ items: CreditPackage[] }>;
  /** Owner-only. Returns a hosted Checkout URL to open in the SYSTEM browser
   *  (the embedded webview breaks 3DS and wallets, and hides the address bar
   *  on a payment page). */
  createCreditCheckoutSession(teamId: string, input: { priceId: string }): Promise<{ sessionId: string; url: string }>;
  getMemberQuotas(teamId: string): Promise<TeamQuotas>;
  setMemberQuotas(teamId: string, input: Partial<TeamQuotas>): Promise<{ ok: boolean }>;
}

export interface IdeaRow {
  id: string;
  team_id: string;
  title: string;
  body?: string | null;
  description?: string | null;
  workspace_id?: string | null;
  status?: string | null;
  created_by_actor_id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  archived_at?: string | null;
  archived?: boolean | null;
  sort_order?: number | null;
}

export interface IdeaActivityRow {
  id: string;
  actor_id: string;
  activity_type: string;
  content?: string | null;
  /** `status_change` rows carry `from_status` / `to_status` here. */
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

interface IdeaActorSummary {
  id: string;
  display_name: string | null;
  actor_type?: string | null;
}

export interface IdeaDetailRow extends IdeaRow {
  description?: string | null;
  workspace_id?: string | null;
  activities?: IdeaActivityRow[];
  actors?: IdeaActorSummary[];
}

export type IdeaSortOrderUpdateInput = {
  ideaId: string;
  sortOrder: number | null;
  title?: never;
  body?: never;
  description?: never;
  status?: never;
  workspaceId?: never;
};

export type IdeaFullUpdateInput = {
  ideaId: string;
  title: string;
  body?: string | null;
  description?: string | null;
  status: string | null;
  workspaceId: string | null;
  sortOrder?: never;
};

export interface IdeasBackend {
  listIdeas(teamId: string): Promise<IdeaRow[]>;
  getIdeaDetail(ideaId: string): Promise<IdeaDetailRow | null>;
  createIdea(input: { teamId: string; title: string; body?: string | null; workspaceId?: string | null }): Promise<IdeaRow>;
  updateIdea(input: IdeaSortOrderUpdateInput | IdeaFullUpdateInput): Promise<void>;
  /** `archived: false` restores an archived idea — the undo path. */
  archiveIdea(ideaId: string, archived?: boolean): Promise<void>;
  createIdeaActivity(input: {
    ideaId: string;
    actorId?: string | null;
    eventType?: string;
    activityType?: string;
    content?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<void>;
}

// Latest reported version of each client (device) backing an actor. Only carried
// on the single-actor detail fetch (GET /v1/actors/:id), never on the directory
// list — used by the actor profile dialog for ops/support debugging.
export interface ClientVersionEntry {
  clientType: string;
  version: string;
  deviceId: string;
  build: string | null;
  lastReportedAt: string;
}

export interface ActorDirectoryEntry {
  id: string;
  team_id: string;
  display_name: string | null;
  actor_type: string | null;
  avatar_url?: string | null;
  user_id?: string | null;
  last_active_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  member_status?: string | null;
  agent_status?: string | null;
  /** Org role assignments. Empty for agents/external. Prefer over `team_role`. */
  roles?: MemberRoleRef[];
  /** Transitional derived highest privilege among `roles`. Prefer `roles`. */
  team_role?: string | null;
  agent_types?: string[] | null;
  default_agent_type?: string | null;
  default_workspace_id?: string | null;
  visibility?: string | null;
  /** Agent owner member actor id — null for members/external. */
  agent_owner_member_id?: string | null;
  // Member contact — null for agents/external and anonymous members.
  email?: string | null;
  phone?: string | null;
  /**
   * External actors only (`actor_type === 'external'`): the gateway the contact
   * reached us through — `wecom` | `wechat` | `feishu` | `discord` | `kook` |
   * `seatalk` | `email` — and their id inside it. Null for members and agents.
   */
  source?: string | null;
  source_id?: string | null;
  // Per-device client versions — only populated by the single-actor detail fetch.
  client_versions?: ClientVersionEntry[] | null;
}

export interface ConnectedAgentRow extends ActorDirectoryEntry {
  agent_id?: string | null;
  agent_types?: string[] | null;
  default_agent_type?: string | null;
  permission_level?: string | null;
  visibility?: string | null;
  is_owner?: boolean | null;
  /** The caller may edit who can use this agent (owner, its managers, team owner/admin). */
  can_manage?: boolean | null;
}

export type AgentAccessLevel = "prompt" | "admin";

/** `GET /v1/agents/:id/access-policy` — readable by the agent's managers only. */
export interface AgentAccessPolicy {
  agentId: string;
  visibility: "personal" | "team";
  mode: "everyone" | "restricted";
  owner: { actorId: string; displayName: string | null };
  members: Array<{ actorId: string; displayName: string | null; level: AgentAccessLevel }>;
  roles: Array<{ roleId: string; code: string; name: string; status: string; level: AgentAccessLevel }>;
  canEdit: boolean;
}

/** `PUT /v1/agents/:id/access-policy` — replaces the whole grant set. */
export interface AgentAccessPolicyUpdate {
  mode: "everyone" | "restricted";
  members: Array<{ actorId: string; level: AgentAccessLevel }>;
  roles: Array<{ roleId: string; level: AgentAccessLevel }>;
}

export interface TeamMemberOptionBackendRow {
  id: string;
  displayName: string;
  roles?: MemberRoleRef[];
  role: string | null;
}

export interface ActorsBackend {
  listActorDirectory(teamId: string): Promise<ActorDirectoryEntry[]>;
  listActorDirectoryByIds(actorIds: string[]): Promise<ActorDirectoryEntry[]>;
  getActorDirectoryEntry(actorId: string): Promise<ActorDirectoryEntry | null>;
  getDaemonAgentDirectoryEntry(teamId: string, agentId: string): Promise<ActorDirectoryEntry | null>;
  listConnectedAgents(teamId: string): Promise<ConnectedAgentRow[]>;
  /**
   * Mint a one-call grant for managing `agentId`. Team-scoped: authorization
   * resolves the target through the caller's membership in `teamId`, which is
   * the only lookup that can see a personal Agent reached through an explicit
   * access grant. `nonce` is the RPC request id the grant may be spent on.
   */
  createAgentManagementGrant(
    agentId: string,
    teamId: string,
    scopes: string[],
  ): Promise<{
    grant: string;
    expiresAt: string;
    nonce: string;
    requesterActorId: string;
    targetAgentId: string;
    scopes: string[];
  }>;
  /**
   * This machine's agent in this team, if the caller already owns one. Read-only:
   * the desktop asks this first so it only interrupts the user for a name when
   * the machine is genuinely new to the team.
   */
  findAgentForDevice(input: {
    teamId: string;
    deviceId: string;
  }): Promise<{ agentId: string | null; displayName: string | null }>;
  /**
   * Stamp `deviceId` onto an agent this machine's daemon is already running,
   * when that row was created before device-scoped binding and still has no
   * device id. Nulls mean the row was not eligible — do not create a second
   * agent from this call.
   */
  adoptLegacyAgentDevice(input: {
    teamId: string;
    deviceId: string;
    agentId: string;
  }): Promise<{ agentId: string | null; displayName: string | null }>;
  /**
   * The agent actor bound to this machine in this team — created if absent —
   * plus a one-shot invite for the local daemon to claim. Idempotent per
   * (team, deviceId): calling it twice re-binds the same actor instead of
   * stacking up duplicates, which is what lets login provision an agent with no
   * user interaction. An agent on this device owned by another account counts as
   * absent, so a shared machine gets one agent per account.
   *
   * `displayName` applies to creation only — a rebind never renames.
   */
  ensureAgentForDevice(input: {
    teamId: string;
    deviceId: string;
    displayName: string;
  }): Promise<{ agentId: string; token: string; expiresAt: string | null; created: boolean }>;
  updateOwnedAgentProfile(input: {
    agentId: string;
    displayName?: string | null;
    visibility?: string | null;
  }): Promise<void>;
  /** Rename / re-avatar the calling user's own member actor. The server resolves
   * the actor from the bearer token; `actorId` must be the caller's own actor. */
  updateCurrentActorProfile(input: {
    actorId: string;
    displayName: string;
    avatarUrl?: string | null;
  }): Promise<ActorDirectoryEntry>;
  /** Store an avatar image for the calling user's own member actor and return
   * its public URL. Storage only accepts it under that actor's id, and it is not
   * shown anywhere until `updateCurrentActorProfile` saves the URL. */
  uploadCurrentActorAvatar(input: {
    actorId: string;
    image: Blob;
  }): Promise<string>;
  updateAgentDefaults(input: {
    agentId: string;
    agentTypes?: string[] | null;
    agentKind?: string | null;
    defaultAgentType?: string | null;
    defaultWorkspaceId?: string | null;
  }): Promise<void>;
  getAgentAccessPolicy(agentId: string): Promise<AgentAccessPolicy>;
  setAgentAccessPolicy(agentId: string, update: AgentAccessPolicyUpdate): Promise<AgentAccessPolicy>;
  listTeamMembersForAccess(teamId: string): Promise<TeamMemberOptionBackendRow[]>;
  /** Members and agents of the team, for the app access picker. */
  listTeamActorsForAppAccess(teamId: string): Promise<AppAccessCandidate[]>;
  makeAgentPersonal(agentActorId: string): Promise<void>;
  /** Returns the calling member's default agent id for a team (null if unset). */
  getMemberDefaultAgent(teamId: string): Promise<string | null>;
  /** Sets (agentId) or clears (null) the calling member's default agent. Returns the new value. */
  setMemberDefaultAgent(teamId: string, agentId: string | null): Promise<string | null>;
  /** Returns the team-wide default agent id (null if unset). Requires owner/admin. */
  getTeamDefaultAgent(teamId: string): Promise<string | null>;
  /** Sets (agentId) or clears (null) the team-wide default agent. Returns the new value. Requires owner/admin. */
  setTeamDefaultAgent(teamId: string, agentId: string | null): Promise<string | null>;
  /** Returns the effective default agent for the calling member (member override → team default → null). */
  getEffectiveDefaultAgent(teamId: string): Promise<string | null>;
}

export interface SessionMemberCandidate extends ActorDirectoryEntry {
  is_present: boolean;
}

/** Seated actor labels from `GET /v1/sessions/:id/roster` (bypasses actor_directory). */
export type SessionRosterEntry = {
  actorId: string;
  displayName: string | null;
  kind: string | null;
  isSelf: boolean;
};

export interface SessionMembersBackend {
  /** `fresh` skips the short-lived shared read; use it when the roster is known to have changed. */
  listParticipants(sessionId: string, options?: { fresh?: boolean }): Promise<ActorDirectoryEntry[]>;
  /**
   * Display names for seated actors, read from `actors` (not `actor_directory`).
   * Use this to label personal agents that directory visibility hides from non-owners.
   */
  listRoster(sessionId: string): Promise<SessionRosterEntry[]>;
  /** Drop the shared roster read for a session whose participants changed elsewhere. */
  forgetParticipants?(sessionId: string): void;
  listSessionIdsForActor(actorId: string): Promise<string[]>;
  listCandidateActors(teamId: string, presentActorIds: string[]): Promise<SessionMemberCandidate[]>;
  addParticipant(sessionId: string, actorId: string): Promise<void>;
  /**
   * Move an agent's seat to another workspace (`session_participants.workspace_id`) —
   * the folder the file tree and runtime-start resolve for that agent.
   */
  setParticipantWorkspace(sessionId: string, actorId: string, workspaceId: string): Promise<void>;
  removeParticipant(sessionId: string, actorId: string): Promise<void>;
}

export interface ShortcutRow {
  id: string;
  scope: string;
  label: string;
  owner_member_id?: string | null;
  team_id?: string | null;
  parent_id?: string | null;
  icon?: string | null;
  order: number;
  node_type: string;
  target: string;
  created_at?: string | null;
  updated_at?: string | null;
  sort_order?: number | null;
}

export interface ShortcutCreateArgs {
  p_scope: string;
  p_label: string;
  p_node_type: string;
  p_team_id?: string | null;
  p_parent_id?: string | null;
  p_icon?: string | null;
  p_order?: number;
  p_target?: string;
}

export interface ShortcutsBackend {
  listShortcuts(scope: string, teamId?: string): Promise<ShortcutRow[]>;
  createShortcut(input: ShortcutCreateArgs): Promise<{ id: string }>;
  updateShortcut(id: string, patch: Record<string, unknown>): Promise<void>;
  deleteShortcut(id: string): Promise<void>;
  batchMove(input: { ids?: string[]; targetScope?: string; moves?: Record<string, unknown>[]; [key: string]: unknown }): Promise<unknown>;
}

export interface NotificationPrefs {
  user_id?: string;
  enabled: boolean;
  dnd_start_min?: number | null;
  dnd_end_min?: number | null;
  dnd_tz?: string | null;
  updated_at?: string | null;
}

export interface NotificationsBackend {
  loadPreferences(userId: string): Promise<NotificationPrefs | null>;
  savePreferences(input: NotificationPrefs): Promise<void>;
  setSessionMuted(input: { sessionId: string; userId: string; muted: boolean }): Promise<void>;
  listMutedSessionIds(userId: string): Promise<string[]>;
}

/** A single LLM model entry ({id, name}). */
interface TeamLlmModel {
  id: string;
  name: string;
}

/**
 * Per-team LLM config block from `GET /v1/teams/:id/workspace-config`'s `llm`
 * field. The cloud is the source of truth, and `models` is the team's stored
 * (authoritative) model list.
 */
export interface TeamLlmConfig {
  enabled: boolean;
  baseUrl: string | null;
  models: TeamLlmModel[];
}

/** Body for `PUT /v1/teams/:id/llm-config`. */
export interface TeamLlmConfigInput {
  enabled: boolean;
  baseUrl: string | null;
  models: TeamLlmModel[];
}

export interface TeamWorkspaceConfigBackend {
  /** Read the per-team LLM config block from the cloud workspace-config. */
  loadLlmConfig(teamId: string): Promise<TeamLlmConfig | null>;
  /** Persist the per-team LLM config to the cloud; returns the saved config. */
  saveLlmConfig(teamId: string, input: TeamLlmConfigInput): Promise<TeamLlmConfigInput>;
}

export interface DaemonWorkspaceBackendRow {
  id: string;
  team_id: string;
  agent_id: string | null;
  created_by_member_id: string | null;
  name: string;
  path: string | null;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkspacesBackend {
  /**
   * `agentId` and `archived` are missing from a Cloud API that predates them;
   * read missing as unknown, not as "no agent" or "not archived".
   */
  listWorkspacesByIds(teamId: string, workspaceIds: string[]): Promise<Array<{
    id: string;
    name: string | null;
    path: string | null;
    agentId?: string | null;
    archived?: boolean;
  }>>;
  listDaemonWorkspaces(teamId: string, agentId?: string | null): Promise<DaemonWorkspaceBackendRow[]>;
  createDaemonWorkspace(input: {
    /** Upsert an existing row instead of inserting a new one. An app is created
     *  with a workspace row of its own, which the desktop fills in with the
     *  local path once the daemon reports where the checkout landed. */
     id?: string;
    teamId: string;
    agentId: string;
    createdByMemberId: string | null;
    name: string;
    path: string;
  }): Promise<DaemonWorkspaceBackendRow>;
  updateDaemonWorkspace(input: {
    workspaceId: string;
    name: string;
    path: string;
    archived: boolean;
  }): Promise<DaemonWorkspaceBackendRow>;
}

export type AppBuildKind = "node" | "python" | "go" | "php" | "java" | "container";

export interface AppBuildSpec {
  kind: AppBuildKind;
  output: string;
  command?: string;
  dockerfile?: string;
  context?: string;
}

/** Explicit startup fields for code apps; container apps use their image. */
export interface AppStartSpec {
  fcRuntime?: string;
  command?: string[];
  args?: string[];
  /** Optional in a declaration; defaults to 9000. Always set once resolved. */
  port?: number;
  layers?: string[];
  healthCheckPath?: string;
  /** 保持在线: one instance kept running (FC minimum instances 1). Omitted = off. */
  alwaysOn?: boolean;
}

/** The daemon's check of a build artifact, as the last successful deploy left it. */
export interface ArtifactVerification {
  status: string;
  unknownFiles: string[];
  revision: string;
  target?: string;
  hostOs?: string;
  hostArch?: string;
}

export interface AppDeployDeclaration {
  build: AppBuildSpec;
  start: AppStartSpec;
}

export type AppAuthMode = "none" | "platform" | "third";

/** The caller's relationship to an app: created it, was granted access, or it is a team app. */
export type AppRelationship = "owner" | "invited" | "team";

/** Who may pass an app's login wall. Only read when `authMode` is `platform`. */
export type AppAuthAudience = "any" | "org";

/** Baseline for WHICH paths sit behind the wall, when no rule matches. */
export type AppAuthScope = "all" | "paths";

/**
 * One exception to `authScope`. Matching is by case-insensitive path PREFIX
 * (`/admin` covers `/admin` and `/admin/...`, never `/administrator`), and the
 * LONGEST matching prefix decides — so the list reads the same in any order.
 */
export interface AppAuthRule {
  path: string;
  auth: "required" | "public";
  /**
   * Role codes that may access this path when `auth: "required"`.
   * Empty or omitted = any authenticated user. Ignored when `auth: "public"`.
   * Prefer this over `audience`; new writes should emit `roles` only.
   */
  roles?: string[];
  /**
   * Legacy who-satisfies-login filter. Only meaningful with `auth: "required"`.
   *
   * `undefined` means "use the app's own `authAudience`", and is NOT the same
   * as `"org"`. Every rule saved before this field existed is undefined, so
   * treating absence as `org` would tighten a live wall on every app currently
   * set to "any signed-in user". New writes should emit `roles` instead.
   */
  audience?: AppAuthAudience;
}

/**
 * One environment variable of a deployed app.
 *
 * `value` is `null` for a secret — for everyone, including whoever set it.
 * That is the whole distinction: a plain value is readable and editable because
 * the operator said it is not a secret, and a secret is write-only because they
 * said it is. Null here never means "empty string".
 */
export interface AppEnvVar {
  key: string;
  isSecret: boolean;
  value: string | null;
  updatedAt: string;
}

/** The env list, with what this caller may do to it. */
export interface AppEnvList {
  items: AppEnvVar[];
  /** `admin` on the app. Carried here so the client needs no second request. */
  canWrite: boolean;
}

/** How a scheduled task's last attempt ended. */
export type AppCronRunStatus = "success" | "failed" | "timeout";

/**
 * A cloud-side scheduled task: at the scheduled minute, one HTTP request to
 * this app's own public URL.
 *
 * Not the desktop's cron. That one runs agent turns against a workspace
 * directory and needs the machine awake; this runs in the cloud whether or not
 * anyone is logged in.
 */
export interface AppCronJob {
  id: string;
  appId: string;
  name: string;
  enabled: boolean;
  /** Five cron fields: minute hour day-of-month month day-of-week. */
  schedule: string;
  /** IANA zone the expression is read in. */
  timezone: string;
  method: string;
  /** Path on the app's own URL. The host is resolved server-side at fire time. */
  path: string;
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number;
  lastRunAt: string | null;
  /** Null means never again: disabled, or an expression no date satisfies. */
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Fields of a task. On create `name` and `schedule` are required. */
export interface AppCronJobInput {
  name?: string;
  enabled?: boolean;
  schedule?: string;
  timezone?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string | null;
  timeoutMs?: number;
}

/** One execution, as the history lists it. */
export interface AppCronRun {
  id: string;
  jobId: string;
  startedAt: string;
  finishedAt: string | null;
  status: AppCronRunStatus;
  responseStatus: number | null;
  durationMs: number | null;
  error: string | null;
}

/** What a single run did, as "run now" answers it. */
export interface AppCronRunOutcome {
  jobId: string;
  status: AppCronRunStatus;
  responseStatus: number | null;
  error: string | null;
}

/** Everything about an app's login wall that a single PATCH may change. */
export interface AppAuthPatch {
  authMode?: AppAuthMode;
  authAudience?: AppAuthAudience;
  authScope?: AppAuthScope;
  /** Sent WITH `authScope` whenever either changes: the server validates the
   *  pair, and rejects `paths` with nothing marked `required`. */
  authRules?: AppAuthRule[];
}

/** A DNS record the domain's owner has to publish. */
export interface AppDnsRecord {
  type: "CNAME" | "TXT";
  name: string;
  value: string;
}

export interface AppCustomDomain {
  domain: string | null;
  verified: boolean;
  verifiedAt: string | null;
  /** Empty when no domain is bound. Returned on every response so the client
   *  never reconstructs the token embedded in the TXT value. */
  dns: AppDnsRecord[];
}

/**
 * Outcome of asking the server to check the DNS proof.
 *
 * `pending` is its own case rather than an error: DNS propagation is the usual
 * reason a check fails, it is retryable, and showing it as a failure would tell
 * the user something is broken when nothing is.
 */
export type VerifyAppDomainResult =
  | { status: "verified"; domain: AppCustomDomain }
  | { status: "pending"; message: string }
  | { status: "not_found" };

export interface AppUndeployOperation {
  id: string; appId: string; status: 'pending' | 'running' | 'failed' | 'succeeded';
  startedAt: string; updatedAt: string; error: string | null;
  steps: Partial<Record<'httpTrigger' | 'originDomain' | 'function' | 'artifact' | 'oauthClient', { status: 'succeeded' | 'failed' | 'skipped'; error?: string }>>;
}
export interface AppUndeployResult { app: AppRow; operation: AppUndeployOperation }

export type AppSummary = Pick<AppRow, "id" | "teamId" | "name" | "slug" | "type" | "createdAt" | "updatedAt" |
  "workspaceId" | "visibility" | "createdByActorId" | "multiEnvironmentEnabledAt" | "relationship" | "invitedByActorId" | "environmentCapabilities"> & {
  environmentMode: "multi" | "unknown";
};
export type AppListItem = AppSummary | (AppRow & { environmentMode: "legacy" | "pilot" });

export interface AppRow {
  environmentCapabilities?: { canManageEnvironments: boolean };
  environmentMode?: EnvironmentMode;
  appEnvironmentId?: string;
  multiEnvironmentEnabledAt?: string | null;
  copyDeploymentPending?: true;
  /** Direct target admins only, from the pinned snapshot while setup is pending. */
  copyPendingMigrationNames?: string[];
  canManageDeployment?: boolean;
  /** Direct publishing only. Does not grant lifecycle or policy administration. */
  canDeploy?: boolean;
  undeployOperation?: AppUndeployOperation;
  id: string;
  teamId: string;
  name: string;
  slug: string;
  /** Permanent public code: a- plus 12 lowercase Crockford Base32 characters.
   * Older servers may omit it; legacy caches may retain only the 12-character random part. */
  appCode?: string;
  usesAppCodeDomain?: boolean;
  /** Candidate URL for an existing app; active only after an opted-in deploy. */
  appCodeUrl?: string | null;
  type: string;
  visibility: "personal" | "team";
  workspaceId: string | null;
  /** Actor that created the app; resolved to a name via the actor directory. */
  createdByActorId: string | null;
  /** How the caller came to see the app — `owner` > `invited` > `team`. Sent by
   *  the list and get endpoints only; older servers omit it. */
  relationship?: AppRelationship;
  /** Who granted the caller access, on an `invited` app whose grant records it. */
  invitedByActorId?: string | null;
  gitRemoteUrl: string | null;
  /** `"gitea_deploy_key"` when this deployment provisioned the app's repo and
   *  holds a deploy key for it; null when the app was imported from a remote we
   *  have no credential for — those deploy the local workdir as it sits. */
  gitAuthKind: string | null;
  /**
   * Per-account Gitea auth: the repo's HTTPS address, and true when the
   * checkout should use it with the person's or agent's own account. The
   * stored `gitRemoteUrl` stays the SSH one the daemon uses with deploy keys.
   */
  gitAccountAuth?: boolean;
  gitHttpUrl?: string | null;
  /** HEAD SHA at last successful deploy; null before first deploy completes. */
  gitCommitSha: string | null;
  /** Build kind persisted from the last successful deploy declaration. */
  runtime: AppBuildKind;
  /** Start configuration persisted from the last successful deploy declaration. */
  startSpec: AppStartSpec | null;
  /** Last successful deployment's daemon check; null for old or unchecked deployments. */
  artifactVerification?: ArtifactVerification | null;
  authMode: AppAuthMode;
  authAudience: AppAuthAudience;
  authScope: AppAuthScope;
  /** Exceptions to `authScope`; empty on most apps. */
  authRules: AppAuthRule[];
  /** The deployed function's env still lags the app's auth settings — the
   *  Supabase variables an app may use ITSELF are injected at finalize, not on
   *  the PATCH. This does NOT mean the site is unprotected: the wall lives in
   *  the proxy gateway and every auth change takes effect immediately. */
  authModePendingRedeploy: boolean;
  /** The app's env has changed since the running function was built. Like the
   *  auth flag, the environment is baked in at finalize, so an edit does
   *  nothing until the next deploy. */
  envPendingRedeploy: boolean;
  /** The app is live and its `type` changed, since that function was deployed,
   *  in the one way a deploy acts on: whether it gets a database. Moving TO
   *  `data_app` provisions the database on the next deploy, and moving AWAY
   *  drops DATABASE_URL on it; static_web ↔ slides ↔ imported is never
   *  pending. Older servers omit it; read missing as false. */
  typePendingRedeploy: boolean;
  /** Hostname the owner bound, or null. Served only once verified. */
  customDomain: string | null;
  /** When DNS ownership was last proven; null = stored but NOT served. */
  customDomainVerifiedAt: string | null;
  /** Public OAuth client id for `third` or GoTrue client id for `platform`. */
  oauthClientId: string | null;
  provisionStatus: string;
  fcStatus: string | null;
  /** Server snapshot for recovering an ambiguous deploy tool timeout. */
  deployProgress?: {
    attemptId: string | null;
    phase: "preflight_pending" | "build_or_upload" | "finalizing" | "failed" | "idle";
    approval: "unknown";
    startedAt: string | null;
    lastPublishedAt: string | null;
    lastPublishedRevision: string | null;
  };
  fcEndpoint: string | null;
  fcFunctionName: string | null;
  fcRegion: string | null;
  /** Vanity URL (`<slug>-<id8>.<apps domain>`), or null on a deployment that
   *  has no apps domain — then `fcEndpoint` is the only address there is. */
  publicUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A JIT deploy key for a Gitea-managed app's repo. */
export interface AppGitDeployKeyCredential {
  remoteUrl: string;
  authKind: "deploy_key";
  privateKeyPem: string;
  deployKeyId: number;
  expiresAt: string;
}

/**
 * The token an admin stored for an imported repo reached over http(s). Handed
 * to the daemon for a clone, and through `amuxd git-credential` to every later
 * fetch in that checkout.
 */
export interface AppGitHttpsCredential {
  remoteUrl: string;
  authKind: "https_token";
  username: string;
  token: string;
}

export type AppGitCredential = AppGitDeployKeyCredential | AppGitHttpsCredential;

/** What the create form and the settings page send to store a repo token. */
export interface AppGitHttpsCredentialInput {
  /** Blank when the forge reads only the token (GitHub, GitLab). */
  username?: string;
  token: string;
}

export type AppSourcePin = Omit<WorkBinding, "sessionId"> & { commitSha: string; treeSha: string };

export interface AppGitHead {
  sourcePin?: AppSourcePin;
  /** Default-branch HEAD on the app's own Gitea repo. */
  sha: string;
  /** The default branch's name, so "3 commits behind" says behind what. */
  branch: string;
  /** The commit the running function was built from, per the app row. */
  deployedSha: string | null;
  /**
   * Commits on the branch the deployed one does not have.
   *
   * Only populated when the caller asked to compare. `0` means the deployed
   * commit IS the head; `null` means the question could not be answered —
   * nothing is deployed yet, the comparison was not requested, or the forge
   * could not compare the two (a force-push away from the deployed commit is
   * the ordinary way that happens).
   */
  undeployedCommits: number | null;
}

/** `GET /v1/apps/:id/membership` — whether the caller belongs to the app's team. */
export interface AppMembership {
  member: boolean;
}

/**
 * Per-actor app permission. Named after Gitea's collaborator levels so the
 * grant maps onto the app's Git repository one to one (`read` | `write` |
 * `admin`). They were `view` | `prompt` | `admin` before 2026-11-17.
 */
export type AppPermissionLevel = "read" | "write" | "admin";

export type EnvironmentPermissionLevel = AppPermissionLevel | "none" | "inherit";
export interface AppEnvironmentPermission {
  appEnvironmentId: string;
  name: string;
  memberId: string;
  level: EnvironmentPermissionLevel;
  effectiveRole: AppPermissionLevel | "none";
  bindingRevision: string;
  editable: boolean;
}

/** Row from `GET /v1/apps/:id/access` or `PUT …/access/:memberId`. */
export interface AppMemberAccessRow {
  /** The grantee's actor id — a member or an agent. */
  memberId: string;
  permissionLevel: AppPermissionLevel;
  grantedByMemberId: string | null;
  /** Null for an inherited row, which has no grant of its own. */
  createdAt: string | null;
  /** Present on the list: what the grantee is. */
  actorType?: "member" | "agent" | null;
  /** Present on the list: false for an agent whose daemon has not claimed an account. */
  connected?: boolean | null;
  /**
   * Present on the list: the grantee's name, read by the server — the
   * caller's own directory hides agents it may not talk to.
   */
  displayName?: string | null;
  /**
   * Present on the list: an agent that reaches the app through its owner
   * rather than a grant of its own. Read-only; follows the owner's access.
   */
  inherited?: boolean;
  inheritedFrom?: { actorId: string; displayName: string | null } | null;
}

/** `POST /v1/git/token`. */
export interface GitTokenGrant {
  token: string;
  expiresAt: string;
  ttlSeconds: number;
  userId: string;
  /** This account's Gitea user name. */
  userName: string;
  /** Host of the TeamClu git server, for the credential helper. */
  gitHost: string | null;
  /** Scheme git reaches that host with; the helper is keyed on `<scheme>://<host>`. Older servers omit it (https). */
  gitScheme?: 'https' | 'http';
}

/** Someone in the team an app can be granted to — a member or an agent. */
export interface AppAccessCandidate {
  id: string;
  displayName: string;
  actorType: "member" | "agent";
  /** False for an agent with no account yet: it cannot be granted. */
  connected: boolean;
}

/** `GET /v1/apps/:id/agent` — the app's main session (spec 2026-11-29 §4.1). */
export type WorkBinding = AppTarget & {
  sessionId: string;
  repositoryId: string;
  branch: string;
  bindingRevision: string;
};

export interface AppMainSessionRow {
  appId: string;
  sessionId: string;
  agentActorId: string;
  enabled: boolean;
  dailyActionCap: number;
  /** Whether the app's own backend may post actions (spec 2026-11-29 §11). */
  serverActionsEnabled?: boolean;
  worktreePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppSessionRow {
  id: string;
  teamId: string;
  title: string;
  mode: string;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Set when the session is archived. The chat list omits those rows; this
   * list still returns them so the app can offer restore. Absent on a server
   * that predates the field — the client then trusts its own archive hide.
   */
  archivedAt?: string | null;
}

/** One column of an app table, as `information_schema` describes it. */
interface AppDataColumn {
  name: string;
  /** Postgres `data_type` — drives how the cell is rendered (json, bytea, …). */
  dataType: string;
  nullable: boolean;
}

export interface AppDataTable {
  name: string;
  columns: AppDataColumn[];
  /** Ordered primary-key columns; empty when the table has none. */
  primaryKey: string[];
  /** False when there is no primary key: no safe way to address a single row,
   *  so the table is browsable but its row actions are disabled. */
  editable: boolean;
}

export interface AppDataTableDetails {
  table: AppDataTable;
  indexes: Array<{ name: string; definition: string }>;
}

export interface AppDataSqlInput {
  operationId: string;
  mode: "query" | "estimate";
  sql: string;
}

export type AppDataSqlResult =
  | {
    mode: "query";
    columns: string[];
    rows: Array<Array<string | null>>;
    truncated: boolean;
    elapsedMs: number;
  }
  | { mode: "estimate"; plan: unknown[]; elapsedMs: number };

export interface AppDataRowsPage {
  table: string;
  columns: AppDataColumn[];
  primaryKey: string[];
  editable: boolean;
  rows: Array<Record<string, unknown>>;
  /** Pass back as `after`. Null means this was the last page. There is no total
   *  count — `count(*)` is a full scan on a production table. */
  nextCursor: string | null;
}

/**
 * Why the data browser has nothing to show.
 *
 * A union rather than an error because the three "nothing here" cases need
 * three different sentences, and the difference between them is the whole
 * point: "this type has no database" is permanent, "not deployed yet" is a
 * next step, and an empty table list is the normal state of a freshly deployed
 * app nobody has visited yet.
 */
export type AppDataTablesResult =
  | { status: "ok"; tables: AppDataTable[] }
  | { status: "no_database" }
  | { status: "not_deployed" }
  | { status: "unavailable"; reason: string };

/** One line of a deployed app's output, or one of its requests. */
export interface AppLogEntry {
  ts: string;
  /** `app`: printed by the application. `request`: Function Compute's own row. */
  kind: "app" | "request";
  level: "info" | "warn" | "error";
  message: string;
  requestId?: string | null;
  instanceId?: string | null;
  statusCode?: number | null;
  durationMs?: number | null;
  method?: string | null;
  path?: string | null;
  coldStart?: boolean | null;
}

export interface AppRdsWindow {
  from: string;
  to: string;
}

export interface AppRdsSeries {
  name: string;
  sourceKey: string;
  unit: string;
  granularitySeconds: number | null;
  points: { at: string; value: number }[];
}

export interface AppRdsSlowSample {
  at: string;
  templateId: string | null;
  template: string | null;
  sql: string | null;
  durationMs: number | null;
}

export interface AppRdsObservability {
  window: AppRdsWindow;
  observedAt: string;
  metrics: {
    scope: "shared_rds_instance";
    instanceId: string;
    status: "available" | "unavailable";
    series: AppRdsSeries[];
    unavailable: string[];
  };
  capacity: { min: number | null; max: number | null };
  slow: {
    status: "available" | "partial" | "unavailable";
    samples: AppRdsSlowSample[];
  };
}

export interface AppFcQuery {
  kind: AppFcEntry["kind"];
  from: string;
  to: string;
  limit?: number;
  cursor?: string;
  instanceId?: string;
  requestId?: string;
  path?: string;
  statusCode?: number;
  coldStart?: boolean;
  minExecutionMs?: number;
  qualifier?: string;
  eventType?: string;
}

export interface AppFcInvocation {
  kind: "invocations";
  ts: string;
  requestId: string;
  instanceId?: string;
  startedAt?: string;
  executionStartedAt?: string;
  endedAt?: string;
  endEstimated?: boolean;
  scheduleMs?: number;
  executionMs?: number;
  durationMs?: number;
  path?: string;
  method?: string;
  statusCode?: number;
  coldStart?: boolean;
  coldStartMs?: number;
  functionError?: boolean;
  errorType?: string;
  qualifier?: string;
  versionId?: string;
  invocationType?: string;
  retryCount?: number;
  memoryUsageMB?: number;
  memoryMB?: number;
}

export interface AppFcInstanceMetric {
  kind: "instance-metrics";
  ts: string;
  instanceId: string;
  agePeriodSeconds?: number;
  cpuPercent?: number;
  cpuQuotaPercent?: number;
  memoryUsageMB?: number;
  memoryLimitMB?: number;
  concurrentRequests?: number;
  rxBytes?: number;
  txBytes?: number;
  rxTotalBytes?: number;
  txTotalBytes?: number;
}

export interface AppFcInstanceEvent {
  kind: "instance-events";
  ts: string;
  instanceId: string;
  eventType: string;
  reason?: string;
}

export type AppFcEntry = AppFcInvocation | AppFcInstanceMetric | AppFcInstanceEvent;

export interface AppFcPage {
  kind: AppFcEntry["kind"];
  from: string;
  to: string;
  status: "ok" | "no_data" | "not_collected" | "partial";
  truncated: boolean;
  partialReason?: "scan_budget" | "sls_incomplete";
  nextCursor: string | null;
  items: AppFcEntry[];
}

export interface AppLogsQuery {
  /** How far back to read. Server clamps to the retention period. */
  sinceMinutes?: number;
  limit?: number;
  kind?: "app" | "request" | "all";
  /** Case-insensitive substring on the message, applied within the window. */
  contains?: string | null;
  requestId?: string | null;
}

/**
 * Same shape as {@link AppDataTablesResult} and for the same reason: an app
 * that was never deployed, one whose deployment cannot reach a log service,
 * and one that simply printed nothing are three different sentences, and
 * flattening them into an empty list makes the first two read as the third.
 */
export type AppLogsResult =
  | { status: "ok"; entries: AppLogEntry[]; truncated: boolean; from: string | null; to: string | null }
  | { status: "not_deployed" }
  | { status: "unavailable"; reason: string };

type AppDataFilterOp = "eq" | "contains" | "isNull" | "notNull";

export interface AppDataRowsQuery {
  after?: string | null;
  direction?: "asc" | "desc";
  limit?: number;
  filter?: { column: string; op: AppDataFilterOp; value?: string } | null;
}

export interface EffectiveAuthPolicy {
  path: string;
  kind: "public" | "any_authenticated" | "any_org_role" | "org_roles";
  roleCodes: string[] | null;
  inherited: boolean;
  source: "auth_mode" | "roles" | "rule_audience" | "app_audience" | "scope_baseline";
}
export interface AppAuthInfo {
  appId: string;
  teamId: string;
  organization: { id: string; name: string } | null;
  roleScope: "organization";
  roles: Array<{ id: string; code: string; name: string; status: string }>;
  authMode: AppAuthMode;
  authScope: AppAuthScope;
  authAudience: AppAuthAudience;
  authRules: AppAuthRule[];
  effectivePolicies: EffectiveAuthPolicy[];
  organizationStatus: "configured" | "unconfigured";
}

export interface AppCopyTarget {
  id: string;
  name: string;
}
export interface AppCopyTargetsPage {
  items: AppCopyTarget[];
  nextCursor: string | null;
}
export interface AppCopyInput {
  targetTeamId: string;
  name: string;
  sharedContentConfirmed: true;
}
export interface AppCopyJob {
  source?: { appEnvironmentId: string; branch: string; sha: string; tree: string; servingSha: string | null };
  id: string;
  status: "queued" | "running" | "cleanup_pending" | "failed" | "succeeded";
  stage: "queued" | "snapshot_pinned" | "snapshot_validated" | "git_ready" | "schema_ready" | "verified" | "cleanup" | "complete";
  targetAppId?: string;
  errorCode?: string;
}

export type EnvironmentPolicy = {
  mode: "direct" | "promotion_only" | "approval_required";
  sourceEnvironmentIds: string[];
  revision: number;
  protected: boolean;
};

export type EnvironmentPolicyEdit = Omit<EnvironmentPolicy, "revision" | "protected"> & {
  expectedRevision: number;
};

export type EnvironmentRequestInput = {
  kind: "promotion";
  sourceEnvironmentId: string;
  releaseId: string;
  markdown: string;
  idempotencyKey: string;
};

export type EnvironmentDecision = { decision: "approve" | "reject" | "cancel"; reason: string };

export type EnvironmentRequest = AppTarget & {
  id: string;
  actorId: string;
  kind: "promotion" | "configuration" | "uninstall";
  state: "pending" | "rejected" | "cancelled" | "ready" | "running" | "released" | "incomplete";
  markdown: string;
  createdAt: string;
  sourceEnvironmentId: string | null;
  releaseId: string | null;
  decision: EnvironmentDecision["decision"] | null;
  reason: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
  targetSha: string | null;
  reviewLinks?: { live?: string; pull?: string };
  forgeProof: {
    requestId: string;
    sourceSha: string;
    targetSha: string;
    expectedTreeSha: string;
    prNumber: number | null;
    state: "open" | "contained";
    mergeSha: string | null;
  } | null;
  snapshot: {
    commitSha: string | null;
    treeSha: string | null;
    artifactDigest: string | null;
    migrationDigest: string | null;
    sourceDeploymentId: string | null;
    targetDeploymentId: string | null;
    sourceBranch: string | null;
    targetBranch: string | null;
    bindingRevision: string;
    policyRevision: number;
    generation: string;
  };
};

export type RequestTarget = { appEnvironmentId: string; name: string; bindingRevision: string };
export type DecisionReceipt = { prCleanupPending: boolean };

export type EnvironmentRequestPage = {
  canApprove: boolean;
  canExecute: boolean;
  submitSourceEnvironmentIds: string[];
  viewerActorId: string;
  policy: EnvironmentPolicy;
  items: EnvironmentRequest[];
  canEditPolicy: boolean;
};

export type EnvironmentBranchPage = {
  items: {name: string; sha: string}[];
  nextCursor: string | null;
};
export type EnvironmentRecycleBin = {
  items: {appEnvironmentId: string; name: string; purgeAfter: string; restorable: boolean}[];
  atCapacity: boolean;
};
export type EnvironmentPatch = { name: string; branch?: never; expectedBindingRevision?: never }
  | { name?: string; branch: string; expectedBindingRevision: string };
export type EnvironmentDefaults = { defaultEnvironmentId: string } | { defaultWorkEnvironmentId: string };

type EnvironmentRollbackExpectation = {
  expectedGeneration: string;
  expectedServingId: string;
  previewDigest: string;
};

export type EnvironmentRollbackPreview = EnvironmentRollbackExpectation & {
  allowed: boolean;
  reasonCodes: string[];
  recommendation?: "ask_agent";
};

export type EnvironmentRollbackConfirmation = EnvironmentRollbackExpectation & {
  deploymentId: string;
  requestId: string;
  reason: string;
};

export type EnvironmentRollbackReceipt = {
  operationId: string;
  generation: string;
  from: string;
  to: string;
  servingDeploymentId: string;
  observedAt: string;
};

export type EnvironmentDeploymentAttempt = {
  rollbackAvailable?: boolean;
  unavailableReason?: string | null;
  appEnvironmentId: string;
  attemptId: string;
  generation: string;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  serving: boolean;
  createdAt: string;
  finishedAt: string | null;
  releaseId: string | null;
  manifestDigest: string | null;
  branch: string | null;
  gitCommitSha: string | null;
  artifactDigest: string | null;
};

export type EnvironmentDeploymentPage = AppTarget & {
  name: string;
  branch: string | null;
  bindingRevision: string;
  servingAttempt: EnvironmentDeploymentAttempt | null;
  items: EnvironmentDeploymentAttempt[];
  nextCursor: string | null;
};

export interface AppViewRecord {
  id: string;
  appId: string;
  viewId: string;
  title: string;
  description: string;
  path: string;
  paramsSchema: Record<string, unknown>;
  enabled: boolean;
  updatedAt: string;
}

export interface AppsBackend {
  listRequestTargets(appId: string): Promise<RequestTarget[]>;
  listEnvironmentRequests(target: AppTarget): Promise<EnvironmentRequestPage>;
  submitEnvironmentRequest(target: AppTarget, input: EnvironmentRequestInput): Promise<void>;
  decideEnvironmentRequest(target: AppTarget, requestId: string, input: EnvironmentDecision): Promise<DecisionReceipt>;
  setEnvironmentPolicy(target: AppTarget, input: EnvironmentPolicyEdit): Promise<void>;
  listAppViews?(appId: string): Promise<AppViewRecord[]>;
  setAppViewEnabled?(appId: string, viewId: string, enabled: boolean): Promise<AppViewRecord>;
  createViewEmbedToken?(appId: string, viewId: string): Promise<{
    token: string;
    expiresAt: string;
    appId: string;
    viewId: string;
  }>;
  previewEnvironmentRollback(target: AppTarget, deploymentId: string): Promise<EnvironmentRollbackPreview>;
  rollbackEnvironmentDeployment(target: AppTarget, confirmation: EnvironmentRollbackConfirmation): Promise<EnvironmentRollbackReceipt>;
  listEnvironmentDeployments(target: AppTarget, cursor?: string): Promise<EnvironmentDeploymentPage>;
  internalApi: import("./internal-api").InternalApi;
  listAppCopyTargets(appId: string, cursor?: string | null): Promise<AppCopyTargetsPage>;
  startAppCopy(target: string | AppTarget, input: AppCopyInput, idempotencyKey: string): Promise<AppCopyJob>;
  getAppCopy(target: string | AppTarget, jobId: string): Promise<AppCopyJob>;
  confirmAppCopyDeployment(target: string | AppTarget): Promise<AppRow>;
  getAppAuthInfo(target: string | AppTarget): Promise<AppAuthInfo>;
  listApps(teamId: string): Promise<AppListItem[]>;
  listEnvironmentBranches(appId: string, cursor?: string): Promise<EnvironmentBranchPage>;
  listEnvironmentRecycleBin(appId: string): Promise<EnvironmentRecycleBin>;
  listVariableCopyCandidates(source: AppTarget): Promise<{ key: string; version: string }[]>;
  copyEnvironmentVariable(destination: AppTarget, input: {
    sourceAppEnvironmentId: string; key: string; version: string;
  }): Promise<void>;
  createEnvironment(appId: string, input: {
    name: string; branch: string; createFromSha?: string; idempotencyKey: string;
  }): Promise<AppTarget>;
  patchEnvironment(target: AppTarget, patch: EnvironmentPatch): Promise<void>;
  setEnvironmentDefaults(appId: string, patch: EnvironmentDefaults): Promise<void>;
  recycleEnvironment(target: AppTarget): Promise<void>;
  restoreEnvironment(target: AppTarget): Promise<void>;
  undeployEnvironment(target: AppTarget): Promise<void>;
  listAppEnvironments(appId: string): Promise<EnvironmentPage>;
  createApp(input: {
    teamId: string;
    name: string;
    type: string;
    visibility: "personal" | "team";
    /** Optional repo to import. The app is cloned from it instead of being
     *  seeded with a starter template. */
    gitRemoteUrl?: string | null;
    /** Agents to grant `write` on the new app (they get nothing by default). */
    grantActorIds?: string[];
  }): Promise<AppRow>;
  getApp(appId: string, options?: { includeOriginSecurity?: boolean; appEnvironmentId?: string }): Promise<AppRow | null>;
  listAppSessions(appId: string): Promise<AppSessionRow[]>;
  /** The app's main session, or null when it has none. */
  getAppWorkBinding(appId: string, sessionId: string): Promise<WorkBinding | null>;
  putAppWorkBinding(appId: string, sessionId: string,
    target: { appEnvironmentId: string; expectedBindingRevision: string }): Promise<WorkBinding>;
  getAppMainSession(target: string | AppTarget): Promise<AppMainSessionRow | null>;
  /** Stop taking visitor actions. Needs admin; the session stays. */
  disableAppMainSession(target: string | AppTarget): Promise<AppMainSessionRow>;
  /** Let the app's backend post actions, or stop it. Needs admin. */
  setAppServerActions(target: string | AppTarget, enabled: boolean): Promise<AppMainSessionRow>;
  /**
   * Report the seed lifecycle the desktop drives. `provisionError` is why an
   * `error` happened; the server stores it so the row says what went wrong.
   */
  updateAppProvisionStatus(
    appId: string,
    provisionStatus: string,
    provisionError?: string | null,
  ): Promise<AppRow | null>;
  /** Rename an app (PATCH name). Returns null on 404. */
  renameApp(appId: string, name: string): Promise<AppRow | null>;
  /**
   * Who on the team can see this app at all.
   *
   * `personal` does not mean private: the RLS policy admits the creator, anyone
   * holding an explicit grant, AND nothing else. `team` admits every team
   * member. Null on 404, which is also what a non-creator gets — the update is
   * creator-only, like renaming.
   */
  setAppVisibility(appId: string, visibility: "personal" | "team"): Promise<AppRow | null>;
  /**
   * What kind of app this is (PATCH type). Admin only; null on 404, which is
   * also what a caller without admin gets.
   *
   * The row changes at once — the data browser reads "no database" for a
   * non-data type immediately — but the running function only follows on the
   * next deploy (see `typePendingRedeploy`). Leaving `data_app` keeps the data.
   */
  setAppType(appId: string, type: AppTypeId): Promise<AppRow | null>;
  /** The credential for the app's repo: a JIT Gitea deploy key for a
   *  Gitea-managed app, or the stored token for an imported http(s) repo
   *  (`authKind` says which). Returns null on 404, and for an app that has
   *  neither. */
  getGitCredential(appId: string): Promise<AppGitCredential | null>;
  /**
   * Store the token git uses for an imported app's http(s) repo (admin only).
   * The row comes back with `gitAuthKind: "https_token"`. The token itself is
   * never returned to a person — only through `getGitCredential`, to the
   * machines that clone.
   */
  setGitHttpsCredential(appId: string, input: AppGitHttpsCredentialInput): Promise<AppRow>;
  /** Forget it. Null on 404, which is also what a caller without admin gets. */
  clearGitHttpsCredential(appId: string): Promise<AppRow | null>;
  /** Return a minted key once the operation that needed it has finished. The
   *  server's expiry sweep only runs when something asks the same repo for
   *  another key, so a repo nobody comes back to keeps whatever it was left
   *  holding. Best-effort: never throws. */
  revokeGitCredential(appId: string, deployKeyId: number): Promise<void>;
  /** Default-branch HEAD on the app's Gitea repo (same visibility as getApp).
   *  Null for an app that is not Gitea-managed. */
  getGitHead(appId: string, opts?: { compare?: boolean; appEnvironmentId?: string }): Promise<AppGitHead | null>;
  /** Whether the caller is a member of the app's team (platform-auth templates). */
  getAppMembership(appId: string): Promise<AppMembership | null>;
  listAppEnvironmentPermissions(appId: string): Promise<AppEnvironmentPermission[]>;
  setAppEnvironmentPermission(appId: string, appEnvironmentId: string, memberId: string,
    level: EnvironmentPermissionLevel, expectedRevision: string): Promise<{ bindingRevision: string }>;
  /** List per-member grants (creator or app admin only). Null on 404. */
  listAppAccess(appId: string): Promise<AppMemberAccessRow[] | null>;
  /**
   * Mint this person's git-only token (`POST /v1/git/token`). The desktop
   * stores it for `amuxd git-credential`; it opens git and nothing else.
   */
  mintGitToken(): Promise<GitTokenGrant>;
  /** Revoke every git token of this account (`POST /v1/git/token/revoke`), on sign-out. */
  revokeGitTokens(): Promise<void>;
  /** Upsert a member grant (creator or app admin only). Null on 404. */
  setAppAccess(
    appId: string,
    memberId: string,
    permissionLevel: AppPermissionLevel,
  ): Promise<AppMemberAccessRow | null>;
  /** Revoke a member grant (creator or app admin only). False on 404. */
  removeAppAccess(appId: string, memberId: string): Promise<boolean>;
  /** Delete an app (admin required). False on 404. */
  undeployApp(target: string | AppTarget): Promise<AppUndeployResult>;
  deleteApp(appId: string): Promise<boolean>;
  /** Change auth mode (creator only). Returns null on 404. */
  /**
   * Change any part of the login wall in ONE request.
   *
   * Scope and rules travel together because the server validates them as a
   * pair — `paths` with nothing `required` is refused — so splitting them
   * across two PATCHes would be rejected on the intermediate state.
   */
  updateAppAuth(target: string | AppTarget, patch: AppAuthPatch): Promise<AppRow | null>;
  /**
   * The bound domain with the DNS records to publish. Admin only: null (404)
   * for anyone who may not change it, who reads the domain off the app row.
   */
  getAppCustomDomain(appId: string): Promise<AppCustomDomain | null>;
  /** Bind a domain the owner controls. Returns the DNS records to publish. */
  setAppCustomDomain(appId: string, domain: string): Promise<AppCustomDomain | null>;
  /** Check the published TXT proof. */
  verifyAppCustomDomain(appId: string): Promise<VerifyAppDomainResult>;
  deleteAppCustomDomain(appId: string): Promise<AppCustomDomain | null>;

  // --- Data browser (design 2026-08-27-app-data-browser) ---
  // `prompt` may read, `admin` may also edit; `view` gets null, same as a
  // non-member, so the tier never learns the feature exists.

  /** Tables in the app's own database, or why there are none. Null on 404. */
  listAppDataTables(target: string | AppTarget): Promise<AppDataTablesResult | null>;
  getAppDataTableDetails(target: string | AppTarget, table: string): Promise<AppDataTableDetails>;
  runAppDataSql(target: string | AppTarget, input: AppDataSqlInput): Promise<AppDataSqlResult>;
  cancelAppDataSql(target: string | AppTarget, operationId: string): Promise<{ accepted: true }>;
  /** One page of rows, keyset-paged over the primary key. */
  readAppDataRows(target: string | AppTarget, table: string, query?: AppDataRowsQuery): Promise<AppDataRowsPage>;
  /** Update one row by key; returns the row **re-read after the write**, so
   *  triggers and defaults that rewrote the submitted value are visible. */
  updateAppDataRow(
    target: string | AppTarget,
    table: string,
    rowKey: string,
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Insert one row; columns left out take their default. Returns the row
   *  **re-read after the write**, generated key included. */
  insertAppDataRow(
    target: string | AppTarget,
    table: string,
    values: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Delete one row by key. */
  deleteAppDataRow(target: string | AppTarget, table: string, rowKey: string): Promise<void>;

  // --- File storage (design 2026-09-09-app-storage-design) ---
  // `read` may browse and download, `write` may also upload and delete,
  // `admin` may set the quota and purge. Every app's files live under one
  // prefix of a shared bucket; there is no bucket per app.

  /** One page of the app's files. Null on 404. */
  listAppFiles(target: string | AppTarget, query?: AppFilesQuery): Promise<AppFilesPage | null>;
  /** Bytes used and the quota in force. `bytes` is deliberately stale. */
  getAppStorageUsage(target: string | AppTarget): Promise<AppStorageUsage | null>;
  /** Re-measure now, rather than waiting for the periodic sweep. */
  refreshAppStorageUsage(target: string | AppTarget): Promise<AppStorageUsage | null>;
  /** Signed PUT; the browser sends the bytes straight to storage. */
  createAppFileUploadUrl(
    target: string | AppTarget,
    input: { path: string; contentType?: string | null },
  ): Promise<{ url: string; path: string; expiresIn: number } | null>;
  /** Signed GET, forced to download rather than render. */
  createAppFileDownloadUrl(
    target: string | AppTarget,
    path: string,
  ): Promise<{ url: string; size?: number; contentType?: string | null } | null>;
  /** Delete one file. */
  deleteAppFile(target: string | AppTarget, path: string): Promise<void>;
  /** Delete every key under one folder. `prompt`+, like deleting each file. */
  deleteAppFolder(target: string | AppTarget, prefix: string): Promise<{ deleted: number } | null>;
  /** Delete every file. Irreversible, `admin` only. */
  purgeAppFiles(target: string | AppTarget): Promise<{ deleted: number } | null>;
  /** Set or clear (null) this app's ceiling. */
  setAppStorageQuota(target: string | AppTarget, quotaBytes: number | null): Promise<{ quotaBytes: number | null } | null>;

  // --- Environment (design 2026-09-10-app-control-panel §9) ---
  // `prompt` may read (the tier that writes the app's code), `admin` may write.
  // A secret's value is never returned, so there is no "reveal".

  /** The app's variables, plus whether this caller may change them. Null on 404. */
  listAppEnv(target: string | AppTarget): Promise<AppEnvList | null>;
  /** Set or replace one variable. `admin` only. Null on 404. */
  putAppEnv(
    target: string | AppTarget,
    key: string,
    input: { value: string; isSecret?: boolean },
  ): Promise<AppEnvVar | null>;
  /** Remove one variable. `admin` only. False on 404. */
  deleteAppEnv(target: string | AppTarget, key: string): Promise<boolean>;

  // --- Scheduled tasks (design 2026-09-10-app-control-panel §5) ---
  // Any tier may read the schedule; only `admin` may change it. Null is 404,
  // which is also what "not yours" answers.

  /** This app's scheduled tasks, oldest first. Null on 404. */
  listAppCronJobs(target: string | AppTarget): Promise<AppCronJob[] | null>;
  /** Create one. `admin` only; at most 20 per app. Null on 404. */
  createAppCronJob(target: string | AppTarget, input: AppCronJobInput): Promise<AppCronJob | null>;
  /** Patch one; absent fields are left alone. `admin` only. Null on 404. */
  updateAppCronJob(target: string | AppTarget, jobId: string, input: AppCronJobInput): Promise<AppCronJob | null>;
  /** Delete one. `admin` only. False on 404. */
  deleteAppCronJob(target: string | AppTarget, jobId: string): Promise<boolean>;
  /** Send the request now without advancing the schedule. `admin` only. */
  runAppCronJobNow(target: string | AppTarget, jobId: string): Promise<AppCronRunOutcome | null>;
  /** Execution history, newest first. Only the last 20 are kept. */
  listAppCronRuns(target: string | AppTarget, jobId: string, limit?: number): Promise<AppCronRun[] | null>;

  /**
   * What the deployed function printed, newest first. Null on 404.
   *
   * Same tier as the data browser: a log line carries whatever the app decided
   * to print, which is its users' data.
   */
  readAppFcObservability(target: string | AppTarget, query: AppFcQuery): Promise<AppFcPage>;
  readAppRdsObservability(target: string | AppTarget, query: AppRdsWindow): Promise<AppRdsObservability>;
  readAppLogs(target: string | AppTarget, query?: AppLogsQuery): Promise<AppLogsResult | null>;
}

export interface AppFile {
  /** Relative to the app's own root, never the full object key. */
  path: string
  size: number
  lastModified: string | null
  etag: string | null
}

export interface AppFilesPage {
  items: AppFile[]
  /**
   * Sub-folders at this level, each ending in `/` and relative to the app root.
   *
   * Only populated when the request asked for a delimiter. An object store has
   * no directories — these are the common prefixes below the next separator,
   * which is what makes browsing one level possible at all.
   */
  folders: string[]
  nextCursor: string | null
  /** False for `view`, so the panel does not offer controls that would 404. */
  canWrite: boolean
}

export interface AppFilesQuery {
  prefix?: string | null
  after?: string | null
  limit?: number
  /** `"/"` to browse one level. Absent lists every key under the prefix. */
  delimiter?: string | null
}

export interface AppStorageUsage {
  /**
   * Null means never measured, which is NOT zero. The number is a periodic
   * sweep, not a running total: an app writes to storage with its own
   * credentials and never passes through the API, so anything derived from
   * this must tolerate being out of date.
   */
  bytes: number | null
  countedAt: string | null
  quotaBytes: number | null
  overQuota: boolean
  objects?: number
  truncated?: boolean
}

export interface ActorDirectorySyncRow {
  id: string;
  team_id: string;
  actor_type: string;
  display_name: string;
  /** Absent from Cloud API builds that predate it; treated as no photo. */
  avatar_url?: string | null;
  member_status?: string | null;
  agent_status?: string | null;
  last_active_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface IdeaSyncRow {
  id: string;
  team_id: string;
  workspace_id?: string | null;
  parent_idea_id?: string | null;
  title: string;
  description?: string | null;
  status?: string | null;
  created_by_actor_id?: string | null;
  archived?: boolean | number | null;
  sort_order?: number | null;
  created_at: string;
  updated_at: string;
}

export interface SessionParticipantSyncRow {
  id: string;
  session_id: string;
  actor_id: string;
  role?: string | null;
  joined_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SyncBackend {
  listActorDirectoryForSync(teamId: string, updatedAfter?: string | null): Promise<ActorDirectorySyncRow[]>;
  listIdeasForSync(teamId: string, updatedAfter?: string | null): Promise<IdeaSyncRow[]>;
  listSessionParticipantsForSync(sessionId: string, updatedAfter?: string | null): Promise<SessionParticipantSyncRow[]>;
}

export interface TelemetryFeedbackDeleteInput {
  messageId: string;
  /** Scope the delete to one actor's row — without it the pg backend
   * removes every actor's feedback for the message. */
  actorId?: string;
}

export interface TelemetryBackend {
  insertFeedback(input: Record<string, unknown>): Promise<void>;
  deleteFeedback(input: TelemetryFeedbackDeleteInput): Promise<void>;
  listFeedbacks(input: { teamId: string; sessionId: string }): Promise<Array<Record<string, unknown>>>;
  listFeedbackSummary(teamId: string): Promise<Array<Record<string, unknown>>>;
  insertSkillUsage(input: Record<string, unknown>): Promise<void>;
  listLeaderboard(teamId: string, period?: "day" | "week" | "month"): Promise<Array<Record<string, unknown>>>;
  reportClientVersion(teamId: string, payload: { clientType: string; version: string; deviceId: string; build: string | null }): Promise<void>;
}

export interface SystemBackend {
  /** Updates the caller's actor last_active_at (member or daemon agent). */
  heartbeat(): Promise<void>;
}

export interface DiagnosticReceipt {
  receiptId: string;
  expiresAt: string;
}

export interface DiagnosticsBackend {
  uploadZip(body: Blob): Promise<DiagnosticReceipt>;
}

export interface UiTemplatesBackend {
  list(teamId: string): Promise<import("@/stores/ui-templates-store").UiTemplateRecord[]>;
  upsert(input: import("@/stores/ui-templates-store").SaveUiTemplateInput): Promise<import("@/stores/ui-templates-store").UiTemplateRecord>;
  remove(teamId: string, slug: string): Promise<void>;
}

export interface TeamCluBackend {
  kind: BackendKind;
  auth: AuthBackend;
  directory: DirectoryBackend;
  sessions: SessionsBackend;
  apps: AppsBackend;
  messages: MessagesBackend;
  runtime: RuntimeBackend;
  attachments: AttachmentsBackend;
  teams: TeamsBackend;
  ideas: IdeasBackend;
  actors: ActorsBackend;
  sessionMembers: SessionMembersBackend;
  shortcuts: ShortcutsBackend;
  notifications: NotificationsBackend;
  teamWorkspaceConfig: TeamWorkspaceConfigBackend;
  workspaces: WorkspacesBackend;
  sync: SyncBackend;
  telemetry: TelemetryBackend;
  diagnostics: DiagnosticsBackend;
  system: SystemBackend;
  teamSkills: TeamSkillsBackend;
  marketplace: MarketplaceBackend;
  teamMcp: TeamMcpBackend;
  capabilityPacks: CapabilityPacksBackend;
  knowledgeAcl: KnowledgeAclBackend;
  documentLibraries: DocumentLibrariesBackend;
  documentTrash: DocumentTrashBackend;
  wikiMaintainer: WikiMaintainerBackend;
  uiTemplates?: UiTemplatesBackend;
  teamMemories?: TeamMemoriesBackend;
  teamEnvSecrets: TeamEnvSecretsBackend;
  orgRoles: OrgRolesBackend;
  approvals: ApprovalsBackend;
  /** Enterprise IM sign-in binding of the team's org (WeCom). */
  orgSso: OrgSsoBackend;
  /** Platform operators of this deployment — not a team role. */
  admin: AdminBackend;
}
