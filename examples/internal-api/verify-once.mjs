import {callApigProvider, CallerConfigurationError} from './caller.mjs';

// Review these constants in the caller deployment. Private HTTP sends credentials in cleartext.
const operation = {
  callerAppEnvironmentId: 'REPLACE_WITH_CALLER_APP_ENVIRONMENT_ID',
  targetAppEnvironmentId: 'REPLACE_WITH_TARGET_APP_ENVIRONMENT_ID',
  protocol: 'http',
  method: 'GET',
  path: '/internal/api/v1/items',
};

// Invoke manually once per approval. Do not expose this as a route or scheduled job.
export async function verifyOnce() {
  if (arguments.length) throw new CallerConfigurationError('Invalid verification arguments');
  const startedAt = new Date().toISOString();
  try {
    const {status} = await callApigProvider(operation);
    return {startedAt, status, requestId: null};
  } catch (error) {
    if (error instanceof CallerConfigurationError) throw error;
    return {startedAt, status: 'unknown', requestId: null};
  }
}
