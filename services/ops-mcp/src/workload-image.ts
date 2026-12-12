import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { LocalTool } from './tools.js';

const workload = 'cloud-api';
const container = 'cloud-api';
const selectorKey = 'app.kubernetes.io/name';
const podLimit = 50;
const workloadName = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const pinnedImage = /^[a-zA-Z0-9][a-zA-Z0-9./:_-]*@(sha256:[a-f0-9]{64})$/;
const inputKeys = new Set(['namespace', 'workload', 'expected_image', 'expected_pod_digest']);
const imageValue = /^(?:[a-z][a-z0-9-]*:\/\/)?[a-zA-Z0-9][a-zA-Z0-9./@:_-]*$/;

type ReadKubernetes = (path: string, signal: AbortSignal) => Promise<unknown>;
type Owner = { kind?: string; controller?: boolean; uid?: string; name?: string };
type Metadata = {
  namespace?: string; name?: string; uid?: string; generation?: number; resourceVersion?: string;
  deletionTimestamp?: string; ownerReferences?: Owner[];
};
type Deployment = {
  metadata?: Metadata;
  spec?: {
    replicas?: number;
    selector?: { matchLabels?: Record<string, string>; matchExpressions?: unknown[] };
    template?: { spec?: { containers?: { name: string; image?: string }[] } };
  };
  status?: { observedGeneration?: number; replicas?: number; updatedReplicas?: number; readyReplicas?: number; availableReplicas?: number };
};
type Pod = {
  metadata?: Metadata;
  status?: {
    conditions?: { type: string; status: string }[];
    containerStatuses?: { name: string; image?: string; imageID?: string; ready?: boolean }[];
  };
};
type PodList = { metadata?: { continue?: string }; items?: Pod[] };

function safeImage(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 512 && imageValue.test(value) ? value : null;
}

function referenceDigest(value: string) {
  return pinnedImage.exec(value)?.[1];
}

function controller(metadata: Metadata | undefined, kind: string) {
  return metadata?.ownerReferences?.find((parent) => parent.kind === kind && parent.controller === true);
}

