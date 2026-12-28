import { createHash, randomBytes } from "node:crypto";
import { CRON_JOB_HEADER, CRON_SIGNED_HEADER_NAMES } from "../app-cron-signing.js";

export const CRON_ENTRY_HEADER = "x-teamclu-cron-entry";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// Cron accepts at most 64 Ki UTF-16 code units. Bound the clone before reading.
const MAX_BYTES = 3 * 64 * 1024;

function digest(proof: string, host: string, method: string, path: string, headers: Headers, body: Uint8Array) {
  const signed = [...CRON_SIGNED_HEADER_NAMES].map(name => headers.get(name));
  return createHash("sha256").update(JSON.stringify([proof, host, method, path, signed])).update(body).digest("hex");
}

export function prepareCronEntry(claimId: string, url: URL, method: string, headers: Record<string,string>, body?: string) {
  const proof = claimId + "." + randomBytes(32).toString("hex");
  headers[CRON_ENTRY_HEADER] = proof;
  return digest(proof, url.hostname, method, url.pathname + url.search, new Headers(headers), Buffer.from(body ?? ""));
}

export async function redeemCronEntry(db: any, appId: string, environmentId: string, req: Request, origin: string) {
  const proof = req.headers.get(CRON_ENTRY_HEADER) ?? "";
  const [claim, secret] = proof.split(".");
  const job = req.headers.get(CRON_JOB_HEADER);
  if (proof.length !== 101 || !UUID.test(claim) || !/^[a-f0-9]{64}$/.test(secret) || !job || !UUID.test(job)) return false;
  const length = req.headers.get("content-length");
  if (req.body && (!length || !/^\d+$/.test(length) || Number(length) > MAX_BYTES)) return false;
  const body = new Uint8Array(await req.clone().arrayBuffer());
  if (body.length > MAX_BYTES) return false;
  const url = new URL(req.url);
  const {data, error} = await db.rpc("redeem_cron_entry", {
    p_claim: claim, p_app: appId, p_environment: environmentId, p_job: job,
    p_digest: digest(proof, new URL(origin).hostname, req.method, url.pathname + url.search, req.headers, body),
  });
  return !error && data === true;
}
