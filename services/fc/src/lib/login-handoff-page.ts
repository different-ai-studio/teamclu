// Lightweight HTML landing page for partner login handoff links
// (`GET /login/:code`). Read-only: it NEVER consumes the code. It tries to
// launch the native app via `teamclu://login?code=...` and offers a one-click
// copy fallback (paste into TeamClu's onboarding invite input) plus a download
// link for official TeamClu.

export type LoginHandoffPageInput =
  | {
      status: "active";
      orgName: string;
      displayName: string;
      deeplink: string;
      willProvisionOrg: boolean;
      downloadUrl: string;
    }
  | {
      status: "expired" | "used" | "invalid";
      downloadUrl?: string;
    };

const INACTIVE_COPY: Record<"expired" | "used" | "invalid", { title: string; detail: string }> = {
  expired: {
    title: "登录链接已过期",
    detail: "该一次性登录链接已超过 3 分钟有效期，请返回 Betly 后台重新生成。",
  },
  used: {
    title: "登录链接已使用",
    detail: "该一次性登录链接已被使用并作废，如需再次登录请返回 Betly 后台重新生成。",
  },
  invalid: {
    title: "登录链接无效",
    detail: "无法识别这条登录链接，请确认链接完整，或返回 Betly 后台重新生成。",
  },
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function jsonForInlineScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function documentHtml(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; }
    body { margin: 0; font-family: "PingFang SC", "Noto Sans SC", "Source Han Sans SC", system-ui, sans-serif; background: #fbfaf7; color: #1a1a14; }
    main { max-width: 28rem; margin: 4rem auto; padding: 1.5rem; background: #fff; border: 1px solid rgba(26,26,20,0.08); border-radius: 16px; }
    h1 { font-size: 1.125rem; margin: 0 0 0.5rem; }
    p { font-size: 0.875rem; line-height: 1.65; color: #3d3c34; margin: 0.5rem 0; }
    .meta { font-size: 0.8125rem; color: #75736a; background: #efece4; padding: 0.65rem 0.85rem; border-radius: 10px; margin: 0.9rem 0; }
    .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 1rem; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 0.5rem 1rem; border-radius: 8px; font: inherit; font-size: 0.875rem; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid rgba(26,26,20,0.12); background: #fff; color: #1a1a14; }
    .btn-primary { background: #e85a4a; border-color: #e85a4a; color: #fff; }
    .hint { font-size: 0.78rem; color: #75736a; margin-top: 0.9rem; }
    .warn { font-size: 0.78rem; color: #a13a2e; margin-top: 0.75rem; }
    #copy-status { font-size: 0.8rem; color: #2f7d4f; min-height: 1.2em; margin-top: 0.5rem; }
  </style>
</head>
<body>
  <main>${body}</main>
</body>
</html>`;
}

export function renderLoginHandoffPage(input: LoginHandoffPageInput): string {
  if (input.status !== "active") {
    const copy = INACTIVE_COPY[input.status];
    return documentHtml(copy.title, `<h1>${escapeHtml(copy.title)}</h1><p>${escapeHtml(copy.detail)}</p>`);
  }

  const orgLabel = input.orgName || "你的组织";
  const userLabel = input.displayName || "当前账号";
  const deeplinkJs = jsonForInlineScript(input.deeplink);
  const provisionNote = input.willProvisionOrg
    ? `<p class="hint">首次登录将自动为「${escapeHtml(orgLabel)}」开通 TeamClu 工作空间。</p>`
    : "";

  const body = `
    <h1>正在打开 TeamClu 登录</h1>
    <div class="meta">
      <div>组织：<strong>${escapeHtml(orgLabel)}</strong></div>
      <div>身份：<strong>${escapeHtml(userLabel)}</strong></div>
    </div>
    ${provisionNote}
    <div class="actions">
      <a class="btn btn-primary" id="open-app" href="${escapeHtml(input.deeplink)}">在 TeamClu 中打开</a>
      <button type="button" class="btn" id="copy-link">复制登录链接</button>
    </div>
    <p id="copy-status"></p>
    <p class="hint">如果浏览器没有自动唤起，点击「复制登录链接」，打开 TeamClu 客户端后粘贴到引导页的邀请输入框即可完成登录。<a href="${escapeHtml(input.downloadUrl)}" target="_blank" rel="noopener noreferrer">尚未安装官方 TeamClu？前往下载</a></p>
    <p class="warn">安全提示：此链接代表您的个人登录凭证，仅 3 分钟内单次有效，请勿转发给他人。</p>
    <script>
      const deeplink = ${deeplinkJs};
      const statusEl = document.getElementById("copy-status");
      document.getElementById("copy-link").addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(deeplink);
          statusEl.textContent = "已复制登录链接，粘贴到 TeamClu 输入框即可登录。";
        } catch {
          statusEl.textContent = "复制失败，请长按或右键复制「在 TeamClu 中打开」按钮链接。";
        }
      });
      setTimeout(() => { window.location.href = deeplink; }, 120);
    </script>
  `;
  return documentHtml(`登录 TeamClu · ${orgLabel}`, body);
}
