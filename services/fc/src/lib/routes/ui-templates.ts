import { ApiError } from "../http-utils.js";
import { requireString } from "../routing-utils.js";

const SLUG_RE = /^[a-z0-9][a-z0-9/_-]{0,95}$/;

export function registerUiTemplates(router) {
  const base = "/v1/teams/:teamId/ui-templates";

  router.get(base, async (ctx) => {
    const items = await ctx.repository.listUiTemplates(ctx.params.teamId);
    return { body: { items } };
  });

  router.put(base, async (ctx) => {
    const body = ctx.json ?? {};
    const slug = requireString(body.slug, "slug").trim();
    const name = requireString(body.name, "name").trim();
    if (!SLUG_RE.test(slug)) {
      throw new ApiError(
        400,
        "validation_failed",
        "slug must start with a lowercase letter/digit and contain only a-z, 0-9, /, _, -",
      );
    }
    if (!body.specTemplate || typeof body.specTemplate !== "object" || Array.isArray(body.specTemplate)) {
      throw new ApiError(400, "validation_failed", "specTemplate must be a json-render Spec object");
    }
    const spec = body.specTemplate as Record<string, unknown>;
    if (typeof spec.root !== "string" || !spec.root || !spec.elements || typeof spec.elements !== "object") {
      throw new ApiError(400, "validation_failed", "specTemplate must include root and elements");
    }
    const visibility = body.visibility === "org" ? "org" : "team";
    const saved = await ctx.repository.upsertUiTemplate(ctx.params.teamId, {
      slug,
      name,
      description: typeof body.description === "string" ? body.description.trim() : "",
      inputSchema:
        body.inputSchema && typeof body.inputSchema === "object" && !Array.isArray(body.inputSchema)
          ? body.inputSchema
          : {},
      specTemplate: body.specTemplate,
      boundSkillOrApi:
        typeof body.boundSkillOrApi === "string" && body.boundSkillOrApi.trim()
          ? body.boundSkillOrApi.trim()
          : null,
      visibility,
    });
    return { body: saved };
  });

  router.delete(`${base}/:slug`, async (ctx) => {
    const slug = decodeURIComponent(ctx.params.slug);
    await ctx.repository.deleteUiTemplate(ctx.params.teamId, slug);
    return { statusCode: 204, body: null };
  });
}
