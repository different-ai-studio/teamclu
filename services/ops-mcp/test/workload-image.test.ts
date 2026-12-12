import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkloadImageTool } from '../src/workload-image.js';
import { createToolRouter } from '../src/tools.js';
import type { OpsIdentity, OpsPolicy } from '../src/policy.js';

const digest = 'sha256:' + 'a'.repeat(64);
const oldDigest = 'sha256:' + 'b'.repeat(64);
const image = 'registry.example/teamclu/cloud-api@' + digest;
const ns = 'teamclu-prod';
const args = { namespace: ns, workload: 'cloud-api', expected_image: image };
const owner = (kind: string, uid: string) => [{ kind, uid, name: kind === 'Deployment' ? 'cloud-api' : uid, controller: true }];
const rs = (uid: string, deployment: string) => ({ metadata: {
  namespace: ns, name: uid, uid, ownerReferences: owner('Deployment', deployment),
} });
const pod = (name: string, uid: string, imageID = image, ready = true) => ({
  metadata: { namespace: ns, name, ownerReferences: owner('ReplicaSet', uid) },
  spec: { containers: [{ env: [{ value: 'private-value' }] }] },
  status: {
    conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
    containerStatuses: [
      { name: 'sidecar', image: 'unrelated-sidecar:private', ready: true },
      { name: 'cloud-api', image: 'registry.example/teamclu/cloud-api:release', imageID, ready },
    ],
  },
});
const pathParts = {
  deployment: '/apis/apps/v1/namespaces/teamclu-prod/deployments/cloud-api',
  replicasets: '/apis/apps/v1/namespaces/teamclu-prod/replicasets',
  pods: '/api/v1/namespaces/teamclu-prod/pods',
};

function setup(options: {
  pods?: ReturnType<typeof pod>[];
  updated?: number;
  replicas?: number;
  truncated?: boolean;
  deploymentImage?: string;
  changed?: boolean;
  terminating?: boolean;
  failed?: boolean;
} = {}) {
  const calls: string[] = [];
  let reads = 0;
  const tool = createWorkloadImageTool(async (path) => {
    calls.push(path);
    if (options.failed) throw new Error('forbidden: internal server and bearer-token');
    const replicas = options.replicas ?? 1;
    const url = new URL(path, 'https://kubernetes.test');
    if (url.pathname === pathParts.deployment) {
      return {
        metadata: {
          name: 'cloud-api', namespace: ns, uid: 'deploy-uid', generation: 4,
          resourceVersion: String(options.changed ? ++reads : 1),
          deletionTimestamp: options.terminating ? '2026-12-12T00:00:00Z' : undefined,
        },
        spec: {
          replicas,
          selector: { matchLabels: { 'app.kubernetes.io/name': 'cloud-api' } },
          template: { spec: { containers: [
            { name: 'cloud-api', image: options.deploymentImage ?? image, env: [{ value: 'private-value' }] },
          ] } },
        },
        status: { observedGeneration: 4, replicas, updatedReplicas: options.updated ?? replicas, readyReplicas: replicas, availableReplicas: replicas },
      };
    }
    if (url.pathname.startsWith(pathParts.replicasets + '/')) {
      const uid = url.pathname.split('/').at(-1)!;
      return rs(uid, uid === 'foreign' ? 'other' : 'deploy-uid');
    }
    assert.equal(url.searchParams.get('labelSelector'), 'app.kubernetes.io/name=cloud-api');
    assert.equal(url.searchParams.get('limit'), '50');
    assert.equal(url.pathname, pathParts.pods);
    return {
      metadata: options.truncated ? { continue: 'cursor' } : {},
      items: options.pods ?? [pod('foreign', 'foreign'), pod('expected', 'current', 'docker-pullable://' + image)],
    };
  }, 'prod');
  return { tool, calls };
}

test('reads actual container imageID, ignores foreign owner and projects only allowed fields', async () => {
  const { tool, calls } = setup();
  const result = await tool.call(args);
  assert.equal(result.structuredContent?.status, 'match');
  assert.equal(result.structuredContent?.deploymentImage, image);
  assert.deepEqual(result.structuredContent?.pods, [{
    pod: 'expected', container: 'cloud-api', ready: true,
    image: 'registry.example/teamclu/cloud-api:release', imageID: 'docker-pullable://' + image, comparison: 'match',
  }]);
  assert.doesNotMatch(JSON.stringify(result), /private-value|sidecar|foreign|ownerReferences/);
  assert.equal(calls.length, 5);
  assert.equal((await tool.call({ ...args, expected_image: digest })).structuredContent?.status, 'match');
});

