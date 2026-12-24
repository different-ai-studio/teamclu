/** Whether a capability-pack row matches the team-share search box. */
export function capabilityPackMatchesQuery(
  pack: { displayName: string; slug: string; summary: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    pack.displayName.toLowerCase().includes(q) ||
    pack.slug.toLowerCase().includes(q) ||
    pack.summary.toLowerCase().includes(q)
  );
}
