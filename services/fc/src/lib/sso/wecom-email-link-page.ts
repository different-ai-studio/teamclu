import { esc, page, type PageApp } from "../apps-auth-page.js";

type EmailLinkPage = {
  csrfToken: string;
  app?: PageApp;
  error?: keyof typeof errorMessages;
} & (
  | { step: "email"; prefill?: string; canFetchWecomEmail: boolean; authorizationUrl?: string }
  | { step: "code"; email: string; challenge: string }
  | { step: "register"; email: string; proof: string }
);

const errorMessages = {
  business_email_missing: "没有从企业微信获取到企业邮箱，请填写你的邮箱。",
  account_already_linked: "这个 TeamClu 账号已经绑定了另一个企业微信。请先使用邮箱登录，在账号设置中管理原绑定。",
  invalid_code: "验证码无效或已过期，请重新输入或获取验证码。",
  invalid_email: "请输入有效的邮箱地址。",
  retry_send: "暂时无法发送验证码，请稍后重试。",
  account_unavailable: "这个邮箱对应的 TeamClu 账号不能关联企业微信。请确认它是本组织成员的账号，且没有其他组织的角色；如有疑问请联系组织管理员。",
  account_owner: "组织所有者账号不能关联企业微信，请继续使用邮箱验证码登录 TeamClu。管理员和普通成员可以关联。",
} as const;

const COPY_AUTHORIZATION_LINK = `
  const link = document.getElementById("wecom-authorization-link");
  const button = document.getElementById("copy-wecom-authorization-link");
  const status = document.getElementById("copy-wecom-authorization-status");
  button.hidden = false;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link.href);
      status.textContent = "已复制";
    } catch {
      status.textContent = "无法自动复制，请右键授权链接并选择复制链接地址。";
    }
  });
`;

export function renderWecomEmailLinkPage(state: EmailLinkPage): Response {
  const title = "关联 TeamClu 账号";
  const csrf = `<input type="hidden" name="csrf" value="${esc(state.csrfToken)}">`;
  const message = state.error ? `<p class="err" role="alert">${errorMessages[state.error]}</p>` : "";
  if (state.step === "register") {
    const title = "注册 TeamClu 账号";
    return page(title,
      `<h1>${title}</h1><p class="sub">邮箱 <strong>${esc(state.email)}</strong> 已验证。注册后，此账号会关联到当前企业微信身份。</p>` +
      `<p class="sub">如果应用需要组织成员身份，请在 TeamClu 中接受组织邀请。还没安装？` +
      `<a href="https://teamclu.ai/" target="_blank" rel="noopener noreferrer">前往官网下载 TeamClu</a>。</p>` +
      `<form method="post" action="/v1/auth/sso/wecom/email/create">${csrf}` +
      `<input type="hidden" name="proof" value="${esc(state.proof)}">` +
      `<button class="btn btn-primary" type="submit">确认注册</button></form>` +
      `<a class="link" href="/v1/auth/sso/wecom/email">更换邮箱</a>`,
      200, { app: state.app });
  }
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
    ? `<div class="note"><p>把<a id="wecom-authorization-link" href="${esc(state.authorizationUrl)}" rel="noreferrer">授权链接</a>发给自己，在手机企业微信打开。授权后回到电脑<a href="/v1/auth/sso/wecom/email">刷新邮箱</a>。</p>` +
      `<button id="copy-wecom-authorization-link" class="link" type="button" hidden>复制授权链接</button> ` +
      `<span id="copy-wecom-authorization-status" role="status"></span></div>` +
      `<script>${COPY_AUTHORIZATION_LINK}</script>`
    : "";
  return page(title, `<h1>${title}</h1>${message}${handoff}${form}`, 200, { app: state.app });
}

export function renderWecomDesktopLinkComplete(callback?: string): Response {
  const button = callback
    ? `<a class="btn btn-primary" href="${esc(callback)}" target="_blank" rel="noopener noreferrer">继续登录 Desktop</a>`
    : "";
  const next = callback
    ? "如果 Desktop 没有登录成功，请回到 Desktop 重新扫码。"
    : "本次登录已结束，请回到 Desktop 重新扫码。";
  return page("企业微信已绑定",
    `<h1>企业微信已绑定</h1><p class="sub">${next}无需再次验证邮箱。</p>${button}`);
}
