import { ApiError } from "../http-utils.js";

/**
 * Skill approvals.
 *
 * Design: docs/specs/2026-12-24-skill-approval-phase1-design.md
 * Authorization lives in the repository (lib/approvals/store.ts) and the SQL
 * functions it calls; these handlers only forward.
 */
export function registerApprovals(router) {
  router.get("/v1/teams/:teamId/approval-connections", async (ctx) => {
    const items = await ctx.repository.listApprovalConnections(ctx.params.teamId, {
      sessionId: ctx.query.get("sessionId"),
      triggerMessageId: ctx.query.get("triggerMessageId"),
    });
    return { body: { items } };
  });

  router.post("/v1/teams/:teamId/approval-connections", async (ctx) => {
    const row = await ctx.repository.createApprovalConnection(ctx.params.teamId, ctx.json ?? {});
    return { statusCode: 201, body: row };
  });

  router.patch("/v1/teams/:teamId/approval-connections/:connectionId", async (ctx) => {
    const row = await ctx.repository.updateApprovalConnection(
      ctx.params.teamId,
      ctx.params.connectionId,
      ctx.json ?? {},
    );
    return { body: row };
  });

  router.post("/v1/teams/:teamId/approval-connections/:connectionId/rotate-key", async (ctx) => {
    const row = await ctx.repository.rotateApprovalConnectionKey(ctx.params.teamId, ctx.params.connectionId);
    return { body: row };
  });

  router.put("/v1/teams/:teamId/approval-connections/:connectionId/approvers", async (ctx) => {
    const row = await ctx.repository.putApprovalConnectionApprovers(
      ctx.params.teamId,
      ctx.params.connectionId,
      ctx.json ?? {},
    );
    return { body: row };
  });

  router.get("/v1/teams/:teamId/approval-actions", async (ctx) => {
    const items = await ctx.repository.listApprovalActions(ctx.params.teamId);
    return { body: { items } };
  });

  router.post("/v1/teams/:teamId/approval-actions/test-read", async (ctx) => {
    const out = await ctx.repository.testApprovalRead(ctx.params.teamId, ctx.json ?? {});
    return { body: out };
  });

  router.put("/v1/teams/:teamId/approval-actions/:code/roles", async (ctx) => {
    const row = await ctx.repository.putApprovalActionRoles(ctx.params.teamId, ctx.params.code, ctx.json ?? {});
    return { body: row };
  });

  router.put("/v1/teams/:teamId/approval-actions/:code", async (ctx) => {
    const row = await ctx.repository.putApprovalAction(ctx.params.teamId, ctx.params.code, ctx.json ?? {});
    return { body: row };
  });

  router.post("/v1/teams/:teamId/approval-requests", async (ctx) => {
    const out = await ctx.repository.submitApprovalRequest(ctx.params.teamId, ctx.json ?? {});
    return { statusCode: 201, body: out };
  });

  router.post("/v1/teams/:teamId/approval-calls", async (ctx) => {
    const out = await ctx.repository.submitApprovalCall(ctx.params.teamId, ctx.json ?? {});
    return { statusCode: out.decision === "allow" ? 200 : 201, body: out };
  });

  // Token connections: the cloud signs who asked, the agent's machine sends.
  router.post("/v1/teams/:teamId/approval-tokens", async (ctx) => {
    const out = await ctx.repository.issueApprovalToken(ctx.params.teamId, ctx.json ?? {});
    return { statusCode: 201, body: out };
  });

  router.post("/v1/teams/:teamId/approval-tokens/:callId/result", async (ctx) => {
    const out = await ctx.repository.reportApprovalTokenResult(ctx.params.teamId, ctx.params.callId, ctx.json ?? {});
    return { body: out };
  });

  router.post("/v1/teams/:teamId/approval-requests/:requestId/token", async (ctx) => {
    const out = await ctx.repository.takeApprovedRequestToken(ctx.params.teamId, ctx.params.requestId);
    return { statusCode: 201, body: out };
  });

  router.get("/v1/teams/:teamId/approval-requests", async (ctx) => {
    const view = ctx.query.get("view");
    if (view !== "mine" && view !== "to_approve") {
      throw new ApiError(400, "validation_failed", "view must be mine or to_approve");
    }
    const items = await ctx.repository.listApprovalRequests(ctx.params.teamId, view);
    return { body: { items } };
  });

  router.get("/v1/teams/:teamId/approval-requests/:requestId", async (ctx) => {
    const row = await ctx.repository.getApprovalRequest(ctx.params.teamId, ctx.params.requestId);
    return { body: row };
  });

  router.post("/v1/teams/:teamId/approval-requests/:requestId/approve", async (ctx) => {
    const row = await ctx.repository.approveApprovalRequest(ctx.params.teamId, ctx.params.requestId, ctx.json ?? {});
    return { body: row };
  });

  router.post("/v1/teams/:teamId/approval-requests/:requestId/reject", async (ctx) => {
    const row = await ctx.repository.rejectApprovalRequest(ctx.params.teamId, ctx.params.requestId, ctx.json ?? {});
    return { body: row };
  });
}
