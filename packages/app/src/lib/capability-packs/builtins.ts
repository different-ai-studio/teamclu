import type { CapabilityPack, CapabilityPackWrite } from "@/lib/backend/cloud-api/capability-packs";
import {
  BAIDU_DRIVE_PACK_SLUG,
  mergeBaiduDriveSkillPins,
  resolveBaiduDriveCapabilityPack,
} from "@/lib/capability-packs/baidu-drive";
import {
  CANVA_PACK_SLUG,
  mergeCanvaSkillPins,
  resolveCanvaCapabilityPack,
} from "@/lib/capability-packs/canva";
import {
  DOUYIN_PACK_SLUG,
  mergeDouyinSkillPins,
  resolveDouyinCapabilityPack,
} from "@/lib/capability-packs/douyin";
import {
  ELEVENLABS_PACK_SLUG,
  mergeElevenlabsSkillPins,
  resolveElevenlabsCapabilityPack,
} from "@/lib/capability-packs/elevenlabs";
import {
  FEISHU_PACK_SLUG,
  mergeFeishuSkillPins,
  resolveFeishuCapabilityPack,
  type RegistrySkillVersion,
} from "@/lib/capability-packs/feishu";
import {
  LINEAR_PACK_SLUG,
  mergeLinearSkillPins,
  resolveLinearCapabilityPack,
} from "@/lib/capability-packs/linear";
import {
  mergeNotionSkillPins,
  NOTION_PACK_SLUG,
  resolveNotionCapabilityPack,
} from "@/lib/capability-packs/notion";
import {
  JIANYING_PACK_SLUG,
  mergeJianyingSkillPins,
  resolveJianyingCapabilityPack,
} from "@/lib/capability-packs/jianying";
import {
  JIMENG_PACK_SLUG,
  mergeJimengSkillPins,
  resolveJimengCapabilityPack,
} from "@/lib/capability-packs/jimeng";
import {
  KLING_PACK_SLUG,
  mergeKlingSkillPins,
  resolveKlingCapabilityPack,
} from "@/lib/capability-packs/kling";
import {
  LIBTV_PACK_SLUG,
  mergeLibtvSkillPins,
  resolveLibtvCapabilityPack,
} from "@/lib/capability-packs/libtv";
import {
  MEITU_PACK_SLUG,
  mergeMeituSkillPins,
  resolveMeituCapabilityPack,
} from "@/lib/capability-packs/meitu";
import {
  MINIMAX_PACK_SLUG,
  mergeMinimaxSkillPins,
  resolveMinimaxCapabilityPack,
} from "@/lib/capability-packs/minimax";
import {
  mergeOpsMcpSkillPins,
  OPS_MCP_PACK_SLUG,
  resolveOpsMcpCapabilityPack,
} from "@/lib/capability-packs/ops-mcp";
import {
  mergeQuarkSkillPins,
  QUARK_PACK_SLUG,
  resolveQuarkCapabilityPack,
} from "@/lib/capability-packs/quarkclouddrive";
import {
  mergeWecomSkillPins,
  resolveWecomCapabilityPack,
  WECOM_PACK_SLUG,
} from "@/lib/capability-packs/wecom";
import {
  mergeViduSkillPins,
  resolveViduCapabilityPack,
  VIDU_PACK_SLUG,
} from "@/lib/capability-packs/vidu";
import {
  mergeXiaohongshuSkillPins,
  resolveXiaohongshuCapabilityPack,
  XIAOHONGSHU_PACK_SLUG,
} from "@/lib/capability-packs/xiaohongshu";
import {
  mergeZhihuSkillPins,
  resolveZhihuCapabilityPack,
  ZHIHU_PACK_SLUG,
} from "@/lib/capability-packs/zhihu";

type PinnedSkill = { slug: string; version: number };

export interface BuiltinSkillGaps {
  skills: PinnedSkill[];
  missingFromRegistry: string[];
  unpinnedSlugs: string[];
}

interface BuiltinPack {
  slug: string;
  resolve: (registry: readonly RegistrySkillVersion[]) => {
    pack: CapabilityPackWrite;
    missingSkillSlugs: string[];
  };
  merge: (pinned: readonly PinnedSkill[], registry: readonly RegistrySkillVersion[]) => BuiltinSkillGaps;
}

/**
 * Official packs an owner or admin can add from the catalog. Members only
 * see a pack after it is in the team catalog.
 */
