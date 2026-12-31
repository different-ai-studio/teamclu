// Landing page for a device-login QR code scanned by something other than the
// mobile app (#2322): WeChat, WeCom, or the system camera. The QR payload is
// `<api origin>/device-login?code=…` so those scanners land here instead of
// showing a bare custom-scheme string.
//
// The page never claims the code: link previewers and WeChat's URL check fetch
// it too, and a claim burns the code. It only explains what to do and, outside
// WeChat/WeCom (whose in-app browsers block custom schemes), offers a button to
// hand the code to an installed app.
import { deviceLoginAppUrl, isDeviceLoginSecret } from "./device-login.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** WeChat and WeCom in-app browsers: custom URL schemes do not open there. */
export function isWeChatBrowser(userAgent: string | null | undefined): boolean {
  return /MicroMessenger|wxwork/i.test(userAgent ?? "");
}

export function renderDeviceLoginPage(args: {
  code: string | null;
  server?: string | null;
  userAgent?: string | null;
}): {
  status: number;
  html: string;
} {
  const valid = isDeviceLoginSecret(args.code);
  const inWeChat = isWeChatBrowser(args.userAgent);
  const steps = `<ol>
      <li>在手机上安装并打开 App</li>
      <li>在登录页点「扫码登录」</li>
      <li>扫描电脑上的二维码，再在电脑上点「确认登录」</li>
    </ol>`;
  let body: string;
  if (!valid) {
    body = `<h1>二维码无效</h1><p>请在电脑上重新打开登录二维码。</p>`;
  } else if (inWeChat) {
    body = `<h1>请用 App 扫码登录</h1>
    <p>微信和企业微信不能直接完成登录。</p>
    ${steps}`;
  } else {
    const appUrl = escapeHtml(deviceLoginAppUrl(args.code, args.server));
    body = `<h1>在手机上登录</h1>
    <p>已安装 App？点下面的按钮打开 App 继续登录。</p>
    <a class="button" href="${appUrl}">打开 App</a>
    <p class="muted">还没有安装？</p>
    ${steps}`;
  }
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <meta name="referrer" content="no-referrer">
  <title>扫码登录</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font-family: "PingFang SC", "Noto Sans SC", system-ui, sans-serif; background: #fbfaf7; color: #1a1a14; }
    main { max-width: 26rem; margin: 3rem auto; padding: 1.5rem; background: #fff; border-radius: 16px; }
    h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
    p, li { font-size: 0.9375rem; line-height: 1.7; color: #3d3c34; }
    ol { padding-left: 1.25rem; margin: 0.25rem 0 0; }
    .muted { margin-top: 1.25rem; color: #6b695f; }
    .button { display: inline-block; margin-top: 0.25rem; padding: 0.55rem 1.1rem; border-radius: 10px; background: #e85a4a; color: #fff; font-weight: 600; text-decoration: none; }
    @media (prefers-color-scheme: dark) {
      body { background: #1d1c1a; color: #ece9e2; }
      main { background: #262522; }
      p, li { color: #c9c5bc; }
      .muted { color: #a19d94; }
    }
  </style>
</head>
<body>
  <main>${body}</main>
</body>
</html>`;
  return { status: valid ? 200 : 404, html };
}
