import { createScopedEvidence } from './scoped-evidence.js';

/** Admission only. Withdrawal workers must drain existing work even when disabled. */
export function b1Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const token = env.APP_API_SCOPED_EVIDENCE_TOKEN;
  if (env.APP_API_B1_ENABLED !== 'true' || env.APP_API_DIRECT_KONG_ENABLED !== 'true' ||
      env.APP_API_SCOPED_KONG_ENABLED !== 'true' || !token || !/^[\w-]{43}$/.test(token) ||
      Buffer.from(token,'base64url').toString('base64url') !== token) return false;
  try {
    const url = new URL(env.APP_API_B1_DATABASE_URL ?? '');
    return ['postgresql:', 'postgres:'].includes(url.protocol) && !!url.hostname && url.pathname.length > 1;
  } catch { return false; }
}

// No cached readiness or application-provided destination. Probe the independent
// inventory on every admission, including before either endpoint is deployed.
export async function requireB1Evidence(
  gateway: string, token: string, claimReply: (nonce: string) => Promise<boolean>,
) {
  const deadline = AbortSignal.timeout(1000);
  const { probes } = createScopedEvidence(gateway, token, deadline, claimReply);
  await probes.members(gateway, deadline);
}
