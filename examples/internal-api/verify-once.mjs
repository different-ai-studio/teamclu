import {callProvider, CallerConfigurationError} from './caller.mjs';

// Replace in reviewed caller deployment code only. The template fails closed.
const gatewayHost = 'REPLACE_WITH_GATEWAY_HOST';

// Invoke manually once per approval. Do not expose this as a route or scheduled job.
export async function verifyOnce() {
  if (arguments.length) throw new CallerConfigurationError('Invalid verification arguments');
  const startedAt = new Date().toISOString();
  try {
    const {status, requestId} = await callProvider(gatewayHost, 'GET', '/internal/api/v1/items');
    return {startedAt, status, requestId: requestId ?? null};
  } catch (error) {
    if (error instanceof CallerConfigurationError) throw error;
    return {startedAt, status: 'unknown', requestId: null};
  }
}
