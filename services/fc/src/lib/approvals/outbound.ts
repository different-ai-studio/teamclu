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

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function ipv4FromMapped(groups: number[]): string | null {
  if (groups.length !== 8) return null;
  const mapped =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
  const compatible =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 &&
    !(groups[6] === 0 && (groups[7] === 0 || groups[7] === 1));
  if (!mapped && !compatible) return null;
  return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
}

function parseIPv6Groups(ip: string): number[] | null {
  const v = ip.toLowerCase();
  let head = v;
  let tail: number[] = [];
  const lastColon = v.lastIndexOf(":");
  if (lastColon !== -1 && v.includes(".", lastColon)) {
    const dotted = v.slice(lastColon + 1);
    if (!net.isIPv4(dotted)) return null;
    const [a, b, c, d] = dotted.split(".").map(Number);
    tail = [(a << 8) | b, (c << 8) | d];
    head = v.slice(0, lastColon);
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const out: number[] = [];
    for (const part of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    if (!groups) return null;
    groups.push(...tail);
    return groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right) return null;
  right.push(...tail);
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...Array(fill).fill(0), ...right];
}

function isBlockedIPv4(ip: string): boolean {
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

export function isBlockedAddress(ip: string): boolean {
  const host = stripBrackets(ip);
  if (net.isIPv4(host)) return isBlockedIPv4(host);
  if (net.isIPv6(host)) {
    const groups = parseIPv6Groups(host);
    if (!groups) return true;
    const mapped = ipv4FromMapped(groups);
    if (mapped) return isBlockedIPv4(mapped);
    if (groups.every((g) => g === 0) || (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1)) {
      return true;
    }
    const first = groups[0];
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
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

const approvalAgent = new https.Agent({ keepAlive: false });

export function sendHttps(
  req: OutboundRequest,
  opts: {
    allowedHosts?: Set<string>;
    timeoutMs?: number;
    maxBytes?: number;
    ca?: string | Buffer | Array<string | Buffer>;
    agent?: https.Agent;
  } = {},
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
    const literal = stripBrackets(url.hostname);
    if (net.isIP(literal) && isBlockedAddress(literal) && !allowed.has(literal) && !allowed.has(url.hostname)) {
      return reject(new OutboundError("blocked", `${url.hostname} is a blocked address`));
    }
    let connected = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const fail = (err: unknown) => {
      if (err instanceof OutboundError) return settle(() => reject(err));
      const message = err instanceof Error ? err.message : String(err);
      settle(() => reject(new OutboundError(connected ? "uncertain" : "not_sent", message)));
    };
    const r = https.request(
      url,
      {
        method: req.method,
        headers: req.headers,
        lookup: guardedLookup(allowed) as any,
        agent: opts.agent ?? approvalAgent,
        ca: opts.ca,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        let ended = false;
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
        const succeed = () =>
          settle(() =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), truncated }),
          );
        res.on("end", () => {
          ended = true;
          succeed();
        });
        res.on("error", fail);
        res.on("close", () => {
          if (truncated) return succeed();
          if (!ended) fail(new Error("response truncated"));
        });
      },
    );
    r.on("socket", (s) => {
      if (r.reusedSocket) connected = true;
      s.once("secureConnect", () => {
        connected = true;
      });
    });
    timer = setTimeout(() => r.destroy(new Error("timeout")), timeoutMs);
    r.on("error", fail);
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}
