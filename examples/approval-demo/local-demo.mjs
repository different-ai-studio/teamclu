// 本地演练：用仓库里真实的 Cloud API 审批逻辑和签名代码，把示例完整跑一遍。
// 数据库、会话和 amuxd 在这里用内存实现代替，不连任何线上环境。
// 运行：node --import ./services/fc/node_modules/tsx/dist/loader.mjs examples/approval-demo/local-demo.mjs [--user-id]
// 加 --user-id：两个人都没有邮箱，连接按平台用户 ID 认人。
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createExpenseSystem, listen } from './server.mjs';

process.env.APP_SECRETS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
const fc = '../../services/fc/src/lib/approvals/';
const { makeApprovalService } = await import(`${fc}service.ts`);
const { newSigningKey, signApprovalToken } = await import(`${fc}signing-key.ts`);
const { readConnectionWrite } = await import(`${fc}validation.ts`);

const sha = (s) => createHash('sha256').update(s).digest('hex');
const iso = () => new Date().toISOString();
const TEAM = 'team-demo', SESSION = randomUUID(), MESSAGE = randomUUID();
const agent = { userId: 'u-agent', actorId: 'a-agent', actorType: 'agent' };
const li = { userId: 'u-li', actorId: 'a-li', actorType: 'member' };
const chen = { userId: 'u-chen', actorId: 'a-chen', actorType: 'member' };
const byId = process.argv.includes('--user-id');
const emails = byId ? {} : { 'u-li': 'xiaoli@example.com', 'u-chen': 'chen@example.com' };
const who = (u) => (byId ? u : emails[u]);

// ---- 准备：连接、密钥、业务系统 ----
const key = await newSigningKey();
const { name, baseUrl, status, identityMode } = readConnectionWrite({ name: 'expense-demo', baseUrl: 'https://expense.example.com', identityMode: byId ? 'user_id' : 'email' });
const conn = { id: 'c1', team_id: TEAM, name, base_url: baseUrl, status, secret_ciphertext: key.sealedPrivateKey, signing_key_id: key.keyId, identity_mode: identityMode };
const action = { id: 'act1', team_id: TEAM, code: 'connection.token_c1', name, connection_id: 'c1', version: 1, status: 'active' };
const system = createExpenseSystem({
  publicKey: () => key.publicKeyPem, audience: name, keyId: key.keyId,
  identity: identityMode, staff: [who('u-li'), who('u-chen')], managers: [who('u-chen')],
});
const local = `http://127.0.0.1:${await listen(system.api)}`;

// ---- 内存版存储，状态流转与数据库函数一致 ----
let caller = agent;
const rows = new Map(), calls = new Map(), events = [];
const decide = (id, userId, actorId, note, to) => {
  const r = rows.get(id);
  if (!r) return 'not_found';
  if (userId !== chen.userId) return 'role_missing';
  if (r.status !== 'pending') return 'not_pending';
  rows.set(id, { ...r, status: to, decided_by_user_id: userId, decided_by_actor_id: actorId, decided_at: iso(), decision_note: note });
  return to;
};
const store = {
  callerIdentity: async () => caller,
  isTeamAdmin: async () => false,
  getAction: async () => action,
  getConnection: async () => conn,
  getConnectionByName: async (_t, n) => (n === name ? conn : null),
  isActiveMember: async () => true,
  approverReason: async (_t, u) => (u === chen.userId ? null : 'role_missing'),
  hasOtherApprover: async () => true,
  resolveTrigger: async () => ({ userId: li.userId, actorId: li.actorId }),
  insertRequest: async (row) => {
    const r = { ...row, id: randomUUID(), created_at: iso(), decided_by_actor_id: null, decided_at: null, decision_note: null, executed_at: null, result_summary: null };
    rows.set(r.id, r);
    return r;
  },
  getRequest: async (_t, id) => rows.get(id) ?? null,
  listRequests: async (_t, o) => [...rows.values()].filter((r) => !o.statuses || o.statuses.includes(r.status)),
  settle: async () => {},
  claim: async (id, u, a, n) => decide(id, u, a, n, 'approved'),
  reject: async (id, u, a, n) => decide(id, u, a, n, 'rejected'),
  finish: async (id, to, result) => {
    const r = rows.get(id);
    if (r?.status !== 'executing') return false;
    rows.set(id, { ...r, status: to, result_summary: result, executed_at: iso() });
    return true;
  },
  takeDueNotices: async () => [],
  ackNotice: async () => {},
};
const tokenStore = {
  verifiedEmail: async (u) => emails[u] ?? null,
  platformUserId: async (u) => u,
  actorName: async () => '报销助手',
  builtinAction: async () => action,
  insertCall: async (row) => {
    const c = { ...row, id: randomUUID(), issued_at: iso(), outcome: null, http_status: null, reported_at: null };
    calls.set(c.id, c);
    return c;
  },
  getCall: async (_t, id) => calls.get(id) ?? null,
  reportCall: async (id, outcome, httpStatus) => {
    const c = calls.get(id);
    if (!c || c.outcome) return null;
    calls.set(id, { ...c, outcome, http_status: httpStatus, reported_at: iso() });
    return calls.get(id);
  },
  takeForAgent: async (id, actorId) => {
    const r = rows.get(id);
    if (!r || r.agent_actor_id !== actorId) return 'not_found';
    if (r.status !== 'approved') return 'not_approved';
    rows.set(id, { ...r, status: 'executing' });
    return 'taken';
  },
};
const cloud = makeApprovalService({
  store,
  postSessionEvent: async (e) => (events.push(e), { delivered: Promise.resolve() }),
  tokens: { store: tokenStore, sign: (c, claims) => signApprovalToken(c.secret_ciphertext, c.signing_key_id, claims) },
});

