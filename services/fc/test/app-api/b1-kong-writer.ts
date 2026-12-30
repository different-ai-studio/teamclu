import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
type ScopedJob = { jobId: string; lease: string; keyId: string };
type Store = {
  read(): Promise<{
    metadata: { resourceVersion: string; annotations: Record<string, string> };
    data: Record<string, string>;
  }>;
  patch(ops: unknown[]): Promise<boolean>;
};
type Writer = {
  processJob(
    store: Store, gateway: string, job: ScopedJob,
    complete: (publicKey: string, thumbprint: string) => Promise<boolean>,
    queue: 2, canAppend: () => Promise<boolean>,
  ): Promise<void>;
};
const gateway = '00000000-0000-0010-0000-000000000101';
const rpc = 'select app_api_writer.app_api_scoped_key_';
// Retain the writer's actual reservation markers across polls without deriving them from incoming jobs.
const stores = new WeakMap<Map<string, string>, { version: string; annotations: Record<string, string> }>();

export async function issueKeys(
  query: Query,
  keys: Map<string, string>,
  install: (id: string, pem: string) => Promise<void>,
): Promise<void> {
  // The live test runs under tsx. Keep the sibling service outside FC's TypeScript rootDir.
  const writer = new URL('../../../app-api-key-writer/src/store.ts', import.meta.url);
  const { processJob }: Writer = await import(writer.href);
  const state = stores.get(keys) ?? { version: randomUUID(), annotations: {} };
  stores.set(keys, state);
  const worker = randomUUID();
  while (true) {
    const { rows } = await query(rpc + 'claim($1,60) as job', [worker]);
    assert.equal(rows.length, 1);
    const job: ScopedJob | null = rows[0].job;
    if (job === null) return;
    const { jobId, lease, keyId } = job;
    const marker = 'teamclu.ai/reservation-' + keyId;
    // Simulate only the Secret CAS. The writer generates, re-reads and verifies the key pair.
    const store: Store = {
      async read() {
        return {
          metadata: { resourceVersion: state.version, annotations: { ...state.annotations } },
          data: Object.fromEntries([...keys].map(([id, pem]) => [id, Buffer.from(pem).toString('base64')])),
        };
      },
      async patch(ops) {
        const [test, data, proof] = ops as { op: string; path: string; value: string }[];
        if (
          ops.length !== 3 || test.op !== 'test' || test.path !== '/metadata/resourceVersion' ||
          test.value !== state.version || data.op !== 'add' || data.path !== '/data/' + keyId ||
          proof.op !== 'add' || proof.path !== '/metadata/annotations/' + marker.replace('/', '~1') ||
          keys.has(keyId) || state.annotations[marker] !== undefined
        ) return false;
        keys.set(keyId, Buffer.from(data.value, 'base64').toString());
        state.annotations[marker] = proof.value;
        state.version = randomUUID();
        return true;
      },
    };
    await processJob(
      store, gateway, job,
      async (publicKey, thumbprint) => {
        const pem = keys.get(keyId);
        assert.ok(pem, 'missing local signing key');
        await install(keyId, pem);
        const result = await query(rpc + 'complete($1,$2,$3,$4) as ok', [jobId, lease, publicKey, thumbprint]);
        return result.rows[0]?.ok === true;
      },
      2,
      async () => (await query(rpc + 'can_append($1,$2) as ok', [jobId, lease])).rows[0]?.ok === true,
    );
  }
}
