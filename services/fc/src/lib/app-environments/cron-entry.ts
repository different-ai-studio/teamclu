import { createHash } from "node:crypto";
import { mintCronTicket, verifyCronTicket } from "../apps-auth-session.js";
import { CRON_JOB_HEADER, CRON_SIGNED_HEADER_NAMES } from "../app-cron-signing.js";

export const CRON_ENTRY_HEADER = "x-teamclu-cron-entry";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Cron accepts at most 64 Ki UTF-16 code units. Bound the clone before reading.
const MAX_BYTES = 3 * 64 * 1024;

function digest(host: string, method: string, path: string, headers: Headers, body: Uint8Array) {
  const signed = [...CRON_SIGNED_HEADER_NAMES].map(name => headers.get(name));
  return createHash("sha256").update(JSON.stringify([host, method, path, signed])).update(body).digest("hex");
}

export async function prepareCronEntry(claimId: string, appId: string, environmentId: string,
  url: URL, method: string, headers: Record<string,string>, body?: string) {
  const hash = digest(url.hostname, method, url.pathname + url.search, new Headers(headers), Buffer.from(body ?? ""));
  headers[CRON_ENTRY_HEADER] = (await mintCronTicket(claimId, appId, environmentId, hash)).token;
}

export async function redeemCronEntry(appId: string, environmentId: string, req: Request, origin: string,
  consume: (claim: string, job: string) => Promise<boolean>) {
  const ticket = await verifyCronTicket(req.headers.get(CRON_ENTRY_HEADER) ?? "", appId, environmentId);
  const job = req.headers.get(CRON_JOB_HEADER);
  if (!ticket || !UUID.test(ticket.claimId) || !job || !UUID.test(job)) return false;
  const length = req.headers.get("content-length");
  if (req.body && (!length || !/^\d+$/.test(length) || Number(length) > MAX_BYTES)) return false;
  const body = new Uint8Array(await req.clone().arrayBuffer());
  if (body.length > MAX_BYTES) return false;
  const url = new URL(req.url);
  const hash = digest(new URL(origin).hostname, req.method, url.pathname + url.search, req.headers, body);
  return ticket.digest === hash && await consume(ticket.claimId, job);
}
