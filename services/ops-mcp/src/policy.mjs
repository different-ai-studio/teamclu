import { readFile } from 'node:fs/promises';

export const TOOL_ROLES = Object.freeze({
  list_teamclu_migrations: 'maintainer',
  list_allowed_schema: 'maintainer',
  get_service_health: 'maintainer',
});

export async function loadPolicy(path) {
  const parsed = JSON.parse(await readFile(path, 'utf8'));
  if (!parsed || !Array.isArray(parsed.members)) throw new Error('invalid ops policy');
  const subjects = new Set();
  for (const entry of parsed.members) {
    if (!entry || typeof entry.corpId !== 'string' || !/^ww[a-zA-Z0-9]+$/.test(entry.corpId) ||
        typeof entry.userId !== 'string' || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(entry.userId) ||
        entry.subject !== `wecom:${entry.corpId}:${entry.userId}` || subjects.has(entry.subject) ||
        !Number.isSafeInteger(entry.authEpoch) || entry.authEpoch < 1 ||
        (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') ||
        !Array.isArray(entry.roles) ||
        entry.roles.some((role) => role !== 'maintainer' && role !== 'prod_ops')) {
      throw new Error('invalid ops policy member');
    }
    subjects.add(entry.subject);
  }
  return parsed;
}

export function authorize(identity, tool, environment, policy) {
  if (!Object.hasOwn(TOOL_ROLES, tool) || !['isolated', 'restricted_test'].includes(environment)) return false;
  const member = policy.members.find(
    (entry) => entry.corpId === identity.corpId && entry.userId === identity.userId &&
    entry.subject === identity.subject,
  );
  if (!member || member.disabled || !Number.isSafeInteger(identity.authEpoch) ||
      identity.authEpoch < 1 || identity.authEpoch !== member.authEpoch ||
      !Array.isArray(member.roles)) return false;
  if (!member.roles.includes('maintainer') && !member.roles.includes('prod_ops')) return false;
  if (environment === 'restricted_test' && !member.roles.includes('prod_ops')) return false;
  return true;
}

export function visibleTools(identity, environment, policy) {
  return Object.keys(TOOL_ROLES).filter((name) => authorize(identity, name, environment, policy));
}
