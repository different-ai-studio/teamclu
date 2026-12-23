import { PUBLISHER_REQUEST_DEADLINE_MS } from '../app-api/publisher-control-plane.js';
import type { ServiceRpc } from '../app-api/runtime-types.js';
import { createServiceRoleClient } from '../supabase.js';

export function makeStageOnePublisherRpc(): ServiceRpc {
  const client = createServiceRoleClient();
  const deadline = AbortSignal.timeout(PUBLISHER_REQUEST_DEADLINE_MS);
  return async (name, args) => {
    const { data, error } = await client.rpc(name, args).abortSignal(deadline);
    if (error) throw Error('Publisher RPC failed');
    return data;
  };
}
