import type { ServiceRpc } from '../app-api/runtime-types.js';
import { createServiceRoleClient } from '../supabase.js';

/** One authenticated PostgREST client per invocation, a fresh deadline per RPC.
 * Never propagate server diagnostics: they can contain bound credentials. */
export function makeControllerRpc(): ServiceRpc {
  const client = createServiceRoleClient();
  return async (name, args) => {
    const { data, error } = await client.rpc(name, args).abortSignal(AbortSignal.timeout(5_000));
    if (error) {
      const failure = Error('App API controller RPC failed');
      if (['40001','55P03','40P01','23505','PT403','PT404','PT409','PT422'].includes(error.code)) {
        throw Object.assign(failure, { code: error.code });
      }
      throw failure;
    }
    return data;
  };
}
