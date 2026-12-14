import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../http-utils.js";
import { readCookie, serializeSessionCookie } from "../apps-auth-session.js";
import type { WecomSessionScope } from "../apps-auth-session.js";
import { page, redirect } from "../apps-auth-page.js";
import { createWecomEmailLink, type WecomEmailLinkStore } from "./wecom-email-link.js";
import { renderWecomEmailLinkPage } from "./wecom-email-link-page.js";
import {
  normalizeWecomLinkEmail,
  wecomBusinessEmailAuthorizationUrl,
  type WecomClient,
} from "./wecom-client.js";

const PATH = "/v1/auth/sso/wecom/email";
const COOKIE = "__Secure-teamclu-wecom-link";
const TTL = 15 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("hex");
const expired = () => new ApiError(400, "validation_failed", "WeCom email linking request is no longer valid");
const STEP_UP_TTL = 10 * 60;

/** The GoTrue session a bearer belongs to. Call only after the token was verified. */
function sessionIdOf(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload?.session_id === "string" && /^[0-9a-f-]{36}$/.test(payload.session_id) ? payload.session_id : null;
  } catch {
    return null;
  }
}

const maskEmail = (email: string) => {
  const [local, domain] = email.split("@");
  return `${local?.slice(0, 1) ?? ""}•••@${domain ?? ""}`;
};

export type WecomLinkFlow = {
  id: string;
  tenant_id: string;
  org_id: string;
  subject: string;
  binding_created_at: string;
  expires_at: string;
  initiated_by: string | null;
  browser_hash: string | null;
  prefill_email: string | null;
  sso_login_state: string | null;
  app_login_state: string | null;
  purpose: "link" | "unlink";
  target_linked_at: string | null;
};

export interface WecomLinkManagementStore {
  otpStore: WecomEmailLinkStore;
  open(input: Omit<WecomLinkFlow, "id" | "prefill_email">): Promise<WecomLinkFlow>;
  browserFlow(id: string, browserHash: string): Promise<WecomLinkFlow | null>;
  setPrefillState(id: string, stateHash: string): Promise<boolean>;
  claimPrefillState(stateHash: string): Promise<WecomLinkFlow | null>;
  setPrefill(id: string, bizMail: string | null): Promise<void>;
  confirmCandidate(id: string, proofHash: string): Promise<boolean>;
  readConfirmedCandidate(id: string, proofHash: string): Promise<"new" | "existing" | null>;
  readChallenge(id: string, challengeId: string): Promise<string | null>;
  account(token: string): Promise<{ id: string; email: string | null; orgId: string | null }>;
  currentBinding(id: string): Promise<{
    tenantId: string; orgId: string; subject: string; linkedAt: string; companyName: string | null;
  } | null>;
  organizationBinding(orgId: string): Promise<{ tenantId: string; createdAt: string } | null>;
  mappedUser(tenantId: string, subject: string, orgId: string): Promise<{ id: string; linkedAt: string | null } | null>;
  directoryApp(tenantId: string): Promise<{ authCorpId: string | null; permanentCode: string } | null>;
  ownsUnlinkFlow(userId: string, flowId: string): Promise<boolean>;
  unlink(userId: string, flowId: string, proofHash: string): Promise<boolean>;
  /** "owner" when an owner's proven mailbox reached linking from a login-page scan. */
  linkRefusal(flowId: string, proofHash: string): Promise<"owner" | null>;
  isOrgOwner(userId: string, orgId: string): Promise<boolean>;
  userEmail(userId: string): Promise<string | null>;
  sessionNeedsStepUp(sessionId: string): Promise<boolean>;
  openStepUp(userId: string, sessionId: string, expiresAt: string): Promise<string | null>;
  completeStepUp(userId: string, flowId: string, proofHash: string): Promise<boolean>;
}

