import { ApiError } from "../http-utils.js";
import { createSkillUploadUrl } from "../skills-storage.js";
import { decodeRouteSlug } from "../team-skill-slug.js";

/**
 * Partner Catalog publish & rollback routes (S2S).
 *
 * Design: docs/specs/2027-01-01-partner-capability-packs-design.md (§4.6)
 *
 * Authentication is enforced in hono-adapter.ts via `auth: "partner-publisher"`,
 * which checks `Authorization: Bearer <secret>` against
 * `PARTNER_CATALOG_PUBLISH_SECRETS[provider]` and hands over the system
 * (service-role) repository. Handlers must not re-check the secret.
 */
export function registerPartnerCatalog(router) {
  router.post(
    "/v1/partners/:provider/skill-blobs/prepare",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const prepared = await ctx.repository.preparePartnerSkillBlob(provider, ctx.json ?? {});
      let presignedPut: string | null = null;
      if (prepared.requiresUpload) {
        presignedPut = await createSkillUploadUrl(prepared.objectPath);
      }
      return {
        body: {
          contentHash: prepared.contentHash,
          size: prepared.size,
          objectPath: prepared.objectPath,
          requiresUpload: prepared.requiresUpload,
          presignedPut,
        },
      };
    },
  );

  router.post(
    "/v1/partners/:provider/knowledge-blobs/prepare",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const prepared = await ctx.repository.preparePartnerKnowledgeBlob(provider, ctx.json ?? {});
      let presignedPut: string | null = null;
      if (prepared.requiresUpload) {
        presignedPut = await createSkillUploadUrl(prepared.objectPath);
      }
      return {
        body: {
          contentHash: prepared.contentHash,
          size: prepared.size,
          objectPath: prepared.objectPath,
          requiresUpload: prepared.requiresUpload,
          presignedPut,
        },
      };
    },
  );

  router.put(
    "/v1/partners/:provider/skills/:slug/versions",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const slug = decodeRouteSlug(ctx.params.slug);
      const published = await ctx.repository.publishPartnerSkillVersion(
        provider,
        slug,
        ctx.json ?? {},
      );
      return { body: published };
    },
  );

  router.get(
    "/v1/partners/:provider/packs/:slug",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const slug = decodeRouteSlug(ctx.params.slug);
      const pack = await ctx.repository.getPartnerPack(provider, slug);
      return { body: pack };
    },
  );

  router.put(
    "/v1/partners/:provider/packs/:slug",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const slug = decodeRouteSlug(ctx.params.slug);
      const pack = await ctx.repository.upsertPartnerPack(provider, slug, ctx.json ?? {});
      return { body: pack };
    },
  );

  router.post(
    "/v1/partners/:provider/packs/:slug/rollback",
    { auth: "partner-publisher", noStore: true },
    async (ctx) => {
      const provider = decodeURIComponent(ctx.params.provider);
      const slug = decodeRouteSlug(ctx.params.slug);
      const body = ctx.json ?? {};
      const revision = Number(body.revision);
      if (!Number.isInteger(revision) || revision < 1) {
        throw new ApiError(400, "validation_failed", "revision must be a positive integer");
      }
      const pack = await ctx.repository.rollbackPartnerPack(provider, slug, {
        revision,
        changelog: typeof body.changelog === "string" ? body.changelog : undefined,
      });
      return { body: pack };
    },
  );
}
