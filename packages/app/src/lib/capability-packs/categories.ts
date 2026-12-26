/** What a pack is for. The catalog groups by this, and it picks the tile color. */
export type CapabilityPackCategory = "work" | "create" | "content" | "storage" | "ops" | "other";

/** Reading order of the catalog's groups. */
export const CAPABILITY_PACK_CATEGORIES: readonly CapabilityPackCategory[] = [
  "work",
  "create",
  "content",
  "storage",
  "ops",
  "other",
];

const CATEGORY_BY_SLUG = new Map<string, CapabilityPackCategory>([
  ["wecom", "work"],
  ["feishu", "work"],
  ["notion", "work"],
  ["linear", "work"],
  ["jianying", "create"],
  ["jimeng", "create"],
  ["canva", "create"],
  ["elevenlabs", "create"],
  ["kling", "create"],
  ["minimax", "create"],
  ["vidu", "create"],
  ["meitu", "create"],
  ["libtv", "create"],
  ["douyin", "content"],
  ["xiaohongshu", "content"],
  ["zhihu", "content"],
  ["baidu-drive", "storage"],
  ["quarkclouddrive", "storage"],
  ["ops-mcp", "ops"],
]);

/** A pack a team wrote itself has no category of its own. */
export function capabilityPackCategory(slug: string): CapabilityPackCategory {
  return CATEGORY_BY_SLUG.get(slug) ?? "other";
}