// ---- 代替 amuxd：同样的请求头和结果分类（apps/daemon/src/http/approval_token.rs）----
async function post(token, callId, method, path, body) {
  const headers = { 'idempotency-key': callId, accept: 'application/json' };
  if (token) headers['x-teamclu-token'] = token;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(local + path, { method, headers, body: body || undefined, redirect: 'manual' });
  return { status: res.status, held: res.headers.get('x-teamclu-approval') === 'required', data: await res.json() };
}
async function sendAndReport(grant, method, path, body) {
  const r = await post(grant.token, grant.callId, method, path, body);
  const outcome = r.status < 300 ? 'succeeded' : r.status === 403 && r.held ? 'approval_required' : r.status >= 400 && r.status < 500 ? 'failed' : 'unknown';
  const reported = await cloud.reportTokenResult(TEAM, grant.callId, {
    outcome, httpStatus: r.status, ...(outcome === 'approval_required' ? { bodyText: body } : {}),
  });
  return { ...r, outcome, callId: grant.callId, decision: outcome === 'succeeded' ? 'allow' : reported.decision, request: reported.request };
}
const issue = (method, path, body, reason) =>
  cloud.issueToken(TEAM, { connection: name, method, path, bodySha256: sha(body), reason, sessionId: SESSION, triggerMessageId: MESSAGE });
async function call(method, path, obj, reason = '') {
  const body = obj ? JSON.stringify(obj) : '';
  return sendAndReport(await issue(method, path, body, reason), method, path, body);
}
async function run(id) {
  const g = await cloud.takeApprovedToken(TEAM, id);
  return sendAndReport(g, g.request.method, g.request.path, g.request.bodyText);
}
async function as(who, fn) {
  caller = who;
  try { return await fn(); } finally { caller = agent; }
}
const code = (c) => (e) => (assert.equal(e.code, c), true);
const count = () => system.state().expenses.length;
const last = () => system.state().audit.at(-1);
let n = 0;
const ok = (title, detail) => console.log(`✓ ${++n}. ${title}\n     ${detail}`);

