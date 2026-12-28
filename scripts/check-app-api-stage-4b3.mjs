// Disabled Hangzhou Dev candidate only. No cluster client or network access.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';

const ns = 'teamclu-dev';
const writer = 'dev-app-api-key-writer';
const kong = 'dev-apps-internal-kong';
const secret = kong + '-origin-keys';
const gateway = '84e6a790-f9ff-47e5-926b-a7c977bd0b37';
const token = 'APP_API_SCOPED_EVIDENCE_TOKEN';
const flag = 'APP_API_SCOPED_KONG_ENABLED';
let stage = 'JSON input';

function check(value) {
  if (!value) throw Error();
}
function one(values, predicate) {
  const found = values.filter(predicate);
  check(found.length === 1);
  return found[0];
}
function named(values, name) {
  return one(values, (x) => x.name === name);
}
function env(container) {
  check(!container.envFrom?.length);
  const values = Object.create(null);
  for (const { name, ...source } of container.env) {
    check(!(name in values));
    values[name] = source;
  }
  return values;
}
function expectValues(entries, expected) {
  for (const [name, value] of Object.entries(expected)) check(same(entries[name], { value }));
}
function mount(pod, container, path) {
  const m = one(container.volumeMounts, (v) => v.mountPath === path || v.mountPath.startsWith(path + '/'));
  check(m.mountPath === path && m.readOnly === true && !('subPath' in m) && !('subPathExpr' in m));
  return named(pod.volumes, m.name);
}

// Walk nested pod templates, projected sources and ServiceAccount references.
// Only the two exact env entries already checked below may reference this Secret.
function checkEvidenceRefs(value, secretName, allowed) {
  if (!value || typeof value !== 'object' || allowed.has(value)) return;
  for (const [field, child] of Object.entries(value)) {
    if (/secret/i.test(field) && !allowed.has(child)) {
      for (const ref of Array.isArray(child) ? child : [child]) {
        check(ref !== secretName && ref?.name !== secretName && ref?.secretName !== secretName);
      }
    }
    checkEvidenceRefs(child, secretName, allowed);
  }
}