const BUILTIN_PACKS: readonly BuiltinPack[] = [
  { slug: WECOM_PACK_SLUG, resolve: resolveWecomCapabilityPack, merge: mergeWecomSkillPins },
  { slug: FEISHU_PACK_SLUG, resolve: resolveFeishuCapabilityPack, merge: mergeFeishuSkillPins },
  { slug: OPS_MCP_PACK_SLUG, resolve: resolveOpsMcpCapabilityPack, merge: mergeOpsMcpSkillPins },
  { slug: DOUYIN_PACK_SLUG, resolve: resolveDouyinCapabilityPack, merge: mergeDouyinSkillPins },
  {
    slug: XIAOHONGSHU_PACK_SLUG,
    resolve: resolveXiaohongshuCapabilityPack,
    merge: mergeXiaohongshuSkillPins,
  },
  { slug: JIANYING_PACK_SLUG, resolve: resolveJianyingCapabilityPack, merge: mergeJianyingSkillPins },
  { slug: JIMENG_PACK_SLUG, resolve: resolveJimengCapabilityPack, merge: mergeJimengSkillPins },
  {
    slug: BAIDU_DRIVE_PACK_SLUG,
    resolve: resolveBaiduDriveCapabilityPack,
    merge: mergeBaiduDriveSkillPins,
  },
  { slug: QUARK_PACK_SLUG, resolve: resolveQuarkCapabilityPack, merge: mergeQuarkSkillPins },
  { slug: NOTION_PACK_SLUG, resolve: resolveNotionCapabilityPack, merge: mergeNotionSkillPins },
  { slug: LINEAR_PACK_SLUG, resolve: resolveLinearCapabilityPack, merge: mergeLinearSkillPins },
  {
    slug: ELEVENLABS_PACK_SLUG,
    resolve: resolveElevenlabsCapabilityPack,
    merge: mergeElevenlabsSkillPins,
  },
  { slug: CANVA_PACK_SLUG, resolve: resolveCanvaCapabilityPack, merge: mergeCanvaSkillPins },
  { slug: KLING_PACK_SLUG, resolve: resolveKlingCapabilityPack, merge: mergeKlingSkillPins },
  { slug: MINIMAX_PACK_SLUG, resolve: resolveMinimaxCapabilityPack, merge: mergeMinimaxSkillPins },
  { slug: VIDU_PACK_SLUG, resolve: resolveViduCapabilityPack, merge: mergeViduSkillPins },
  { slug: MEITU_PACK_SLUG, resolve: resolveMeituCapabilityPack, merge: mergeMeituSkillPins },
  { slug: LIBTV_PACK_SLUG, resolve: resolveLibtvCapabilityPack, merge: mergeLibtvSkillPins },
  { slug: ZHIHU_PACK_SLUG, resolve: resolveZhihuCapabilityPack, merge: mergeZhihuSkillPins },
];

function builtinPack(slug: string): BuiltinPack | undefined {
  return BUILTIN_PACKS.find((pack) => pack.slug === slug);
}

export function resolveBuiltinCapabilityPack(
  slug: string,
  registry: readonly RegistrySkillVersion[],
): { pack: CapabilityPackWrite; missingSkillSlugs: string[] } | null {
  return builtinPack(slug)?.resolve(registry) ?? null;
}

export function mergeBuiltinSkillPins(
  slug: string,
  pinned: readonly PinnedSkill[],
  registry: readonly RegistrySkillVersion[],
): BuiltinSkillGaps | null {
  return builtinPack(slug)?.merge(pinned, registry) ?? null;
}

/** A catalog row that has not been added yet. Only an owner or admin can open it. */
export function isPendingBuiltinPack(pack: { id: string }): boolean {
  return pack.id.startsWith("builtin:");
}

function pendingPack(slug: string, write: CapabilityPackWrite): CapabilityPack {
  return {
    id: `builtin:${slug}`,
    teamId: "",
    slug,
    displayName: write.displayName ?? slug,
    summary: write.summary ?? "",
    skills: [],
    connectors: write.connectors ?? [],
    installed: false,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
  };
}

/**
 * Official packs the team has not added yet. Call this only after the catalog
 * load has finished, so a pack that is already in the team does not flash as
 * "not added".
 */
export function pendingBuiltinCapabilityPacks(catalog: readonly CapabilityPack[]): CapabilityPack[] {
  const present = new Set(catalog.map((pack) => pack.slug));
  return BUILTIN_PACKS.flatMap((builtin) => {
    if (present.has(builtin.slug)) return [];
    return [pendingPack(builtin.slug, builtin.resolve([]).pack)];
  });
}

/**
 * Official packs for the admin catalog: team rows first, then packs still
 * waiting to be added. Members never receive the pending rows.
 */
export function officialCapabilityPackCatalog(catalog: readonly CapabilityPack[]): CapabilityPack[] {
  const official = new Set(BUILTIN_PACKS.map((pack) => pack.slug));
  const inTeam = catalog.filter((pack) => official.has(pack.slug));
  return [...inTeam, ...pendingBuiltinCapabilityPacks(catalog)];
}

/**
 * The sidebar list is the team catalog only. Official packs that have not
 * been added live in the admin catalog pane, the same way Skills 市场 is
 * separate from the team's skill list.
 */
export function capabilityPacksVisibleToMembers(catalog: readonly CapabilityPack[]): CapabilityPack[] {
  return [...catalog];
}
