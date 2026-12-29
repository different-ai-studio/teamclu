import { isEnvironmentRepositoryId } from "../app-platform/deps.js";
import { ApiError } from "../http-utils.js";
import type { ReleaseManifest, SourcePin } from "../repository-contract.js";
import { isBindingRevision } from "./access.js";
import { validEnvironmentBranch } from "./create.js";

const sha = /^sha256:[0-9a-f]{64}$/;
const git = /^[0-9a-f]{40}$/;
const zip = /^(oss:\/\/[a-z0-9.-]+\/)?[A-Za-z0-9_-][A-Za-z0-9._/-]*$/;
const image = /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$/;
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);

function invalid(): never {
  throw new ApiError(400, "validation_failed", "Invalid release evidence");
}

function exact(value: object, keys: string[]) {
  if (!value || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) invalid();
}

export function validateSource(pin: SourcePin, appId: string, environmentId: string) {
  exact(pin, ["appId", "appEnvironmentId", "repositoryId", "branch", "bindingRevision", "commitSha", "treeSha"]);
  if (pin.appId !== appId || pin.appEnvironmentId !== environmentId || !isBindingRevision(pin.bindingRevision)
    || !isEnvironmentRepositoryId(pin.repositoryId)
    || typeof pin.branch !== "string" || !validEnvironmentBranch(pin.branch)
    || !matches(pin.commitSha, git) || !matches(pin.treeSha, git)) invalid();
}

// The database hashes JSONB in a fixed order after checking the sorted key
// list. Do not include an upload URL, operation token or environment values.
export function normalizeRelease(m: ReleaseManifest, appId: string, environmentId: string): ReleaseManifest {
  exact(m, ["source", "buildInputDigest", "declarationDigest", "migrationDigest", "artifact", "configKeys"]);
  validateSource(m.source, appId, environmentId);
  exact(m.artifact, ["kind", "locator", "digest"]);
  const { kind, locator, digest } = m.artifact;
  if (![m.buildInputDigest, m.declarationDigest, m.migrationDigest, digest].every(d => matches(d, sha))
    || !(kind === "zip" && matches(locator, zip)
      || kind === "container" && matches(locator, image) && locator.endsWith("@" + digest))
    || /(^|\/)\.{1,2}(\/|$)/.test(locator)
    || !Array.isArray(m.configKeys) || new Set(m.configKeys).size !== m.configKeys.length
    || m.configKeys.some(k => !matches(k, /^[A-Za-z_][A-Za-z0-9_]*$/))) invalid();
  return { ...m, configKeys: [...m.configKeys].sort() };
}
