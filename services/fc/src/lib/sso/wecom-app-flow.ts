import { createHash, randomBytes } from "node:crypto";

import type { WecomSessionScope } from "../apps-auth-session.js";
import { ApiError } from "../http-utils.js";
import { wecomLoginUrl, wecomSilentLoginUrl } from "./wecom-client.js";

export const WECOM_APP_CALLBACK = "/v1/auth/sso/wecom/app-callback";
export const WECOM_APP_COMPLETE = "/oauth/wecom/complete";
export const WECOM_APP_FLOW_TTL_SECONDS = 600;
const HANDOFF_TTL_SECONDS = 120;

export type WecomAppMode = "qr" | "silent";

export type WecomAppFlowRow = {
  state: string;
  appId: string;
  orgId: string;
  tenantId: string;
  origin: string;
  next: string;
  mode: WecomAppMode;
  browserHash: string;
  expiresAt: string;
  callbackAt: string | null;
  consumedAt: string | null;
  handoffHash: string | null;
  userId: string | null;
  linkedAt?: string | null;
};

type CallbackResult = Pick<WecomAppFlowRow, "handoffHash" | "userId" | "expiresAt" | "linkedAt">;

export type WecomAppFlowStore = {
  create(row: WecomAppFlowRow): Promise<void>;
  claimCallback(state: string, now: string): Promise<WecomAppFlowRow | null>;
  finishCallback(state: string, result: CallbackResult): Promise<void>;
  readHandoff(hash: string, browserHash: string, now: string): Promise<WecomAppFlowRow | null>;
  consumeHandoff(hash: string, browserHash: string, now: string): Promise<boolean>;
  consumeAppCode(jti: string, expiresAt: string, scope: WecomSessionScope): Promise<boolean>;
};

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const newToken = () => randomBytes(32).toString("hex");
const tokenPattern = /^[0-9a-f]{64}$/;

export function createWecomAppFlow(deps: {
  store: WecomAppFlowStore;
  silentSuiteId: string;
  qrSuiteId: string;
  apiOrigin: string;
  loginOrigin: string;
  bindingForOrg(orgId: string): Promise<{ tenantId: string } | null>;
  resolveIdentity(args: {
    orgId: string; mode: WecomAppMode; code: string; tenantId: string;
  }, state: string): Promise<{ sub: string; linkedAt?: string | null } | Response>;
  checkLink?: (userId: string, scope: WecomSessionScope) => Promise<boolean>;
  verifiedEmail?: (userId: string) => Promise<string | null>;
  now?: () => number;
}) {
  const time = (offset = 0) => new Date((deps.now ?? Date.now)() + offset * 1000).toISOString();
  const invalid = () => new ApiError(400, "validation_failed", "This WeCom login is missing, expired or already used");
  const matchesBinding = async (orgId: string, tenantId: string) =>
    (await deps.bindingForOrg(orgId))?.tenantId === tenantId;
  async function complete(state: string, userId: string | null, linkedAt?: string | null) {
    const handoff = newToken();
    await deps.store.finishCallback(state, {
      handoffHash: hash(handoff), userId, expiresAt: time(HANDOFF_TTL_SECONDS), linkedAt,
    });
    const target = new URL(WECOM_APP_COMPLETE, deps.loginOrigin);
    target.searchParams.set("handoff", handoff);
    return target.href;
  }
  return {
    bindingForOrg: deps.bindingForOrg,
    checkLink: deps.checkLink,
    verifiedEmail: deps.verifiedEmail,
    complete,

    async start(args: {
      appId: string; orgId: string; origin: string; next: string; mode: WecomAppMode; browserNonce: string;
    }) {
      const binding = await deps.bindingForOrg(args.orgId);
      if (!binding) throw new ApiError(403, "forbidden", "The app organization has no WeCom binding");
      const state = newToken();
      await deps.store.create({
        appId: args.appId, orgId: args.orgId, tenantId: binding.tenantId, origin: args.origin,
        next: args.next, mode: args.mode, state, browserHash: hash(args.browserNonce),
        expiresAt: time(WECOM_APP_FLOW_TTL_SECONDS), callbackAt: null, consumedAt: null,
        handoffHash: null, userId: null,
      });
      const params = {
        appId: args.mode === "silent" ? deps.silentSuiteId : deps.qrSuiteId,
        redirectUri: new URL(WECOM_APP_CALLBACK, deps.apiOrigin).href,
        state,
      };
      return args.mode === "silent" ? wecomSilentLoginUrl(params) : wecomLoginUrl(params);
    },

    async callback(state: string | null, code: string | null) {
      if (!state || !tokenPattern.test(state)) throw invalid();
      const flow = await deps.store.claimCallback(state, time());
      if (!flow) throw invalid();

      let userId: string | null = null;
      let linkedAt: string | null | undefined;
      if (code && code.length <= 512) {
        try {
          const user = await deps.resolveIdentity({
            orgId: flow.orgId, mode: flow.mode, code, tenantId: flow.tenantId,
          }, flow.state);
          if (user instanceof Response) return user;
          userId = user.sub;
          linkedAt = user.linkedAt;
        } catch (error) {
          // Provider codes and identity details must stay out of request logs.
          if (!(error instanceof ApiError && error.statusCode === 403)) {
            console.warn("WeCom application identity exchange failed");
          }
        }
      }

      return complete(state, userId, linkedAt);
    },

    async handoff(handoff: string, nonce: string) {
      if (!tokenPattern.test(handoff) || !nonce) return null;
      const flow = await deps.store.readHandoff(hash(handoff), hash(nonce), time());
      if (!flow || !(await matchesBinding(flow.orgId, flow.tenantId))) return null;
      return flow;
    },

    async consume(handoff: string, nonce: string) {
      return deps.store.consumeHandoff(hash(handoff), hash(nonce), time());
    },

    async consumeAppCode(jti: string, expiresAt: number, scope: WecomSessionScope) {
      return deps.store.consumeAppCode(jti, new Date((expiresAt + HANDOFF_TTL_SECONDS) * 1000).toISOString(), scope);
    },
  };
}

export type WecomAppFlow = ReturnType<typeof createWecomAppFlow>;
