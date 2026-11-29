import { readFile } from 'node:fs/promises';

export interface OpsIdentity {
  corpId: string;
  userId: string;
  subject: string;
  authEpoch: number;
}

interface PolicyMember extends OpsIdentity {
  disabled?: boolean;
  roles: ToolRole[];
}

export interface OpsPolicy {
  members: PolicyMember[];
}

export type ToolRole = 'maintainer' | 'prod_ops';

export async function loadPolicy(path: string): Promise<OpsPolicy> {
  const parsed: OpsPolicy | null = JSON.parse(await readFile(path, 'utf8'));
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

export function authorize(identity: OpsIdentity, role: ToolRole, policy: OpsPolicy) {
  const member = policy.members.find(
    (entry) => entry.corpId === identity.corpId && entry.userId === identity.userId &&
    entry.subject === identity.subject,
  );
  if (!member || member.disabled || !Number.isSafeInteger(identity.authEpoch) ||
      identity.authEpoch < 1 || identity.authEpoch !== member.authEpoch ||
      !Array.isArray(member.roles)) return false;
  return member.roles.includes('prod_ops') || (role === 'maintainer' && member.roles.includes('maintainer'));
}
