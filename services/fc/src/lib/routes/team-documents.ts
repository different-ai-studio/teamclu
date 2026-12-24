/**
 * Read-only team documents (`documents/`, `knowledge/`) for clients with no
 * sync engine. See supabase-repo/team-documents.ts for the access rules.
 */
export function registerTeamDocuments(router) {
  router.get("/v1/teams/:teamId/documents", async (ctx) => {
    return {
      body: await ctx.repository.listTeamDocuments(ctx.params.teamId, ctx.query.get("root")),
    };
  });
  router.get("/v1/teams/:teamId/documents/download", async (ctx) => {
    return {
      body: await ctx.repository.getTeamDocumentDownload(ctx.params.teamId, ctx.query.get("path")),
    };
  });
}
