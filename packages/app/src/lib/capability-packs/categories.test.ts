import { describe, expect, test } from "vitest";
import { officialCapabilityPackCatalog } from "@/lib/capability-packs/builtins";
import { CAPABILITY_PACK_CATEGORIES, capabilityPackCategory } from "@/lib/capability-packs/categories";

describe("capabilityPackCategory", () => {
  test("every official pack has a category", () => {
    const uncategorized = officialCapabilityPackCatalog([])
      .map((pack) => pack.slug)
      .filter((slug) => capabilityPackCategory(slug) === "other");
    expect(uncategorized).toEqual([]);
  });

  test("a team's own pack falls into the last group", () => {
    expect(capabilityPackCategory("our-own-cli")).toBe("other");
    expect(CAPABILITY_PACK_CATEGORIES.at(-1)).toBe("other");
  });
});
