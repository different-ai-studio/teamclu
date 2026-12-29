import type { ReleaseManifest } from "../repository-contract.js";
import { uuid } from "./inventory.js";

export type ZipArtifact = Extract<ReleaseManifest["artifact"], { kind: "zip" }>;

const fields = ["kind", "locator", "digest", "versionId", "crc64", "size"];
const location = /^oss:\/\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\/app-releases\/([^/]+)\/([^/]+)\/[a-f0-9]{64}\/code\.zip$/;

export function isZipArtifact(value: unknown): value is ZipArtifact {
  if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length ||
      !fields.every(field => Object.hasOwn(value, field))) return false;
  const { kind, locator, digest, versionId, crc64, size } = value as Record<string, unknown>;
  const match = typeof locator === "string" && location.exec(locator);
  return kind === "zip" && !!match && uuid.test(match[2]) && uuid.test(match[3]) &&
    typeof digest === "string" && /^sha256:[a-f0-9]{64}$/.test(digest) &&
    typeof versionId === "string" && versionId !== "null" && /^[!-~]{1,1024}$/.test(versionId) &&
    typeof size === "number" && Number.isSafeInteger(size) && size > 0 &&
    typeof crc64 === "string" && /^(0|[1-9][0-9]{0,19})$/.test(crc64) &&
    BigInt(crc64) <= 18446744073709551615n;
}

// Recovery can change the physical object's random suffix. It cannot change
// the bucket, app, attempt or evidence recorded when sealing the release.
export function validArchiveSource(bucket: string, key: string, evidence?: ZipArtifact,
  target?: { appId: string; attemptId: string }) {
  if (!isZipArtifact(evidence)) return false;
  const [, originalBucket, appId, attemptId] = location.exec(evidence.locator)!;
  const prefix = `app-releases/${appId}/${attemptId}/`;
  return bucket === originalBucket && (!target || (target.appId === appId && target.attemptId === attemptId)) &&
    typeof key === "string" && key.startsWith(prefix) && /^[a-f0-9]{64}\/code\.zip$/.test(key.slice(prefix.length));
}
