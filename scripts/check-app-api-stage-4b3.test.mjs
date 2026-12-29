import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./check-app-api-stage-4b3.mjs', import.meta.url));
const ns = 'teamclu-dev',
  writer = 'dev-app-api-key-writer',
  kong = 'dev-apps-internal-kong';
const secret = kong + '-origin-keys',
  gateway = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const image = (name) => name + '@sha256:' + 'a'.repeat(64);
const ref = (name, key) => ({ valueFrom: { secretKeyRef: { name, key } } });
const flag = 'APP_API_SCOPED_KONG_ENABLED';
const token = 'APP_API_SCOPED_EVIDENCE_TOKEN';
function container(name, values) {
  return {
    name,
    image: image(name),
    env: Object.entries(values).map(([name, value]) =>
      typeof value === 'string' ? { name, value } : { name, ...value },
    ),
  };
}
function fixture() {
  const items = [];
  function add(kind, name, fields = {}, namespace = ns) {
    items.push({ kind, metadata: { name, namespace }, ...fields });
  }
  function deploy(name, pod) {
    add('Deployment', name, {
      spec: { replicas: 1, strategy: { type: 'Recreate' }, template: { spec: pod } },
    });
  }
  const w = container('writer', {
    DATABASE_URL: ref(writer + '-db', 'DATABASE_URL'),
    SECRET_NAMESPACE: { valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
    SECRET_NAME: secret,
    ENVIRONMENT_ID: gateway,
    [flag]: 'false',
    APP_API_SCOPED_KEY_WITHDRAWAL_ENABLED: 'false',
  });
  const wp = { serviceAccountName: writer, automountServiceAccountToken: true, containers: [w] };
  deploy(writer, wp);
  add('ServiceAccount', writer, { automountServiceAccountToken: false });
  const role = { apiGroups: [''], resources: ['secrets'], resourceNames: [secret], verbs: ['get', 'patch'] };
  add('Role', writer, { rules: [role] });
  add('RoleBinding', writer, {
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: writer },
    subjects: [{ kind: 'ServiceAccount', name: writer, namespace: ns }],
  });
  // Synthetic expressions exercise structural checks only. These are not deployable policies.
  const policy = {
    failurePolicy: 'Fail',
    matchConstraints: {
      resourceRules: [
        {
          apiGroups: [''],
          apiVersions: ['v1'],
          operations: ['UPDATE'],
          resources: ['secrets'],
          resourceNames: [secret],
          scope: 'Namespaced',
        },
      ],
    },
    matchConditions: [
      {
        name: 'dev-writer',
        expression:
          "request.namespace == 'teamclu-dev' && request.userInfo.username == 'system:serviceaccount:teamclu-dev:dev-app-api-key-writer'",
      },
    ],
    validations: [
      {
        expression:
          'oldObject.data == object.data && has(object.metadata.annotations) && "-v1 v2- teamclu.ai/reservation- teamclu.ai/scoped-withdrawal-fence" != ""',
      },
    ],
  };
  const binding = {
    policyName: writer,
    validationActions: ['Deny'],
    matchResources: {
      namespaceSelector: {
        matchLabels: { 'kubernetes.io/metadata.name': ns },
      },
    },
  };
  add('ValidatingAdmissionPolicy', writer, { spec: policy }, null);
  add('ValidatingAdmissionPolicyBinding', writer, { spec: binding }, null);
  const proof = {
    'admin.conf':
      'location = /teamclu/signing-proof { content_by_lua_file /opt/teamclu/kong/signing-proof.lua; }',
    'signing-proof.lua': '-- v2- /run/secrets/app-jwt/',
    'scope.lua': 'scope',
    'origin-token.lua': 'token',
    'origin-handler.lua': 'handler',
    'origin-schema.lua': 'schema',
  };
  add('ConfigMap', 'proof', { data: proof });
  const k = container('kong', {
    KONG_NGINX_ADMIN_INCLUDE: '/opt/teamclu/kong/admin.conf',
    KONG_LUA_PACKAGE_PATH: '/opt/teamclu/kong/?.lua;;',
    KONG_PLUGINS: 'acl,basic-auth,kong-upstream-jwt,request-transformer,teamclu-fc-origin',
  });
  k.volumeMounts = [
    { name: 'keys', mountPath: '/run/secrets/app-jwt', readOnly: true },
    { name: 'proof', mountPath: '/opt/teamclu/kong', readOnly: true },
  ];
  const keys = { secretName: secret };
  const paths = [
    'admin.conf',
    'signing-proof.lua',
    'teamclu/scope.lua',
    'origin-token.lua',
    'kong/plugins/teamclu-fc-origin/handler.lua',
    'kong/plugins/teamclu-fc-origin/schema.lua',
  ];
  deploy(kong, {
    containers: [k],
    volumes: [
      { name: 'keys', secret: keys },
      {
        name: 'proof',
        configMap: {
          name: 'proof',
          items: Object.keys(proof).map((key, i) => ({ key, path: paths[i] })),
        },
      },
    ],
  });
  const cloud = container('cloud-api', {
    APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_GATEWAY_ENVIRONMENT_ID: gateway,
    APP_API_KONG_MODE: 'registry',
    APP_API_DIRECT_KONG_ADMIN_ORIGIN:
      'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001',
    [flag]: 'false',
    [token]: ref('evidence', 'token'),
  });
  const sidecar = container('evidence', { [token]: ref('evidence', 'token') });
  deploy('cloud-api', { containers: [cloud, sidecar] });
  const review = structuredClone({
    policy,
    proof,
    images: [cloud, k, w, sidecar].map((c) => c.image),
    tokenRef: { name: 'evidence', key: 'token' },
  });
  return { input: { items, review }, wp, w, role, policy, binding, keys, k, cloud, sidecar, proof, items };
}
function run(input) {
  return spawnSync(process.execPath, [cli], { input: JSON.stringify(input), encoding: 'utf8' });
}
test('checks a disabled candidate without granting live readiness', () => {
  const result = run(fixture().input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /STATIC_ONLY/);
});
test('keeps namespace-local writer constraints separate from unrelated resources', () => {
  const { input, items } = fixture();
  items.push(
    {
      ...items[3],
      metadata: { namespace: 'other', name: 'other' },
      subjects: [{ kind: 'ServiceAccount', name: 'other', namespace: 'other' }],
    },
    {
      kind: 'HorizontalPodAutoscaler',
      metadata: { namespace: ns, name: 'other' },
      spec: { scaleTargetRef: { kind: 'Deployment', name: 'cloud-api' } },
    },
  );
  const result = run(input);
  assert.equal(result.status, 0, result.stderr);
});
test('allows unrelated variable expansions in the reviewed containers', () => {
  const { input, cloud, sidecar } = fixture();
  cloud.env.push({ name: 'ALIAS', value: `$(${token}_TTL)` });
  sidecar.command = ['server'];
  sidecar.args = ['--port=$(PORT)'];
  const result = run(input);
  assert.equal(result.status, 0, result.stderr);
});
test('blocks a direct shell reference to the evidence token', () => {
  const { input, sidecar } = fixture();
  sidecar.command = ['sh', '-c', `echo "$${token}"`];
  assert.equal(run(input).status, 1);
});
for (const name of ['cloud', 'sidecar']) {
  for (const field of ['env', 'command', 'args']) {
    test(`blocks evidence token expansion in ${name} ${field}`, () => {
      const f = fixture();
      const value = `$(${token})`;
      if (field === 'env') f[name].env.push({ name: 'ALIAS', value });
      else f[name][field] = ['other', `--sensitive=${value}`];
      const result = run(f.input);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /BLOCKED.*loopback evidence peer/);
      assert.doesNotMatch(result.stderr, /sensitive/);
    });
  }
}
for (const [label, mutate] of [
  [
    'KEDA writer scaler',
    ({ items }) =>
      items.push({
        kind: 'ScaledObject',
        metadata: { namespace: ns, name: 'scale' },
        spec: { scaleTargetRef: { name: writer } },
      }),
  ],
  [
    'ephemeral peer',
    ({ items }) => (items.at(-1).spec.template.spec.ephemeralContainers = [container('other', {})]),
  ],
  [
    'old writer deployment',
    ({ items }) => items.push({ ...items[0], metadata: { namespace: ns, name: 'old' } }),
  ],
  [
    'writer role bound to another account',
    ({ items }) =>
      items.push({
        ...items[3],
        metadata: { namespace: ns, name: 'extra' },
        subjects: [{ kind: 'ServiceAccount', name: 'other', namespace: ns }],
      }),
  ],
  [
    'writer HPA',
    ({ items }) =>
      items.push({
        kind: 'HorizontalPodAutoscaler',
        metadata: { namespace: ns, name: 'extra' },
        spec: {
          scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: writer },
          minReplicas: 2,
          maxReplicas: 3,
        },
      }),
  ],
  [
    'unreviewed token alias sidecar',
    ({ items }) =>
      items
        .at(-1)
        .spec.template.spec.containers.push(container('other', { ALIAS: ref('evidence', 'token') })),
  ],
  [
    'unreviewed sidecar without token',
    ({ items }) => items.at(-1).spec.template.spec.containers.push(container('other', {})),
  ],
  [
    'unreviewed init container',
    ({ items }) => (items.at(-1).spec.template.spec.initContainers = [container('other', {})]),
  ],
  [
    'token alias in trusted peer',
    ({ sidecar }) => sidecar.env.push({ name: 'ALIAS', ...ref('evidence', 'token') }),
  ],
  [
    'evidence via unrelated envFrom',
    ({ items }) =>
      items.push({
        kind: 'Pod',
        metadata: { namespace: ns, name: 'other' },
        spec: {
          containers: [{ image: 'test', name: 'other', envFrom: [{ secretRef: { name: 'evidence' } }] }],
        },
      }),
  ],
  [
    'evidence projected volume',
    ({ wp }) => (wp.volumes = [{ name: 'bad', projected: { sources: [{ secret: { name: 'evidence' } }] } }]),
  ],
  [
    'evidence Secret volume',
    ({ wp }) => (wp.volumes = [{ name: 'bad', secret: { secretName: 'evidence' } }]),
  ],
  ['evidence image pull secret', ({ wp }) => (wp.imagePullSecrets = [{ name: 'evidence' }])],
  [
    'evidence CSI secret',
    ({ wp }) => (wp.volumes = [{ name: 'bad', csi: { nodePublishSecretRef: { name: 'evidence' } } }]),
  ],
  ['rolling writer', ({ items }) => (items[0].spec.strategy.type = 'RollingUpdate')],
  [
    'extra writer binding',
    ({ items }) => items.push({ ...items[3], metadata: { namespace: ns, name: 'extra' } }),
  ],
  ['unmounted provider keys', ({ keys }) => (keys.optional = true)],
  ['missing provider/controller replicas', ({ items }) => (items.at(-1).spec.replicas = 0)],
  [
    'key exposed to sidecar',
    ({ items }) =>
      (items.at(-1).spec.template.spec.volumes = [{ name: 'other', secret: { secretName: secret } }]),
  ],
  [
    'mistakenly pinned v1 policy',
    ({ policy, input }) => {
      policy.validations = [{ expression: 'oldObject.data == object.data' }];
      input.review.policy = policy;
    },
  ],
  [
    'mistakenly pinned old proof',
    ({ proof, input }) => {
      proof['signing-proof.lua'] = 'v1';
      input.review.proof = proof;
    },
  ],
  ['extra RBAC verb', ({ role }) => role.verbs.push('update')],
  ['wrong Secret', ({ keys }) => (keys.secretName = 'other')],
  ['other gateway', ({ w }) => (w.env[3].value = 'another')],
  ['audit only', ({ binding }) => (binding.validationActions = ['Audit'])],
  ['changed policy', ({ policy }) => policy.validations.push({ expression: 'true' })],
  ['missing binding', ({ items }) => items.splice(5, 1)],
  ['partial keys', ({ keys }) => (keys.items = [])],
  ['stale mount', ({ k }) => (k.volumeMounts[0].subPath = 'x')],
  ['proof drift', ({ proof }) => (proof['signing-proof.lua'] = 'v1')],
  ['v1 controller off', ({ cloud }) => (cloud.env[0].value = 'false')],
  ['scoped writes on', ({ w }) => (w.env[4].value = 'true')],
  ['duplicate env', ({ cloud }) => cloud.env.push(cloud.env[0])],
  ['missing evidence', ({ sidecar }) => (sidecar.env = [])],
  ['unreviewed writer', ({ w }) => (w.image = image('old'))],
  ['plaintext token', ({ cloud }) => cloud.env.push({ name: token, value: 'sensitive' })],
])
  test('blocks ' + label, () => {
    const f = fixture();
    mutate(f);
    const result = run(f.input);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /BLOCKED/);
    assert.doesNotMatch(result.stderr, /sensitive/);
  });
