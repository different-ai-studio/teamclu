/**
 * Team Memory routes (#2801 / #2830).
 *
 * Design: docs/specs/2026-12-30-team-memory-design.md
 *
 * Registered before `registerWorkspaces` in routes/index.ts so team-scoped
 * paths are not shadowed by broader team routes. Static subpaths (/propose,
 * /candidates, /core, /recall, /citations) are registered before /:memoryId.
 */
export function registerMemories(router: any) {
  // ── Write / curation path ────────────────────────────────────────────────
  router.post("/v1/teams/:teamId/memories/propose", async (ctx: any) => {
    const result = await ctx.repository.proposeTeamMemory(
      ctx.params.teamId,
      ctx.json ?? {},
    );
    const statusCode =
      result?.action === "noop" ? 200 : 201;
    return { statusCode, body: result };
  });

  router.get("/v1/teams/:teamId/memories/candidates", async (ctx: any) => {
    return {
      body: await ctx.repository.listTeamMemoryCandidates(ctx.params.teamId, {
        sessionId: ctx.query.get("sessionId"),
        status: ctx.query.get("status"),
      }),
    };
  });

  router.post("/v1/teams/:teamId/memories/candidates/:candidateId/approve", async (ctx: any) => {
    return {
      body: await ctx.repository.approveTeamMemoryCandidate(
        ctx.params.teamId,
        ctx.params.candidateId,
        ctx.json ?? {},
      ),
    };
  });

  router.post("/v1/teams/:teamId/memories/candidates/:candidateId/reject", async (ctx: any) => {
    return {
      body: await ctx.repository.rejectTeamMemoryCandidate(
        ctx.params.teamId,
        ctx.params.candidateId,
      ),
    };
  });

  // ── Runtime consumption path ─────────────────────────────────────────────
  router.get("/v1/teams/:teamId/memories/core", async (ctx: any) => {
    const maxTokensRaw = ctx.query.get("maxTokens");
    const includePersonal = ctx.query.get("includePersonal") === "true";
    const ifNoneMatch = ctx.getHeader?.("if-none-match") ?? null;

    const result = await ctx.repository.getTeamCoreMemory(ctx.params.teamId, {
      maxTokens: maxTokensRaw ? Number(maxTokensRaw) : undefined,
      includePersonal,
      ifNoneMatch,
    });

    if (result.notModified) {
      return {
        statusCode: 304,
        body: null,
        headers: { ETag: result.etag },
      };
    }

    return {
      statusCode: 200,
      body: result.body,
      headers: { ETag: result.etag },
    };
  });

  router.post("/v1/teams/:teamId/memories/recall", async (ctx: any) => {
    return {
      body: await ctx.repository.recallTeamMemories(
        ctx.params.teamId,
        ctx.json ?? {},
      ),
    };
  });

  router.post("/v1/teams/:teamId/memories/citations", async (ctx: any) => {
    return {
      body: await ctx.repository.recordTeamMemoryCitations(
        ctx.params.teamId,
        ctx.json ?? {},
      ),
    };
  });

  // ── Management & curation path ───────────────────────────────────────────
  router.get("/v1/teams/:teamId/memories", async (ctx: any) => {
    const limitRaw = ctx.query.get("limit");
    return {
      body: await ctx.repository.listTeamMemories(ctx.params.teamId, {
        scope: ctx.query.get("scope"),
        category: ctx.query.get("category"),
        status: ctx.query.get("status"),
        pinned: ctx.query.get("pinned"),
        q: ctx.query.get("q"),
        limit: limitRaw ? Number(limitRaw) : undefined,
      }),
    };
  });

  router.post("/v1/teams/:teamId/memories", async (ctx: any) => {
    return {
      statusCode: 201,
      body: await ctx.repository.createTeamMemory(
        ctx.params.teamId,
        ctx.json ?? {},
      ),
    };
  });

  router.get("/v1/teams/:teamId/memories/:memoryId", async (ctx: any) => {
    return {
      body: await ctx.repository.getTeamMemory(
        ctx.params.teamId,
        ctx.params.memoryId,
      ),
    };
  });

  router.patch("/v1/teams/:teamId/memories/:memoryId", async (ctx: any) => {
    return {
      body: await ctx.repository.patchTeamMemory(
        ctx.params.teamId,
        ctx.params.memoryId,
        ctx.json ?? {},
      ),
    };
  });

  router.delete("/v1/teams/:teamId/memories/:memoryId", async (ctx: any) => {
    return {
      body: await ctx.repository.archiveTeamMemory(
        ctx.params.teamId,
        ctx.params.memoryId,
      ),
    };
  });
}