function inspect({ items, review }) {
  check(Array.isArray(items) && !items.some((x) => x.kind === 'Secret'));
  function resource(kind, name, namespace = ns) {
    return one(
      items,
      (x) => x.kind === kind && x.metadata.name === name && (x.metadata.namespace ?? null) === namespace,
    );
  }
  stage = 'writer exclusivity';
  for (const name of [kong, 'cloud-api']) {
    const { replicas = 1 } = resource('Deployment', name).spec;
    check(Number.isInteger(replicas) && replicas > 0);
  }
  const deployment = resource('Deployment', writer).spec;
  const pod = deployment.template.spec;
  check(
    deployment.replicas === 1 &&
      deployment.strategy?.type === 'Recreate' &&
      pod.serviceAccountName === writer &&
      pod.automountServiceAccountToken === true &&
      pod.containers.length === 1 &&
      !pod.initContainers?.length,
  );
  const w = named(pod.containers, 'writer');
  for (const x of items) {
    if (x.metadata.namespace !== ns) continue;
    if (x.kind === 'HorizontalPodAutoscaler' || x.kind === 'ScaledObject') {
      check(x.spec.scaleTargetRef.name !== writer);
    }
    const other =
      x.kind === 'Pod' ? x.spec : (x.spec?.jobTemplate?.spec?.template?.spec ?? x.spec?.template?.spec);
    if (!other) continue;
    const keyVolumes = (other.volumes ?? []).filter(
      (v) => v.secret?.secretName === secret || v.projected?.sources?.some((s) => s.secret?.name === secret),
    );
    if (keyVolumes.length) {
      check(x === resource('Deployment', kong) && keyVolumes.length === 1);
      for (const c of [...other.containers, ...(other.initContainers ?? [])]) {
        if (c !== named(other.containers, 'kong'))
          check(!c.volumeMounts?.some((m) => m.name === keyVolumes[0].name));
      }
    }
    for (const c of [...other.containers, ...(other.initContainers ?? [])]) {
      check(
        !c.env?.some((e) => e.valueFrom?.secretKeyRef?.name === secret) &&
          !c.envFrom?.some((e) => e.secretRef?.name === secret),
      );
    }
    if (other === pod) continue;
    check(other.serviceAccountName !== writer);
    for (const c of [...other.containers, ...(other.initContainers ?? [])]) {
      check(
        !c.image.includes('app-api-key-writer') &&
          !c.env?.some((e) => e.value === secret || e.valueFrom?.secretKeyRef?.name === writer + '-db'),
      );
    }
  }
  stage = 'writer scope and disabled queues';
  const we = env(w);
  expectValues(we, {
    SECRET_NAME: secret,
    ENVIRONMENT_ID: gateway,
    [flag]: 'false',
    APP_API_SCOPED_KEY_WITHDRAWAL_ENABLED: 'false',
  });
  check(
    same(we.DATABASE_URL, { valueFrom: { secretKeyRef: { name: writer + '-db', key: 'DATABASE_URL' } } }) &&
      same(we.SECRET_NAMESPACE, { valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }),
  );
  stage = 'writer RBAC';
  check(resource('ServiceAccount', writer).automountServiceAccountToken === false);
  check(
    same(resource('Role', writer).rules, [
      { apiGroups: [''], resources: ['secrets'], resourceNames: [secret], verbs: ['get', 'patch'] },
    ]),
  );
  const rb = resource('RoleBinding', writer);
  check(
    same(rb.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: writer }) &&
      same(rb.subjects, [{ kind: 'ServiceAccount', name: writer, namespace: ns }]),
  );
  for (const x of items) {
    if (!['RoleBinding', 'ClusterRoleBinding'].includes(x.kind) || x === rb) continue;
    check(
      !(
        x.kind === 'RoleBinding' &&
        x.metadata.namespace === ns &&
        x.roleRef.kind === 'Role' &&
        x.roleRef.name === writer
      ) &&
        !x.subjects?.some(
          (s) =>
            (s.kind === 'ServiceAccount' &&
              s.name === writer &&
              (s.namespace ?? x.metadata.namespace) === ns) ||
            s.name === 'system:serviceaccount:' + ns + ':' + writer ||
            (s.kind === 'Group' &&
              ['system:authenticated', 'system:serviceaccounts', 'system:serviceaccounts:' + ns].includes(
                s.name,
              )),
        ),
    );
  }

  stage = 'admission policy and Deny binding';
  const policy = resource('ValidatingAdmissionPolicy', writer, null).spec;
  const binding = resource('ValidatingAdmissionPolicyBinding', writer, null).spec;
  check(
    same(binding, {
      policyName: writer,
      validationActions: ['Deny'],
      matchResources: {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': ns } },
      },
    }),
  );
  check(
    same(policy, review.policy) &&
      policy.failurePolicy === 'Fail' &&
      same(policy.matchConstraints, {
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
      }) &&
      policy.matchConditions.length === 1 &&
      policy.matchConditions[0].expression.trim() ===
        "request.namespace == 'teamclu-dev' && request.userInfo.username == 'system:serviceaccount:teamclu-dev:dev-app-api-key-writer'",
  );
  // Reject the legacy v1-only artifact even if mistakenly supplied as the review.
  // CEL execution and admission decisions still require separate acceptance.
  const expressions = [...(policy.variables ?? []), ...policy.validations]
    .map((x) => x.expression)
    .join('\n');
  check(
    policy.validations.length &&
      ['oldObject', '-v1', 'v2-', 'teamclu.ai/reservation-', 'teamclu.ai/scoped-withdrawal-fence'].every(
        (term) => expressions.includes(term),
      ),
  );

  stage = 'v1 registry and scoped freeze';
  const cp = resource('Deployment', 'cloud-api').spec.template.spec;
  const cloud = named(cp.containers, 'cloud-api');
  const ce = env(cloud);
  expectValues(ce, {
    APP_API_DIRECT_KONG_ENABLED: 'true',
    APP_API_STAGE_ONE_ENABLED: 'true',
    APP_API_GATEWAY_ENVIRONMENT_ID: gateway,
    APP_API_KONG_MODE: 'registry',
    APP_API_DIRECT_KONG_ADMIN_ORIGIN:
      'http://dev-apps-internal-kong-admin.teamclu-dev.svc.cluster.local:8001',
    [flag]: 'false',
  });
  check(
    !ce.APP_API_STAGE_ONE_APP_ALLOWLIST &&
      !ce.APP_API_KONG_TEAM_ALLOWLIST &&
      !ce.APP_API_DEPLOYMENT_RECEIPT_HANDOFF_PORT &&
      (!ce.APP_API_STAGE_ONE_PUBLISHER_ENABLED ||
        same(ce.APP_API_STAGE_ONE_PUBLISHER_ENABLED, { value: 'false' })),
  );
  stage = 'loopback evidence peer';
  check(cp.containers.length === 2 && !cp.initContainers?.length && !cp.ephemeralContainers?.length);
  const peer = one(cp.containers, (c) => c !== cloud && c.env?.some((e) => e.name === token));
  const ref = review.tokenRef;
  check(
    !cp.hostNetwork &&
      ref.name &&
      ref.key &&
      ![secret, writer + '-db'].includes(ref.name) &&
      same(ce[token], { valueFrom: { secretKeyRef: { name: ref.name, key: ref.key } } }) &&
      same(env(peer)[token], ce[token]),
  );

  // Kubelet expands $(VAR) in these fields. Also block direct shell references
  // and explicit lookups such as printenv, without evaluating shell syntax.
  const tokenName = new RegExp(`\\b${token}\\b`);
  for (const c of [cloud, peer]) {
    const fields = [...c.env.map((e) => e.value), ...(c.command ?? []), ...(c.args ?? [])];
    check(!fields.some((value) => tokenName.test(value)));
  }
  const allowed = new Set([cloud, peer].map((c) => named(c.env, token).valueFrom.secretKeyRef));
  for (const x of items) {
    if (x.metadata.namespace === ns) checkEvidenceRefs(x, ref.name, allowed);
  }

  stage = 'Kong projected keys';
  const kp = resource('Deployment', kong).spec.template.spec;
  const k = named(kp.containers, 'kong');
  const keys = mount(kp, k, '/run/secrets/app-jwt').secret;
  check(keys.secretName === secret && !keys.optional && !('items' in keys));
  stage = 'Kong proof and plugins';
  expectValues(env(k), {
    KONG_NGINX_ADMIN_INCLUDE: '/opt/teamclu/kong/admin.conf',
    KONG_LUA_PACKAGE_PATH: '/opt/teamclu/kong/?.lua;;',
    KONG_PLUGINS: 'acl,basic-auth,kong-upstream-jwt,request-transformer,teamclu-fc-origin',
  });
  const cm = mount(kp, k, '/opt/teamclu/kong').configMap;
  const data = resource('ConfigMap', cm.name).data;
  check(
    !cm.optional &&
      same(data, review.proof) &&
      data['admin.conf'].includes('/teamclu/signing-proof') &&
      data['admin.conf'].includes('/opt/teamclu/kong/signing-proof.lua') &&
      data['signing-proof.lua'].includes('v2-'),
  );
  const paths = {
    'admin.conf': 'admin.conf',
    'signing-proof.lua': 'signing-proof.lua',
    'scope.lua': 'teamclu/scope.lua',
    'origin-token.lua': 'origin-token.lua',
    'origin-handler.lua': 'kong/plugins/teamclu-fc-origin/handler.lua',
    'origin-schema.lua': 'kong/plugins/teamclu-fc-origin/schema.lua',
  };
  check(cm.items.length === Object.keys(paths).length);
  for (const [key, path] of Object.entries(paths)) {
    check(data[key].trim() && one(cm.items, (x) => x.key === key).path === path);
  }

  stage = 'reviewed images';
  const images = [cloud, k, w, peer].map((c) => c.image);
  check(images.every((i) => /^\S+@sha256:[0-9a-f]{64}$/.test(i)) && same(images, review.images));
}

try {
  inspect(JSON.parse(readFileSync(0, 'utf8')));
  console.log('STATIC_ONLY: disabled candidate matches review. Live readiness unverified.');
} catch {
  console.error('BLOCKED: ' + stage);
  process.exitCode = 1;
}
