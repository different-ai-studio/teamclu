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

const VERIFICATION_FIELD_RE =
  /"(verification_uri_complete|verification_url|verification_uri)"\s*:\s*"((?:\\.|[^"\\])*)"/g;

/** A device-authorization link, as opposed to a documentation URL in the same output. */
export function isDeviceVerificationUrl(url: string): boolean {
  return /user_code=|\/device(?:\/|$|\?)/.test(url);
}

/**
 * The URL a device-flow QR should encode.
 *
 * Feishu prints `verification_uri_complete` and then a long agent hint. The
 * structured field wins over later documentation links. Plain text uses the
 * device-verification link when one is present, otherwise the first link.
 */
export function verificationQrUrl(output: string): string | null {
  const ranked = new Map<string, string>();
  for (const match of output.matchAll(VERIFICATION_FIELD_RE)) {
    const field = match[1];
    if (!field || ranked.has(field)) continue;
    try {
      const url = JSON.parse(`"${match[2]}"`) as unknown;
      if (typeof url === "string" && /^https?:\/\//.test(url)) ranked.set(field, url);
    } catch {
      // A broken escape in CLI output is ignored; the plain link is the fallback.
    }
  }
  const structured =
    ranked.get("verification_uri_complete") ??
    ranked.get("verification_url") ??
    ranked.get("verification_uri");
  if (structured) return structured;
  const links = extractLoginLinks(output);
  return links.find(isDeviceVerificationUrl) ?? links[0] ?? null;
}

/**
 * The latest short status line in a login transcript.
 *
 * The verification URL and the long agent instructions are not a status.
 * Callers show this under the QR so a scan that is still waiting, or a
 * poll error, is visible.
 */
export function loginStatusLine(output: string): string | null {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (/^https?:\/\//.test(line)) continue;
    if (line.length > 160) continue;
    if (line.includes("[AI agent]") || line.includes("MUST generate QR") || line.includes("--no-wait")) {
      continue;
    }
    return line;
  }
  return null;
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
