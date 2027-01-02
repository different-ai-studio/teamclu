import type { CloudApiClient } from "@/lib/backend/cloud-api/http";

/** A skill already in the team registry, pinned to one version. */
export interface CapabilityPackSkill {
  slug: string;
  version: number;
}

/**
 * How a member signs a connector in. `qrcode` / `browser` / `device_code`
 * run `loginArgs` on this machine; `token` reads a credential from an
 * environment variable; `none` has no login.
 */
export type CapabilityPackLoginMode = "none" | "qrcode" | "browser" | "device_code" | "token";

export const CAPABILITY_PACK_LOGIN_MODES: readonly CapabilityPackLoginMode[] = [
  "none",
  "qrcode",
  "browser",
  "device_code",
  "token",
];

export function isInteractiveLoginMode(mode: CapabilityPackLoginMode): boolean {
  return mode === "qrcode" || mode === "browser" || mode === "device_code";
}

export type CapabilityPackInstallPolicy = "opt_in" | "org_required";

/**
 * A CLI the member's daemon installs with its managed Node.
 * `lockedVersion` is exact. The daemon does not upgrade it on its own.
 */
export interface CapabilityPackConnector {
  id?: string;
  key: string;
  npmPackage: string;
  lockedVersion: string;
  detectBin: string;
  detectArgs: string[];
  minVersion: string;
  loginCheckArgs: string[];
  loginArgs: string[];
  /** Optional CLI argv for automatic non-interactive stdin grant login. */
  bootstrapLoginArgs?: string[];
  /** Static non-sensitive env vars injected when running this CLI. */
  runtimeEnv?: Record<string, string>;
  loginMode: CapabilityPackLoginMode;
  source: "npm";
  registryUrl: string | null;
}

export interface CapabilityPackKnowledgeMount {
  mountKey: string;
  title: string;
  objectPath: string;
  contentHash: string;
  size: number;
  mountPath?: string;
}

export interface CapabilityPackKnowledgeSeed {
  seedKey: string;
  title: string;
  targetPrefix: string;
  objectPath: string;
  contentHash: string;
  size: number;
}

export interface CapabilityPack {
  id: string;
  teamId: string;
  slug: string;
  displayName: string;
  summary: string;
  skills: CapabilityPackSkill[];
  connectors: CapabilityPackConnector[];
  knowledgeMounts?: CapabilityPackKnowledgeMount[];
  knowledgeSeeds?: CapabilityPackKnowledgeSeed[];
  /** The calling member recorded an install. The CLI may still be missing locally. */
  installed: boolean;
  /** Non-null when projected from a registered SaaS partner catalog (read-only on team side). */
  managedByPartner?: string | null;
  installPolicy?: CapabilityPackInstallPolicy;
  revision?: number | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function isPartnerManagedPack(
  pack: Pick<CapabilityPack, "managedByPartner"> | null | undefined,
): boolean {
  return Boolean(pack?.managedByPartner && pack.managedByPartner.trim().length > 0);
}

export function isOrgRequiredPack(
  pack: Pick<CapabilityPack, "managedByPartner" | "installPolicy"> | null | undefined,
): boolean {
  return isPartnerManagedPack(pack) && pack?.installPolicy === "org_required";
}

export interface CapabilityPackWrite {
  slug?: string;
  displayName?: string;
  summary?: string;
  skills?: CapabilityPackSkill[];
  connectors?: CapabilityPackConnector[];
}

export interface CapabilityPackInstall {
  id: string;
  teamId: string;
  actorId: string;
  packId: string;
  slug: string;
  installedAt: string | null;
}

export interface CapabilityPacksBackend {
  listCapabilityPacks(teamId: string): Promise<CapabilityPack[]>;
  getCapabilityPack(teamId: string, slug: string): Promise<CapabilityPack>;
  createCapabilityPack(teamId: string, input: CapabilityPackWrite): Promise<CapabilityPack>;
  updateCapabilityPack(teamId: string, slug: string, patch: CapabilityPackWrite): Promise<CapabilityPack>;
  deleteCapabilityPack(teamId: string, slug: string): Promise<void>;
  installCapabilityPack(teamId: string, slug: string): Promise<CapabilityPackInstall>;
  uninstallCapabilityPack(teamId: string, slug: string): Promise<void>;
}

export function createCapabilityPacksModule(client: CloudApiClient): CapabilityPacksBackend {
  const base = (teamId: string) => `/v1/teams/${encodeURIComponent(teamId)}/capability-packs`;
  const one = (teamId: string, slug: string) => `${base(teamId)}/${encodeURIComponent(slug)}`;

  return {
    async listCapabilityPacks(teamId) {
      const out = await client.get<{ items: CapabilityPack[] }>(base(teamId));
      return out.items ?? [];
    },
    async getCapabilityPack(teamId, slug) {
      return client.get<CapabilityPack>(one(teamId, slug));
    },
    async createCapabilityPack(teamId, input) {
      return client.post<CapabilityPack>(base(teamId), input);
    },
    async updateCapabilityPack(teamId, slug, patch) {
      return client.patch<CapabilityPack>(one(teamId, slug), patch);
    },
    async deleteCapabilityPack(teamId, slug) {
      await client.delete<void>(one(teamId, slug));
    },
    async installCapabilityPack(teamId, slug) {
      return client.put<CapabilityPackInstall>(`${one(teamId, slug)}/install`, {});
    },
    async uninstallCapabilityPack(teamId, slug) {
      await client.delete<void>(`${one(teamId, slug)}/install`);
    },
  };
}
