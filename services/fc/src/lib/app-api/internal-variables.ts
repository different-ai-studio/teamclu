export const ORIGIN_KEY = 'TEAMCLU_INTERNAL_ORIGIN_KEY';

/** Include the provider key in exact readbacks, redaction and adoption guards. */
export function isInternalApiVariable(name: string) {
  return name === ORIGIN_KEY || name.startsWith('TEAMCLU_INTERNAL_API_');
}
