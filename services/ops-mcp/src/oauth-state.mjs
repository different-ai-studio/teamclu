import { errors } from 'oidc-provider';

// A single trial replica owns this state. Restarting it invalidates its grants.
export function createOAuthState() {
  const records = new Map();
  const key = (model, id) => `${model}:${id}`;
  const now = () => Math.floor(Date.now() / 1000);

  function read(recordKey) {
    const entry = records.get(recordKey);
    if (entry && entry.expires > now()) return entry;
    records.delete(recordKey);
    return undefined;
  }

  return (model) => ({
    async upsert(id, payload, ttl) {
      const recordKey = key(model, id);
      if (!records.has(recordKey) && records.size >= 4096) {
        for (const existingKey of records.keys()) read(existingKey);
        if (records.size >= 4096) throw new Error('OAuth state capacity reached');
      }
      records.set(recordKey, {
        model, payload: structuredClone(payload), expires: now() + (ttl ?? 600),
      });
    },
    async find(id) {
      return structuredClone(read(key(model, id))?.payload);
    },
    async findByUid(uid) {
      for (const recordKey of records.keys()) {
        const entry = read(recordKey);
        if (entry?.model === model && entry.payload.uid === uid) return structuredClone(entry.payload);
      }
      return undefined;
    },
    async destroy(id) {
      records.delete(key(model, id));
    },
    async consume(id) {
      const entry = read(key(model, id));
      if (!entry || entry.payload.consumed) throw new errors.InvalidGrant();
      entry.payload.consumed = now();
    },
    async revokeByGrantId(grantId) {
      for (const [recordKey, entry] of records) {
        if (entry.model === model && entry.payload.grantId === grantId) records.delete(recordKey);
      }
    },
  });
}
