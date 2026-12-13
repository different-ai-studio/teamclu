import type { CapabilityPackLoginMode } from "@/lib/backend/cloud-api/capability-packs";

const URL_RE = /https?:\/\/[^\s"'<>`]+/g;
const TRAILING_PUNCTUATION_RE = /[.,;:!?)\]}>'"]+$/;
/** GitHub / Google / Cloudflare style user codes: `ABCD-1234`, `WDJB-MJHT-AB12`. */
const DEVICE_CODE_RE = /\b[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+\b/;

/** Distinct http(s) links in CLI output, in the order they first appear. */
export function extractLoginLinks(output: string): string[] {
  const seen = new Set<string>();
  for (const match of output.match(URL_RE) ?? []) {
    const url = match.replace(TRAILING_PUNCTUATION_RE, "");
    if (url.length > "https://".length) seen.add(url);
  }
  return [...seen];
}

/** The first thing in the output that looks like a device-flow user code. */
export function extractDeviceCode(output: string): string | null {
  for (const line of output.split("\n")) {
    const withoutUrls = line.replace(URL_RE, " ");
    const match = withoutUrls.match(DEVICE_CODE_RE);
    if (match) return match[0];
  }
  return null;
}

/**
 * Split a form field into argv. Whitespace separates arguments; double quotes
 * keep spaces inside one. There is no shell behind this, so nothing else is
 * special.
 */
export function splitArgv(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let pending = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      pending = true;
    } else if (!quoted && /\s/.test(ch)) {
      if (pending) out.push(current);
      current = "";
      pending = false;
    } else {
      current += ch;
      pending = true;
    }
  }
  if (pending) out.push(current);
  return out.filter((arg) => arg.length > 0);
}

/** Inverse of `splitArgv` for prefilling a field. */
export function joinArgv(args: readonly string[]): string {
  return args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ");
}

/** What the create form needs per mode, matching the catalog's validation. */
export function loginFieldsFor(mode: CapabilityPackLoginMode): {
  needsLoginArgs: boolean;
  needsLoginCheck: boolean;
  allowsLoginCheck: boolean;
} {
  switch (mode) {
    case "none":
      return { needsLoginArgs: false, needsLoginCheck: false, allowsLoginCheck: false };
    case "token":
      return { needsLoginArgs: false, needsLoginCheck: false, allowsLoginCheck: true };
    default:
      return { needsLoginArgs: true, needsLoginCheck: true, allowsLoginCheck: true };
  }
}

export const QR_FLAG = "--output-qrcode";

/**
 * Login argv as the catalog will accept it: a QR login gets the trailing
 * `--output-qrcode` the daemon fills in, and a mode with no login drops any
 * argv that was typed before the mode changed.
 */
export function normalizeLoginArgs(mode: CapabilityPackLoginMode, args: string[]): string[] {
  if (!loginFieldsFor(mode).needsLoginArgs) return [];
  if (mode === "qrcode" && args[args.length - 1] !== QR_FLAG) return [...args, QR_FLAG];
  return args;
}
