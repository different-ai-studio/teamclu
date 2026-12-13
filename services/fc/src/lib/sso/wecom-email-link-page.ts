import { esc, page, type PageApp } from "../apps-auth-page.js";

type EmailLinkPage = {
  csrfToken: string;
  app?: PageApp;
  error?: keyof typeof errorMessages;
} & (
  | { step: "email"; prefill?: string; canFetchWecomEmail: boolean; authorizationUrl?: string }
  | { step: "code"; email: string; challenge: string }
);

const errorMessages = {
  business_email_missing: "没有从企业微信获取到企业邮箱，请填写你的邮箱。",
  account_already_linked: "这个 TeamClu 账号已经绑定了另一个企业微信。请先使用邮箱登录，在账号设置中管理原绑定。",
  invalid_code: "验证码无效或已过期，请重新输入或获取验证码。",
  invalid_email: "请输入有效的邮箱地址。",
  retry_send: "暂时无法发送验证码，请稍后重试。",
  account_unavailable: "这个邮箱暂时无法关联，请检查账号所属组织后重试。",
} as const;

export function renderWecomEmailLinkPage(state: EmailLinkPage): Response {
  const title = "关联 TeamClu 账号";
  const csrf = `<input type="hidden" name="csrf" value="${esc(state.csrfToken)}">`;
  const message = state.error ? `<p class="err" role="alert">${errorMessages[state.error]}</p>` : "";
  const form = state.step === "email"
    ? `<form method="post" action="/v1/auth/sso/wecom/email/send">${csrf}` +
      `<label class="field"><span>邮箱</span><input name="email" type="email" autocomplete="email" ` +
      `inputmode="email" maxlength="254" required value="${esc(state.prefill ?? "")}"></label>` +
      `<button class="btn btn-primary" type="submit">获取验证码</button></form>` +
      (state.canFetchWecomEmail
        ? `<form method="post" action="/v1/auth/sso/wecom/email/prefill">${csrf}` +
          `<button class="link" type="submit">自动获取企微邮箱</button></form>`
        : "")
    : `<p class="eyebrow">验证码邮箱 <strong>${esc(state.email)}</strong></p>` +
      `<form method="post" action="/v1/auth/sso/wecom/email/verify">${csrf}` +
      `<input type="hidden" name="challenge" value="${esc(state.challenge)}">` +
      `<label class="field"><span>验证码</span><input name="code" type="text" inputmode="numeric" ` +
      `pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" class="code-input" required></label>` +
      `<button class="btn btn-primary" type="submit">验证并绑定</button></form>` +
      `<div class="row"><a class="link" href="/v1/auth/sso/wecom/email">更换邮箱</a>` +
      `<form method="post" action="/v1/auth/sso/wecom/email/send">${csrf}` +
      `<input type="hidden" name="email" value="${esc(state.email)}">` +
      `<button class="link" type="submit">重新发送</button></form></div>`;
  const handoff = state.step === "email" && state.authorizationUrl
    ? `<p class="note"><a href="${esc(state.authorizationUrl)}" rel="noreferrer">在手机企业微信打开授权链接</a>，授权后返回此页刷新。</p>`
    : "";
  return page(title, `<h1>${title}</h1>${message}${handoff}${form}`, 200, { app: state.app });
}