export function createWecomLinkManagement(deps: {
  store: WecomLinkManagementStore;
  client: WecomClient;
  apiOrigin: string;
  directoryAgents: Readonly<Record<string, { corpId: string; agentId: string }>>;
  challengeKey: Buffer;
  deliverCode: (args: { email: string; code: string }) => Promise<void>;
  notify?: (args: { email: string; subject: string; text: string }) => Promise<void>;
}) {
  const { store } = deps;
  const otp = createWecomEmailLink({ store: store.otpStore, challengeKey: deps.challengeKey, deliverCode: deps.deliverCode });
  const absolute = (path: string) => new URL(path, deps.apiOrigin).href;
  const expiresAt = () => new Date(Date.now() + TTL * 1_000).toISOString();
  const canPrefill = (tenantId: string) => Object.hasOwn(deps.directoryAgents, tenantId);
  const closed = () => page("关联已完成", "<h1>关联已完成</h1><p>可以关闭此页并返回 TeamClu。</p>");
  async function stepUpStatus(accessToken: string) {
    await store.account(accessToken);
    const sessionId = sessionIdOf(accessToken);
    return { required: !!sessionId && await store.sessionNeedsStepUp(sessionId) };
  }
  // Security notices never block the flow that triggered them.
  const notifyOwner = async (userId: string, orgId: string, subject: string, text: string) => {
    if (!deps.notify) return;
    try {
      if (!(await store.isOrgOwner(userId, orgId))) return;
      const email = await store.userEmail(userId);
      if (email) await deps.notify({ email, subject, text });
    } catch {
      // A notice that cannot be sent must not undo a completed link or sign-in.
    }
  };

  return {
    mappedUser: store.mappedUser,
    currentBinding: store.currentBinding,
    async checkAppLink(userId: string, scope: WecomSessionScope) {
      if (!scope.linkedAt) return true;
      const link = await store.currentBinding(userId);
      return !!link && link.orgId === scope.orgId && link.tenantId === scope.tenantId &&
        link.linkedAt === scope.linkedAt &&
        (await store.mappedUser(link.tenantId, link.subject, link.orgId))?.id === userId;
    },
    async beginBrowser(args: {
      tenantId: string; orgId: string; subject: string; bindingCreatedAt: string;
      initiatedBy?: string | null; ssoState?: string; appState?: string;
    }) {
      const secret = random();
      const flow = await store.open({
        tenant_id: args.tenantId, org_id: args.orgId, subject: args.subject,
        binding_created_at: args.bindingCreatedAt, expires_at: expiresAt(),
        initiated_by: args.initiatedBy ?? null, browser_hash: digest(secret),
        sso_login_state: args.ssoState ?? null, app_login_state: args.appState ?? null,
        purpose: "link", target_linked_at: null,
      });
      return redirect(absolute(PATH), [
        serializeSessionCookie(COOKIE, `${flow.id}.${secret}`, TTL, true).replace("Path=/", `Path=${PATH}`),
      ]);
    },

    async handleBrowser(args: {
      method: string; action: string; url: URL; cookie?: string | null; source: string;
      form?: URLSearchParams; userAgent?: string | null;
      finish: (flow: WecomLinkFlow, userId: string) => Promise<Response>;
    }): Promise<Response> {
      if (args.action === "prefill-callback" && args.method === "GET") {
        const state = args.url.searchParams.get("state") ?? "";
        if (!/^[a-f0-9]{64}$/.test(state)) throw expired();
        const flow = await store.claimPrefillState(digest(state));
        if (!flow) throw expired();
        const app = await store.directoryApp(flow.tenant_id);
        const code = args.url.searchParams.get("code");
        if (app && code) {
          const value = await deps.client.readBusinessEmail({
            corpId: app.authCorpId ?? flow.tenant_id, secret: app.permanentCode,
            expectedSubject: flow.subject, code,
          }).catch(() => null);
          await store.setPrefill(flow.id, value?.bizMail ?? null);
        }
        return page("邮箱读取完成", "<h1>请返回刚才的关联页</h1><p>刷新页面即可查看邮箱，也可以直接填写。</p>");
      }

      const cookie = readCookie(args.cookie ?? null, COOKIE) ?? "";
      const [id, secret] = cookie.split(".");
      if (!/^[0-9a-f-]{36}$/.test(id ?? "") || !/^[a-f0-9]{64}$/.test(secret ?? "")) throw expired();
      const flow = await store.browserFlow(id!, digest(secret!));
      if (!flow || flow.purpose !== "link") throw expired();
      const csrfToken = digest(`wecom-link-csrf:${secret}`);
      const emailPage = (error?: "business_email_missing" | "account_already_linked" | "account_unavailable" | "account_owner" | "invalid_email" | "retry_send", email?: string) =>
        renderWecomEmailLinkPage({
          step: "email", csrfToken, canFetchWecomEmail: canPrefill(flow.tenant_id),
          prefill: email ?? flow.prefill_email ?? undefined, error,
        });
      if (args.method === "GET" && args.action === "") return emailPage();
      const form = args.form;
      if (args.method !== "POST" || form?.get("csrf") !== csrfToken) throw expired();
      if (args.action === "prefill") {
        if (!canPrefill(flow.tenant_id) || !(await store.directoryApp(flow.tenant_id))) return emailPage("business_email_missing");
        const selected = deps.directoryAgents[flow.tenant_id]!;
        const state = random();
        if (!(await store.setPrefillState(flow.id, digest(state)))) throw expired();
        const url = wecomBusinessEmailAuthorizationUrl({
          ...selected, state, redirectUri: absolute(`${PATH}/prefill-callback`),
        });
        if (/wxwork/i.test(args.userAgent ?? "")) return redirect(url);
        return renderWecomEmailLinkPage({
          step: "email", csrfToken, canFetchWecomEmail: true,
          prefill: flow.prefill_email ?? undefined, authorizationUrl: url,
        });
      }
      if (args.action === "send") {
        const email = normalizeWecomLinkEmail(form.get("email") ?? "");
        if (!email) return emailPage("invalid_email");
        const challenge = await otp.sendEmailCode({ flowId: flow.id, email, source: args.source });
        if (!challenge) return emailPage("retry_send", email);
        return renderWecomEmailLinkPage({ step: "code", csrfToken, email, challenge });
      }
      const appRegistration = !!flow.app_login_state && !flow.initiated_by;
      const complete = async (proof: string) => {
        const result = await otp.completeEmailLink({ flowId: flow.id, proof });
        if (result.result === "linked") {
          await notifyOwner(result.userId, flow.org_id, "你的 TeamClu 账号已绑定企业微信",
            "你的 TeamClu 组织所有者账号刚刚绑定了企业微信，之后可以用企业微信扫码登录。\n" +
            "用企业微信登录时，修改管理员、所有者角色或企业微信连接前需要再次验证邮箱。\n" +
            "如果这不是你本人的操作，请立即用邮箱登录 TeamClu，在「设置 → 通用」里解绑企业微信。");
        }
        if ("userId" in result) return flow.initiated_by ? closed() : args.finish(flow, result.userId);
        if (result.result === "account_already_linked") return emailPage("account_already_linked");
        return emailPage(await store.linkRefusal(flow.id, digest(proof)) === "owner" ? "account_owner" : "account_unavailable");
      };
      if (args.action === "create" && appRegistration) {
        const proof = form.get("proof") ?? "";
        if (!/^[a-f0-9]{64}$/.test(proof) ||
            await store.readConfirmedCandidate(flow.id, digest(proof)) !== "new") {
          return emailPage("account_unavailable");
        }
        return complete(proof);
      }
      if (args.action === "verify") {
        const challenge = form.get("challenge") ?? "";
        if (!/^[0-9a-f-]{36}$/.test(challenge)) throw expired();
        const email = await store.readChallenge(flow.id, challenge);
        if (!email) throw expired();
        const proof = await otp.verifyEmailCode({ flowId: flow.id, challengeId: challenge, code: form.get("code") ?? "" });
        if (!proof) return renderWecomEmailLinkPage({ step: "code", csrfToken, email, challenge, error: "invalid_code" });
        const proofHash = digest(proof);
        if (!(await store.confirmCandidate(flow.id, proofHash))) return emailPage("account_unavailable");
        if (appRegistration) {
          const candidate = await store.readConfirmedCandidate(flow.id, proofHash);
          if (!candidate) return emailPage("account_unavailable");
          if (candidate === "new") {
            return renderWecomEmailLinkPage({ step: "register", csrfToken, email, proof });
          }
        }
        return complete(proof);
      }
      throw expired();
    },

    async status(accessToken: string) {
      const account = await store.account(accessToken);
      const link = await store.currentBinding(account.id);
      if (link) {
        return {
          enabled: true,
          binding: {
            companyName: link.companyName,
            maskedMemberId: link.subject.length > 4 ? `••••${link.subject.slice(-4)}` : "••••",
            linkedAt: link.linkedAt,
          },
        };
      }
      return { enabled: !!account.orgId && !!(await store.organizationBinding(account.orgId)), binding: null };
    },

    async settingsAccount(accessToken: string) {
      const account = await store.account(accessToken);
      if (!account.orgId || !account.email || await store.currentBinding(account.id) ||
          !(await store.organizationBinding(account.orgId))) throw expired();
      return { userId: account.id, orgId: account.orgId };
    },

    async sendUnlinkCode(accessToken: string, source: string) {
      const account = await store.account(accessToken);
      const link = await store.currentBinding(account.id);
      if (!account.email || !link) throw expired();
      const flow = await store.open({
        tenant_id: link.tenantId, subject: link.subject, org_id: link.orgId,
        binding_created_at: link.linkedAt, initiated_by: account.id, browser_hash: null,
        expires_at: expiresAt(), sso_login_state: null, app_login_state: null, purpose: "unlink",
        target_linked_at: link.linkedAt,
      });
      const challengeId = await otp.sendEmailCode({ flowId: flow.id, email: account.email, source });
      if (!challengeId) throw new ApiError(429, "rate_limited", "Wait before requesting another verification code");
      return { flowId: flow.id, challengeId, maskedEmail: maskEmail(account.email) };
    },

    async unlink(accessToken: string, args: { flowId: string; challengeId: string; code: string }) {
      const account = await store.account(accessToken);
      if (!await store.ownsUnlinkFlow(account.id, args.flowId)) throw expired();
      const proof = await otp.verifyEmailCode(args);
      if (!proof || !(await store.unlink(account.id, args.flowId, digest(proof)))) throw expired();
    },

    /** Mail an organization owner that their account just signed in with WeCom. */
    async notifyOwnerSignIn(userId: string) {
      const link = await store.currentBinding(userId).catch(() => null);
      if (!link) return;
      await notifyOwner(userId, link.orgId, "TeamClu 企业微信登录提醒",
        `你的 TeamClu 组织所有者账号刚刚用企业微信登录（${new Date().toISOString()}）。\n` +
        "如果这不是你本人的操作，请立即用邮箱登录 TeamClu，在「设置 → 通用」里解绑企业微信。");
    },

    /**
     * Sessions minted by WeCom sign-in must re-verify the account mailbox
     * before privileged changes. Email sessions are never gated.
     */
    stepUpStatus,

    async requireFreshSession(accessToken: string) {
      if ((await stepUpStatus(accessToken)).required) {
        throw new ApiError(403, "step_up_required", "Verify your email again before this change");
      }
    },

    async sendStepUpCode(accessToken: string, source: string) {
      const account = await store.account(accessToken);
      const sessionId = sessionIdOf(accessToken);
      if (!account.email || !sessionId || !(await store.sessionNeedsStepUp(sessionId))) throw expired();
      const flowId = await store.openStepUp(account.id, sessionId, new Date(Date.now() + STEP_UP_TTL * 1_000).toISOString());
      if (!flowId) throw expired();
      const challengeId = await otp.sendEmailCode({ flowId, email: account.email, source });
      if (!challengeId) throw new ApiError(429, "rate_limited", "Wait before requesting another verification code");
      return { flowId, challengeId, maskedEmail: maskEmail(account.email) };
    },

    async verifyStepUp(accessToken: string, args: { flowId: string; challengeId: string; code: string }) {
      const account = await store.account(accessToken);
      const proof = await otp.verifyEmailCode(args);
      if (!proof) throw new ApiError(400, "invalid_code", "The verification code is invalid or expired");
      if (!(await store.completeStepUp(account.id, args.flowId, digest(proof)))) throw expired();
    },
  };
}

export type WecomLinkManagement = ReturnType<typeof createWecomLinkManagement>;
