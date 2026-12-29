/** A pack catalog or pack detail already occupies the main column. */
export function packsDetailOccupiesPane(detail: { kind: string } | null | undefined): boolean {
  return detail?.kind === "pack" || detail?.kind === "pack-create" || detail?.kind === "pack-catalog";
}

export function isPackCatalogDetail(detail: { kind: string } | null | undefined): boolean {
  return detail?.kind === "pack-catalog";
}