try {
  // 1
  let r = await call('POST', '/expenses', { amount: 60, note: '打车' });
  assert.equal(r.decision, 'allow');
  assert.equal(r.data.requester, who('u-li'));
  assert.equal(r.data.approver, null);
  ok('小额报销 60 元，直接通过', `decision=allow，报销单 ${r.data.id}，发起人 ${r.data.requester}`);
  await assert.rejects(cloud.reportTokenResult(TEAM, r.callId, { outcome: 'succeeded', httpStatus: 201 }), code('approval_token_already_reported'));

  // 2
  r = await call('POST', '/expenses', { amount: 50000, note: '买服务器' });
  assert.equal(r.status, 403);
  assert.equal(r.outcome, 'failed');
  assert.equal(rows.size, 0);
  ok('报销 50000 元，业务系统直接拒绝', `403「${r.data.error}」，没有生成审批单`);

  // 3
  r = await call('POST', '/expenses', { amount: 800, note: '客户招待' }, '周五宴请客户');
  assert.equal(r.decision, 'require_approval');
  const id = r.request.id;
  assert.equal(count(), 1);
  assert.equal(events.at(-1).wake, false);
  ok('报销 800 元，转入审批', `审批单 ${id.slice(0, 8)} 状态 ${r.request.status}，业务数据未变；审批人看到：${r.request.params.request} ${JSON.stringify(JSON.parse(r.request.params.body))}，原因「${r.request.reason}」`);

  // 4
  await assert.rejects(run(id), code('approval_not_approved'));
  await assert.rejects(cloud.approve(TEAM, id, {}), code('human_member_required'));
  await assert.rejects(as(li, () => cloud.approve(TEAM, id, {})), code('approval_not_permitted'));
  ok('越权操作都被挡住', '批准前不能执行；agent 不能批准；没有审批角色的人不能批准');

  // 5
  const todo = await as(chen, () => cloud.list(TEAM, 'to_approve'));
  assert.equal(todo.length, 1);
  const approved = await as(chen, () => cloud.approve(TEAM, id, { note: '同意' }));
  assert.equal(approved.status, 'approved');
  assert.equal(events.at(-1).wake, true);
  await assert.rejects(as(chen, () => cloud.approve(TEAM, id, {})), code('approval_not_pending'));
  ok('主管批准', '状态 approved，唤醒原会话里的 agent；重复批准被拒绝');

  // 6
  r = await run(id);
  assert.equal(r.decision, 'allow');
  assert.equal(r.data.amount, 800);
  assert.equal(last().approver, who('u-chen'));
  assert.equal((await cloud.get(TEAM, id)).status, 'succeeded');
  await assert.rejects(run(id), code('approval_not_approved'));
  ok('agent 执行已批准的请求', `报销单 ${r.data.id} 已创建，发起人 ${r.data.requester}，审批人 ${r.data.approver}；审批单 succeeded，不能再执行第二次`);

  // 7
  r = await call('POST', '/expenses', { amount: 2000, note: '团建' });
  const id2 = r.request.id;
  await assert.rejects(as(chen, () => cloud.reject(TEAM, id2, {})), code('validation_failed'));
  await as(chen, () => cloud.reject(TEAM, id2, { note: '本月预算已用完' }));
  await assert.rejects(run(id2), code('approval_not_approved'));
  assert.equal(count(), 2);
  ok('主管拒绝', '必须填写拒绝原因；状态 rejected，无法执行，业务数据未变');

  // 8
  r = await call('DELETE', '/expenses/E001', null, '重复提交');
  await as(chen, () => cloud.approve(TEAM, r.request.id, {}));
  const del = await run(r.request.id);
  assert.equal(del.data.deleted, 'E001');
  ok('没有请求内容的 DELETE 也走通审批', 'E001 已删除');

  // 9
  r = await call('POST', '/expenses/E002/pay');
  assert.equal(r.outcome, 'unknown');
  assert.equal(system.state().expenses[0].status, 'paid');
  ok('业务系统返回 500，记为结果未知', '付款其实已经记录，所以这种情况要去业务系统核对，不能重试');

  // 10
  const body = JSON.stringify({ amount: 10, note: 'x' });
  const g = await issue('POST', '/expenses', body);
  const tampered = JSON.stringify({ amount: 99, note: 'x' });
  assert.equal((await post(null, 'x', 'POST', '/expenses', body)).status, 401);
  assert.equal((await post(g.token, g.callId, 'POST', '/expenses', tampered)).status, 401);
  assert.equal((await post(g.token, g.callId, 'POST', '/expenses?x=1', body)).status, 401);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const [h, p] = g.token.split('.');
  const forged = `${h}.${b64({ ...JSON.parse(Buffer.from(p, 'base64url')), approver: who('u-chen') })}`;
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const sig = sign('sha256', Buffer.from(forged), { key: other, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  assert.equal((await post(`${forged}.${sig}`, g.callId, 'POST', '/expenses', body)).status, 401);
  assert.equal((await post(`${b64({ alg: 'none' })}.${p}.`, g.callId, 'POST', '/expenses', body)).status, 401);
  assert.equal((await post(g.token, g.callId, 'POST', '/expenses', body)).status, 201);
  assert.equal((await post(g.token, g.callId, 'POST', '/expenses', body)).status, 401);
  const expired = await signApprovalToken(key.sealedPrivateKey, key.keyId, {
    callId: randomUUID(), audience: name, issuedAt: Math.floor(Date.now() / 1000) - 600,
    identityType: identityMode, requester: who('u-li'), agent: '', method: 'POST', path: '/expenses', bodySha256: sha(body),
  });
  assert.equal((await post(expired, 'x', 'POST', '/expenses', body)).status, 401);
  ok('无效凭证全部被拒（401）', '缺少凭证、篡改内容或路径、伪造审批人、换算法、重复使用、过期');

  console.log(`\n全部 ${n} 项通过。云端调用记录 ${calls.size} 条，审批单 ${rows.size} 张。`);
} finally {
  system.api.closeAllConnections();
  system.api.close();
}
