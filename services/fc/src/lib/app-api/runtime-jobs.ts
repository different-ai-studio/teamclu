import { assertUuid, assertServiceEnvironment, type ServiceIdentity, type ServiceRpc, type RuntimeJob, type JobLease } from './runtime-types.js';
export type JobCompletion = { success: true; snapshotHash: string } | { success: false; errorCode: string };
/** RPC adapter only: not a worker and not an external publication fence. */
export function makeRuntimeJobs(environmentId: string, rpc: ServiceRpc) {
  assertUuid(environmentId);
  const call = async (identity: ServiceIdentity, name: string, args: Record<string, unknown>): Promise<unknown> => {
    assertServiceEnvironment(identity, environmentId);
    try { return await rpc(name, { p_environment_id: environmentId, ...args }); }
    catch { throw Error('runtime operation failed'); }
  };
  const leaseArgs = (lease: JobLease): Record<string, unknown> => {
    assertUuid(lease.id); assertUuid(lease.lease_token);
    if (!Number.isSafeInteger(lease.generation) || lease.generation < 1) throw Error('invalid job generation');
    return { p_job_id: lease.id, p_generation: lease.generation, p_lease_token: lease.lease_token };
  };
  const duration = (seconds: number) => { if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw Error('invalid lease duration'); return seconds; };
  return {
    async enqueue(identity: ServiceIdentity, appId: string, key: string): Promise<RuntimeJob> {
      assertUuid(appId); if (!key || key.length > 200) throw Error('invalid idempotency key');
      return await call(identity, 'app_api_enqueue', { p_app_id: appId, p_idempotency_key: key }) as RuntimeJob;
    },
    async claim(identity: ServiceIdentity, owner: string, seconds: number): Promise<RuntimeJob | null> {
      if (!owner || owner.length > 200) throw Error('invalid lease owner');
      const rows = await call(identity, 'app_api_claim', { p_owner: owner, p_lease_seconds: duration(seconds) });
      if (!Array.isArray(rows) || rows.length > 1) throw Error('invalid job response');
      const row = rows[0] as RuntimeJob | undefined;
      if (row && (row.environment_id !== environmentId || row.state !== 'running' || !row.lease_token)) throw Error('invalid job response');
      return row ?? null;
    },
    async valid(identity: ServiceIdentity, lease: JobLease): Promise<boolean> { return await call(identity, 'app_api_lease_valid', leaseArgs(lease)) === true; },
    async renew(identity: ServiceIdentity, lease: JobLease, seconds: number): Promise<boolean> { return await call(identity, 'app_api_renew', { ...leaseArgs(lease), p_lease_seconds: duration(seconds) }) === true; },
    async finish(identity: ServiceIdentity, lease: JobLease, result: JobCompletion): Promise<boolean> {
      const hash = result.success ? result.snapshotHash : null;
      const code = result.success === false ? result.errorCode : null;
      if (result.success ? !/^[a-f0-9]{64}$/.test(hash ?? '') : !/^[A-Z][A-Z0-9_]{0,63}$/.test(code ?? '')) throw Error('invalid job completion');
      return await call(identity, 'app_api_finish', { ...leaseArgs(lease), p_success: result.success, p_snapshot_hash: hash, p_error_code: code }) === true;
    },
  };
}
