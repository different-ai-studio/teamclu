/**
 * Token connections — the platform user id of a person.
 *
 * The id is the auth account the member acts as in this team. App login moves
 * a visitor to their account in the app's org (apps-tenant-identity.ts), so an
 * app of the same org receives this value in `X-Teamclu-User-Id`.
 *
 * Every member has one, with or without an email. Two accounts are refused:
 * a deleted one, and an org's shared support account, which several platform
 * operators act through and which holds the owner role.
 */

const SUPPORT_SUFFIX = "@teamclu.support";

export async function findPlatformUserId(client: any, userId: string): Promise<string | null> {
  if (!userId) return null;
  const { data, error } = await client.auth.admin.getUserById(userId);
  if (error) {
    if (error.status === 404 || error.code === "user_not_found") return null;
    throw error;
  }
  const user = data?.user;
  if (!user || user.deleted_at) return null;
  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  if (user.app_metadata?.teamclu_support === true || email.endsWith(SUPPORT_SUFFIX)) return null;
  return userId;
}
