import { ApiError } from "../http-utils.js";
import { createSkillDownloadUrl } from "../skills-storage.js";

/**
 * Team capability packs.
 *
 * Owner/admin maintain the catalog. A member installs it for themselves:
 * the row recorded here is the intent, and the desktop then installs each
 * referenced skill through the existing team-skill flow and asks the local
 * daemon to npm-install each CLI into the managed tools directory.
 *
 * Passing actorId is rejected. Phase 1 does not install a pack onto a
 * shared team agent, and does not accept a remote MCP connector.
 */
export function registerTeamCapabilityPacks(router) {
  router.get("/v1/teams/:teamId/capability-packs", async (ctx) => {
    const items = await ctx.repository.listTeamCapabilityPacks(ctx.params.teamId);
    return { body: { items } };
  });

  router.post("/v1/teams/:teamId/capability-packs", async (ctx) => {
    const pack = await ctx.repository.createTeamCapabilityPack(ctx.params.teamId, ctx.json ?? {});
    return { statusCode: 201, body: pack };
  });

  // Must precede `:slug` so `applied-knowledge-seeds` is not treated as a pack slug.
  router.get("/v1/teams/:teamId/capability-packs/applied-knowledge-seeds", async (ctx) => {
    const items = await ctx.repository.listAppliedKnowledgeSeeds(ctx.params.teamId);
    return { body: { items } };
  });

  router.get(
    "/v1/teams/:teamId/capability-packs/:slug/knowledge-mounts/:mountKey/download",
    async (ctx) => {
      const info = await ctx.repository.getPartnerKnowledgeMountDownload(
        ctx.params.teamId,
        decodeURIComponent(ctx.params.slug),
        decodeURIComponent(ctx.params.mountKey),
      );
      const downloadUrl = await createSkillDownloadUrl(info.objectPath, 900);
      return {
        body: {
          provider: info.provider,
          packSlug: info.packSlug,
          mountKey: info.mountKey,
          mountPath: info.mountPath,
          contentHash: info.contentHash,
          size: info.size,
          downloadUrl,
        },
      };
    },
  );

  router.get(
    "/v1/teams/:teamId/capability-packs/:slug/knowledge-seeds/:seedKey/download",
    async (ctx) => {
      const info = await ctx.repository.getPartnerKnowledgeSeedDownload(
        ctx.params.teamId,
        decodeURIComponent(ctx.params.slug),
        decodeURIComponent(ctx.params.seedKey),
      );
      const downloadUrl = await createSkillDownloadUrl(info.objectPath, 900);
      return {
        body: {
          provider: info.provider,
          packSlug: info.packSlug,
          seedKey: info.seedKey,
          targetPrefix: info.targetPrefix,
          contentHash: info.contentHash,
          size: info.size,
          downloadUrl,
        },
      };
    },
  );

  router.post(
    "/v1/teams/:teamId/capability-packs/:slug/knowledge-seeds/:seedKey/ack",
    async (ctx) => {
      const record = await ctx.repository.ackAppliedKnowledgeSeed(
        ctx.params.teamId,
        decodeURIComponent(ctx.params.slug),
        decodeURIComponent(ctx.params.seedKey),
        ctx.json ?? {},
      );
      return { body: record };
    },
  );

  router.get("/v1/teams/:teamId/capability-packs/:slug", async (ctx) => {
    const pack = await ctx.repository.getTeamCapabilityPack(ctx.params.teamId, ctx.params.slug);
    return { body: pack };
  });

  router.patch("/v1/teams/:teamId/capability-packs/:slug", async (ctx) => {
    const pack = await ctx.repository.updateTeamCapabilityPack(
      ctx.params.teamId,
      ctx.params.slug,
      ctx.json ?? {},
    );
    return { body: pack };
  });

  router.delete("/v1/teams/:teamId/capability-packs/:slug", async (ctx) => {
    await ctx.repository.deleteTeamCapabilityPack(ctx.params.teamId, ctx.params.slug);
    return { statusCode: 204, body: null };
  });

  router.put("/v1/teams/:teamId/capability-packs/:slug/install", async (ctx) => {
    if (ctx.json && ctx.json.actorId !== undefined) {
      throw new ApiError(
        400,
        "validation_failed",
        "actorId is not accepted — capability packs can only be installed for yourself",
      );
    }
    const install = await ctx.repository.installTeamCapabilityPack(ctx.params.teamId, ctx.params.slug);
    return { body: install };
  });

  router.delete("/v1/teams/:teamId/capability-packs/:slug/install", async (ctx) => {
    if (ctx.json && ctx.json.actorId !== undefined) {
      throw new ApiError(
        400,
        "validation_failed",
        "actorId is not accepted — capability packs can only be installed for yourself",
      );
    }
    await ctx.repository.uninstallTeamCapabilityPack(ctx.params.teamId, ctx.params.slug);
    return { statusCode: 204, body: null };
  });
}
