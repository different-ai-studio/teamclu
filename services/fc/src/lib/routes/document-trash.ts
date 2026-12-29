/**
 * 资料库 recycle bin. See supabase-repo/document-trash.ts.
 */
export function registerDocumentTrash(router) {
  router.get("/v1/teams/:teamId/documents/trash", async (ctx) => {
    return { body: await ctx.repository.listTeamDocumentTrash(ctx.params.teamId) };
  });
  router.post("/v1/teams/:teamId/documents/trash", async (ctx) => {
    return { body: await ctx.repository.trashTeamDocuments(ctx.params.teamId, ctx.body ?? {}) };
  });
  router.post("/v1/teams/:teamId/documents/trash/restore", async (ctx) => {
    return { body: await ctx.repository.restoreTeamDocumentTrash(ctx.params.teamId, ctx.body ?? {}) };
  });
  router.post("/v1/teams/:teamId/documents/trash/purge", async (ctx) => {
    return { body: await ctx.repository.purgeTeamDocumentTrash(ctx.params.teamId, ctx.body ?? {}) };
  });
}
