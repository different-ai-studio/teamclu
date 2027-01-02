/**
 * Token connections — the verified email of a person.
 *
 * On a connection that names people by email, nothing is signed for someone
 * without one. The accounts are read through the auth admin API: a function the
 * Hangzhou migration role creates has no privileges on auth.users.
 *
 * A real email is a confirmed one on a login account that is not deleted, not
 * a SAML SSO account, and not on a domain the platform makes up for accounts
 * without an email. One person can have more than one login account (a
 * scan-to-login account and an email account linked to it), so when the given
 * account has none the person's other accounts are searched. Exactly one
 * distinct email there is used; none or several is no answer.
 */

const MADE_UP_DOMAINS = new Set([
  "teamclu.wecom", "teamclu.dingtalk", "teamclu.feishu",
  "teamclu.email", "teamclu.mobile", "teamclu.support",
  "teamclu.betly", "amuxd.run",
]);

/** More linked accounts than this is not one person's, and is no answer. */
const MAX_LINKED_ACCOUNTS = 20;

const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

function isSamlAccount(user: any): boolean {
  if (user.is_sso_user === true) return true;
  const meta = user.app_metadata ?? {};
  const providers = [meta.provider, ...(Array.isArray(meta.providers) ? meta.providers : []),
    ...(Array.isArray(user.identities) ? user.identities.map((i: any) => i?.provider) : [])];
  return providers.some((p) => lower(p).startsWith("sso:"));
}

function realEmail(user: any, phoneDomain: string): string | null {
  if (!user || !user.email_confirmed_at || user.deleted_at || isSamlAccount(user)) return null;
  const email = lower(user.email);
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  const domain = email.slice(at + 1);
  if (MADE_UP_DOMAINS.has(domain) || (phoneDomain && domain === phoneDomain)) return null;
  // Partner handoff accounts are `<id>@teamclu.<provider>`, for any provider.
  const provider = lower(user.app_metadata?.sso_provider);
  if (provider && domain === `teamclu.${provider}`) return null;
  return email;
}

async function accountEmail(client: any, id: string, phoneDomain: string): Promise<string | null> {
  const { data, error } = await client.auth.admin.getUserById(id);
  if (error) {
    if (error.status === 404 || error.code === "user_not_found") return null;
    // An outage must not read as "this person has no email".
    throw error;
  }
  return realEmail(data?.user, phoneDomain);
}

export async function findVerifiedEmail(
  client: any,
  userId: string,
  phoneEmailDomain: string | undefined = process.env.PHONE_EMAIL_DOMAIN,
): Promise<string | null> {
  if (!userId) return null;
  const phoneDomain = lower(phoneEmailDomain);
  const own = await accountEmail(client, userId, phoneDomain);
  if (own) return own;

  const { data, error } = await client.rpc("person_identities", { p_user_id: userId });
  if (error) throw error;
  const others = [...new Set<string>(
    (Array.isArray(data) ? data : [])
      .map((row: any) => (typeof row === "string" ? row : row?.person_identities))
      .filter((id: unknown): id is string => typeof id === "string" && id !== userId),
  )];
  if (others.length > MAX_LINKED_ACCOUNTS) return null;
  const found = new Set((await Promise.all(others.map((id) => accountEmail(client, id, phoneDomain)))).filter(Boolean));
  return found.size === 1 ? [...found][0]! : null;
}