function compareImageID(imageID: string | null, expected: string) {
  if (!imageID) return 'unverifiable';
  const runtimeID = imageID.replace(/^[a-z][a-z0-9-]*:\/\//, '');
  const namedDigest = referenceDigest(runtimeID);
  if (namedDigest) return namedDigest === expected ? 'match' : 'mismatch';
  // Some runtimes return a bare config ID instead of a pullable manifest reference.
  return runtimeID === expected ? 'match' : 'unverifiable';
}

function converged(deployment: Deployment, observedPods: number) {
  const count = deployment.spec?.replicas ?? 1;
  const { metadata, status } = deployment;
  return count > 0 && observedPods === count && !metadata?.deletionTimestamp && typeof metadata?.generation === 'number' &&
    status?.observedGeneration === metadata.generation && status.replicas === count &&
    status.updatedReplicas === count && status.readyReplicas === count && status.availableReplicas === count;
}

function response(result: Record<string, unknown>, failed = false): CallToolResult {
  return {
    ...(failed ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

export function createWorkloadImageTool(read: ReadKubernetes, environment: 'dev' | 'prod'): LocalTool {
  const namespace = environment === 'dev' ? 'teamclu-dev' : 'teamclu-prod';
  const appsPath = '/apis/apps/v1/namespaces/' + namespace;
  const deploymentPath = appsPath + '/deployments/' + workload;
  const podPath = '/api/v1/namespaces/' + namespace + '/pods?' + new URLSearchParams({
    labelSelector: selectorKey + '=' + workload,
    limit: String(podLimit),
  });
  return {
    definition: {
      name: 'verify_workload_image',
      description: `Verify the running Cloud API Pod imageIDs against an expected digest in ${namespace}.`,
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['namespace', 'workload', 'expected_image'],
        properties: {
          namespace: { type: 'string', const: namespace },
          workload: { type: 'string', const: workload },
          expected_image: { type: 'string', maxLength: 512, description: 'The Deployment image digest or immutable image reference.' },
          expected_pod_digest: { type: 'string', pattern: digest.source,
            description: 'Optional approved platform manifest digest if the Deployment pins an image index.' },
        },
        additionalProperties: false,
      },
    },
    role: 'prod_ops',
    async call(args) {
      const expectedImage = safeImage(args.expected_image);
      const expectedDigest = expectedImage && (digest.test(expectedImage) ? expectedImage : referenceDigest(expectedImage));
      const expectedPodDigest = args.expected_pod_digest === undefined ? expectedDigest : args.expected_pod_digest;
      if (Object.keys(args).some((key) => !inputKeys.has(key)) ||
          args.namespace !== namespace || args.workload !== workload || !expectedDigest ||
          typeof expectedPodDigest !== 'string' || !digest.test(expectedPodDigest)) {
        throw new Error('invalid_arguments');
      }
      const target = { namespace, workload, expectedImage, expectedDigest, expectedPodDigest };
      const deadline = AbortSignal.timeout(8_000);
      try {
        const deployment = await read(deploymentPath, deadline) as Deployment;
        const { metadata } = deployment;
        if (metadata?.namespace !== namespace || metadata.name !== workload || !metadata.uid ||
            !metadata.resourceVersion || deployment.spec?.selector?.matchLabels?.[selectorKey] !== workload) {
          return response({ ...target, status: 'unavailable' }, true);
        }
        const deploymentImage = safeImage(deployment.spec.template?.spec?.containers?.find((item) => item.name === container)?.image);
        const list = await read(podPath, deadline) as PodList;
        if (!Array.isArray(list.items) || list.items.length > podLimit || list.metadata?.continue) {
          return response({ ...target, deploymentImage, status: 'unavailable' }, true);
        }
        const candidates = list.items.flatMap((pod) => {
          const info = pod.metadata;
          const owner = controller(info, 'ReplicaSet');
          if (info?.namespace !== namespace || !info.name || !workloadName.test(info.name) ||
              !owner?.name || !workloadName.test(owner.name) || !owner.uid) return [];
          return [{ pod, info, name: info.name, ownerName: owner.name, ownerUID: owner.uid }];
        });
        const replicaSets = [...new Set(candidates.map(({ ownerName }) => ownerName))];
        if (replicaSets.length > 10) return response({ ...target, deploymentImage, status: 'unavailable' }, true);
        const verified = new Map<string, string>();
        await Promise.all(replicaSets.map(async (name) => {
          const resource = await read(appsPath + '/replicasets/' + name, deadline) as { metadata?: Metadata };
          const rs = resource.metadata;
          const parent = controller(rs, 'Deployment');
          if (rs?.namespace === namespace && rs.name === name && rs.uid &&
              parent?.name === workload && parent.uid === metadata.uid) verified.set(name, rs.uid);
        }));
        const pods = candidates
          .filter(({ ownerName, ownerUID }) => verified.get(ownerName) === ownerUID)
          .map(({ pod, info, name }) => {
            const status = pod.status?.containerStatuses?.find((item) => item.name === container);
            const imageID = safeImage(status?.imageID);
            const ready = !info.deletionTimestamp && status?.ready === true &&
              pod.status?.conditions?.some((condition) => condition.type === 'Ready' && condition.status === 'True') === true;
            return { pod: name, container, ready, image: safeImage(status?.image), imageID,
              comparison: compareImageID(imageID, expectedPodDigest) };
          });
        // Compare both reads so a changing rollout cannot produce a stable pass.
        const current = await read(deploymentPath, deadline) as Deployment;
        const unchanged = current.metadata?.uid === metadata.uid &&
          current.metadata.resourceVersion === metadata.resourceVersion;
        const deploymentDigest = deploymentImage && referenceDigest(deploymentImage);
        let status = 'match';
        if (!unchanged || !converged(deployment, pods.length) || pods.some((pod) => !pod.ready)) {
          status = 'not_converged';
        } else if ((deploymentDigest && deploymentDigest !== expectedDigest) || pods.some((pod) => pod.comparison === 'mismatch')) {
          status = 'mismatch';
        } else if (!deploymentDigest || pods.some((pod) => pod.comparison === 'unverifiable')) {
          status = 'unverifiable';
        }
        return response({ ...target, deploymentImage, status, pods });
      } catch {
        return response({ ...target, status: 'unavailable' }, true);
      }
    },
  };
}
