/**
 * Outbound HTTPS for skill approvals.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md §6.2
 *
 * The address is checked inside the socket's own DNS lookup, so the IP that
 * passed the check is the IP the connection uses — resolving once to check and
 * again to connect would let a rebinding name slip through.
 */

import dns from "node:dns";
import https from "node:https";
import net from "node:net";

export type OutboundRequest = { url: string; method: string; headers: Record<string, string>; body?: string };
export type OutboundResponse = { status: number; body: string; truncated: boolean };
export type Send = (req: OutboundRequest) => Promise<OutboundResponse>;

export class OutboundError extends Error {
  kind: "blocked" | "not_sent" | "uncertain";
  constructor(kind: "blocked" | "not_sent" | "uncertain", message: string) {
    super(message);
    this.name = "OutboundError";
    this.kind = kind;
  }
}

export function isBlockedAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === "::" || v === "::1") return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    return /^(fc|fd|fe[89ab]|ff)/.test(v);
  }
  return true;
}

export function readAllowedHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    (env.APPROVAL_EGRESS_ALLOW_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

function guardedLookup(allowed: Set<string>) {
  return (hostname: string, options: any, callback: any) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses: any) => {
      if (err) return callback(err);
      const list: Array<{ address: string; family: number }> = addresses;
      if (!allowed.has(hostname.toLowerCase()) && list.some((a) => isBlockedAddress(a.address))) {
        return callback(new OutboundError("blocked", `${hostname} resolves to a blocked address`));
      }
      if (options?.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

export function sendHttps(
  req: OutboundRequest,
  opts: { allowedHosts?: Set<string>; timeoutMs?: number; maxBytes?: number } = {},
): Promise<OutboundResponse> {
  const allowed = opts.allowedHosts ?? readAllowedHosts();
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 65_536;
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return reject(new OutboundError("not_sent", "invalid url"));
    }
    if (url.protocol !== "https:") return reject(new OutboundError("not_sent", "only https is allowed"));
    if (net.isIP(url.hostname) && isBlockedAddress(url.hostname) && !allowed.has(url.hostname)) {
      return reject(new OutboundError("blocked", `${url.hostname} is a blocked address`));
    }
    let connected = false;
    const r = https.request(
      url,
      { method: req.method, headers: req.headers, lookup: guardedLookup(allowed) as any, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on("data", (c: Buffer) => {
          if (truncated) return;
          size += c.length;
          if (size > maxBytes) {
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        const done = () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), truncated });
        res.on("end", done);
        res.on("close", done);
      },
    );
    r.on("socket", (s) => s.once("secureConnect", () => (connected = true)));
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", (err) => {
      if (err instanceof OutboundError) return reject(err);
      reject(new OutboundError(connected ? "uncertain" : "not_sent", err.message));
    });
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}
