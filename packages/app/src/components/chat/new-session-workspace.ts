/**
 * Which listed workspace a new session starts on: the one already picked if it
 * is still listed, else the local agent's default. The folder this window
 * shows plays no part (ADR-0017), and there is never a guess at `[0]`.
 */
export function pickNewSessionWorkspaceId(args: {
  currentId: string
  workspaces: ReadonlyArray<{ id: string; path: string | null }>
  defaultWorkspaceId: string
}): string {
  const listed = args.workspaces.filter((w) => !!w.path?.trim())
  if (args.currentId && listed.some((w) => w.id === args.currentId)) return args.currentId
  const preferred = listed.find((w) => w.id === args.defaultWorkspaceId.trim())
  return preferred?.id ?? ''
}
