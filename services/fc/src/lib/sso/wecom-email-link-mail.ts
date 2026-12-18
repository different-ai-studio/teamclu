import { createTransport } from "nodemailer";
import { normalizeWecomLinkEmail } from "./wecom-client.js";

export function createWecomEmailDelivery(env: Record<string, string | undefined>) {
  const host = env.WECOM_EMAIL_SMTP_HOST?.trim();
  const user = env.WECOM_EMAIL_SMTP_USER?.trim();
  const pass = env.WECOM_EMAIL_SMTP_PASSWORD;
  const from = normalizeWecomLinkEmail(env.WECOM_EMAIL_SMTP_FROM ?? user ?? "");
  const port = Number(env.WECOM_EMAIL_SMTP_PORT ?? "465");
  if (!host || !user || !pass || !from || ![465, 587].includes(port)) return null;
  const transport = createTransport({
    host, port, secure: port === 465, requireTLS: true,
    auth: { user, pass },
    connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 12_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  const deliverCode = async ({ email, code }: { email: string; code: string }) => {
    await transport.sendMail({
      from: { name: "TeamClu", address: from },
      to: { name: "", address: email },
      subject: "TeamClu 邮箱验证码",
      text: `你的 TeamClu 邮箱验证码是 ${code}。请在 10 分钟内使用。`,
    });
  };
  /** Security notices to an account's own mailbox (owner link / WeCom sign-in). */
  const notify = async ({ email, subject, text }: { email: string; subject: string; text: string }) => {
    await transport.sendMail({
      from: { name: "TeamClu", address: from },
      to: { name: "", address: email },
      subject, text,
    });
  };
  return Object.assign(deliverCode, { notify });
}
