import { describe, expect, test } from "vitest";
import { isPackCatalogDetail, packsDetailOccupiesPane } from "./detail-pane";

describe("packs detail pane", () => {
  test("catalog and pack views occupy the packs column", () => {
    expect(packsDetailOccupiesPane({ kind: "pack-catalog" })).toBe(true);
    expect(packsDetailOccupiesPane({ kind: "pack" })).toBe(true);
    expect(packsDetailOccupiesPane({ kind: "pack-create" })).toBe(true);
    expect(packsDetailOccupiesPane(null)).toBe(false);
    expect(packsDetailOccupiesPane({ kind: "marketplace" })).toBe(false);
    expect(isPackCatalogDetail({ kind: "pack-catalog" })).toBe(true);
  });
});
