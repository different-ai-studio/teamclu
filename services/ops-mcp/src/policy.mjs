import { readFile } from 'node:fs/promises';

export const TOOL_ROLES = Object.freeze({
  list_teamclu_migrations: 'maintainer',
  list_allowed_schema: 'maintainer',
  get_service_health: 'maintainer',
});

export async function loadPolicy(path) {
  const parsed = JSON.parse(await readFile(path, 'utf8'));
  if (!parsed || !Array.isArray(parsed.members)) throw new Error('invalid ops policy');
  return parsed;
}

export function authorize(identity, tool, environment, policy) {
  if (!Object.hasOwn(TOOL_ROLES, tool) || !['isolated', 'prod'].includes(environment)) return false;
  const member = policy.members.find(
    (entry) => entry.corpId === identity.corpId && entry.userId === identity.userId &&
    entry.subject === identity.subject,
  );
  if (!member || !Array.isArray(member.roles)) return false;
  if (!member.roles.includes('maintainer') && !member.roles.includes('prod_ops')) return false;
  if (environment === 'prod' && !member.roles.includes('prod_ops')) return false;
  return true;
}

export function visibleTools(identity, environment, policy) {
  return Object.keys(TOOL_ROLES).filter((name) => authorize(identity, name, environment, policy));
}
