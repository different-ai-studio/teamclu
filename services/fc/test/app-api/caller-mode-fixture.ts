export function legacyCallerMode(table: string) {
  if (table !== 'app_secret_mode') throw Error('unexpected lookup');
  return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { enabled: false } }) }) }) };
}