test('separates mismatch, rolling state and unverifiable runtime identifiers', async () => {
  const mismatch = setup({ pods: [pod('current', 'current', image.replace(digest, oldDigest))] });
  assert.equal((await mismatch.tool.call(args)).structuredContent?.status, 'mismatch');
  const specMismatch = setup({ deploymentImage: image.replace(digest, oldDigest) });
  assert.equal((await specMismatch.tool.call(args)).structuredContent?.status, 'mismatch');
  const rolling = setup({ pods: [pod('old', 'old', image.replace(digest, oldDigest)), pod('pending', 'current', '', false)], updated: 0 });
  assert.equal((await rolling.tool.call(args)).structuredContent?.status, 'not_converged');
  const absent = setup({ pods: [] });
  assert.equal((await absent.tool.call(args)).structuredContent?.status, 'not_converged');
  const opaque = setup({ pods: [pod('current', 'current', 'containerd://' + oldDigest)] });
  assert.equal((await opaque.tool.call(args)).structuredContent?.status, 'unverifiable');
  const missingId = setup({ pods: [pod('current', 'current', '')] });
  assert.equal((await missingId.tool.call(args)).structuredContent?.status, 'unverifiable');
  const index = setup({ pods: [pod('current', 'current', image.replace(digest, oldDigest))] });
  const result = await index.tool.call({ ...args, expected_pod_digest: oldDigest });
  assert.equal(result.structuredContent?.status, 'match');
  assert.equal(result.structuredContent?.expectedDigest, digest);
  assert.equal(result.structuredContent?.expectedPodDigest, oldDigest);
  const wrongIndex = setup({ deploymentImage: image.replace(digest, oldDigest) });
  assert.equal((await wrongIndex.tool.call({ ...args, expected_pod_digest: digest })).structuredContent?.status, 'mismatch');
  const terminating = setup({ terminating: true });
  assert.equal((await terminating.tool.call(args)).structuredContent?.status, 'not_converged');
  const changed = setup({ changed: true });
  assert.equal((await changed.tool.call(args)).structuredContent?.status, 'not_converged');
});

test('fails closed on unreadable or incomplete inventory and rejects out-of-scope input before I/O', async () => {
  for (const options of [{ failed: true }, { truncated: true }]) {
    const { tool } = setup(options);
    const result = await tool.call(args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /internal server|bearer-token|cursor/);
  }
  const { tool, calls } = setup();
  for (const raw of [
    { ...args, namespace: 'teamclu-dev' }, { ...args, workload: 'other' },
    { ...args, expected_image: 'cloud-api:latest' }, { ...args, expected_pod_digest: 'latest' }, { ...args, exec: 'id' },
  ]) await assert.rejects(async () => tool.call(raw), /invalid_arguments/);
  assert.deepEqual(calls, []);
});

test('discovery and direct invocation require the current prod_ops policy', async () => {
  const { tool, calls } = setup();
  const router = createToolRouter(undefined, undefined, tool);
  const identity: OpsIdentity = { corpId: 'wwcorp', userId: 'alice', subject: 'wecom:wwcorp:alice',
    authEpoch: 1 };
  const maintainer: OpsPolicy = { members: [{ ...identity, roles: ['maintainer'] }] };
  const operator: OpsPolicy = { members: [{ ...identity, roles: ['prod_ops'] }] };
  assert.ok(!(await router.list(identity, maintainer)).some(entry => entry.name === tool.definition.name));
  await assert.rejects(router.call(identity, tool.definition.name, args, async () => maintainer), /forbidden/);
  assert.equal(calls.length, 0);
  assert.ok((await router.list(identity, operator)).some(entry => entry.name === tool.definition.name));
  assert.equal((await router.call(identity, tool.definition.name, args, async () => operator)).result.structuredContent?.status, 'match');
});

test('Dev tool advertises and queries only teamclu-dev, rejecting a Prod target before any read', async () => {
  const calls: string[] = [];
  const tool = createWorkloadImageTool(async (path) => {
    calls.push(path);
    throw new Error('test reads stop at the Deployment');
  }, 'dev');
  assert.deepEqual(tool.definition.inputSchema.properties?.namespace, { type: 'string', const: 'teamclu-dev' });
  await assert.rejects(async () => tool.call(args), /invalid_arguments/);
  assert.deepEqual(calls, []);
  const result = await tool.call({ ...args, namespace: 'teamclu-dev' });
  assert.equal(result.structuredContent?.status, 'unavailable');
  assert.deepEqual(calls, ['/apis/apps/v1/namespaces/teamclu-dev/deployments/cloud-api']);
});
