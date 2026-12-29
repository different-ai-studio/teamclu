/** Server-resolved identity. A function name alone can survive a recreation. */
export type FcTarget = {
  accountId: string;
  region: string;
  appId: string;
  environmentId: string;
  functionName: string;
  functionId: string;
};

export type VersionRef = { target: FcTarget; versionId: string };
export type SwitchIntent = { operationId: string; from: string | null; to: string };
