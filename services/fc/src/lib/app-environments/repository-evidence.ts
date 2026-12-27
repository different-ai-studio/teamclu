import type { Snapshot } from "./classify.js";
export type Lookup =
  | "untrusted_host"
  | "external"
  | "not_found"
  | "no_head"
  | "forbidden"
  | "timeout"
  | "server"
  | "transport"
  | "invalid_response";
export type RepositoryEvidence = Snapshot["repository"] & { reason?: Lookup };
