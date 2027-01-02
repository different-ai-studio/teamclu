#!/usr/bin/env node
// 报销系统示例：验证 TeamClu 签发的身份凭证，自己决定执行、拒绝或要求审批。
// 只用 Node 自带模块。数据在内存里，重启即清空，仅供测试。
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const AUTO_LIMIT = 100; // 不超过这个金额，直接通过
export const MAX_LIMIT = 10000; // 超过这个金额，一律拒绝
const MAX_BODY = 64 * 1024;

class Refusal extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}
const unauthorized = (why) => new Refusal(401, why);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function decodePart(part) {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw unauthorized('凭证格式不对');
}

/** 校验凭证，并确认它就是为这一个请求签发的。 */
export function makeVerifier({ publicKey, audience, keyId, now = () => Date.now() / 1000 }) {
  const used = new Map(); // jti -> exp
  return (token, method, path, body) => {
    let key;
    try {
      key = createPublicKey(publicKey());
    } catch {
      throw new Refusal(412, '示例系统还没有配置有效的公钥');
    }
    if (typeof token !== 'string' || !token) throw unauthorized('缺少 X-TeamClu-Token');
    const parts = token.split('.');
    if (parts.length !== 3) throw unauthorized('凭证格式不对');
    const [h, p, s] = parts;
    const header = decodePart(h);
    if (header.alg !== 'ES256') throw unauthorized('只接受 ES256 签名');
    if (keyId && header.kid !== keyId) throw unauthorized('密钥编号不对');
    const ok = verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    if (!ok) throw unauthorized('签名无效');

    const c = decodePart(p);
    const t = now();
    if (c.iss !== 'teamclu') throw unauthorized('签发方不对');
    if (c.aud !== audience) throw unauthorized(`凭证不是给 ${audience} 的`);
    if (typeof c.exp !== 'number' || c.exp <= t) throw unauthorized('凭证已过期');
    if (typeof c.jti !== 'string' || !c.jti) throw unauthorized('缺少凭证编号');
    if (typeof c.requester !== 'string' || !c.requester) throw unauthorized('缺少发起人');
    if (c.approver !== undefined && (typeof c.approver !== 'string' || !c.approver)) throw unauthorized('审批人无效');
    if (c.method !== method) throw unauthorized('凭证与请求方法不符');
    if (c.path !== path) throw unauthorized('凭证与请求路径不符');
    if (c.body_sha256 !== sha256(body)) throw unauthorized('凭证与请求内容不符');

    for (const [id, exp] of used) if (exp <= t) used.delete(id);
    if (used.has(c.jti)) throw unauthorized('凭证已经用过');
    used.set(c.jti, c.exp);
    return c;
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refusal(413, '请求内容太大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw) {
  try {
    const v = JSON.parse(raw.toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {}
  throw new Refusal(400, '请求内容必须是 JSON 对象');
}

function send(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

const lower = (list) => (list ? new Set(list.map((e) => e.trim().toLowerCase())) : null);

/**
 * staff / managers 不传时，任何通过验签的发起人都算员工，任何审批人都算主管，
 * 方便一个人自己测完整流程。identity 不传时，邮箱和平台用户 ID 两种凭证都接受。
 */
export function createExpenseSystem({ publicKey, audience = 'expense-demo', keyId, identity, staff, managers, now, log = () => {} }) {
  const check = makeVerifier({ publicKey, audience, keyId, now });
  const staffSet = lower(staff);
  const managerSet = lower(managers);
  const expenses = new Map();
  const audit = [];
  let seq = 0;

  /** 需要主管权限的操作：没人批准就要求审批，批准人不是主管就拒绝。 */
  function needManager(c, why) {
    if (!c.approver) throw new Refusal(403, why, { 'x-teamclu-approval': 'required' });
    if (managerSet && !managerSet.has(c.approver.toLowerCase())) throw new Refusal(403, `${c.approver} 不是主管，无权批准`);
  }

  function find(id) {
    const e = expenses.get(id);
    if (!e) throw new Refusal(404, `没有报销单 ${id}`);
    return e;
  }

  function handle(c, method, pathname, raw) {
    if (method === 'POST' && pathname === '/expenses') {
      const { amount, note } = parseJson(raw);
      if (typeof amount !== 'number' || !(amount > 0)) throw new Refusal(400, 'amount 必须是正数');
      if (typeof note !== 'string' || !note.trim()) throw new Refusal(400, 'note 不能为空');
      if (amount > MAX_LIMIT) throw new Refusal(403, `单笔报销不能超过 ${MAX_LIMIT} 元`);
      if (amount > AUTO_LIMIT) needManager(c, `超过 ${AUTO_LIMIT} 元需要主管审批`);
      const e = {
        id: `E${String(++seq).padStart(3, '0')}`,
        amount, note: note.trim(), status: 'submitted',
        requester: c.requester, approver: c.approver ?? null,
      };
      expenses.set(e.id, e);
      return [201, e];
    }
    let m = /^\/expenses\/([A-Za-z0-9]+)$/.exec(pathname);
    if (method === 'DELETE' && m) {
      const e = find(m[1]);
      needManager(c, '删除报销单需要主管审批');
      expenses.delete(e.id);
      return [200, { deleted: e.id }];
    }
    m = /^\/expenses\/([A-Za-z0-9]+)\/pay$/.exec(pathname);
    if (method === 'POST' && m) {
      // 故意在写入之后报错，用来演示「结果未知」。
      find(m[1]).status = 'paid';
      throw new Refusal(500, '模拟故障：付款已记录，但返回了错误');
    }
    throw new Refusal(404, `没有这个接口：${method} ${pathname}`);
  }

  const api = createServer(async (req, res) => {
    const entry = { at: new Date().toISOString(), method: req.method, path: req.url };
    let status, data, headers = {};
    try {
      const raw = await readBody(req);
      const c = check(req.headers['x-teamclu-token'], req.method, req.url, raw);
      const kind = c.identity_type ?? 'email'; // 较早的平台版本不带这个字段
      Object.assign(entry, { callId: c.jti, identityType: kind, requester: c.requester, approver: c.approver ?? null, agent: c.agent ?? '' });
      if (identity && kind !== identity) throw new Refusal(403, `本系统按 ${identity} 认人，凭证用的是 ${kind}`);
      if (staffSet && !staffSet.has(c.requester.toLowerCase())) throw new Refusal(403, `${c.requester} 不是本系统的员工`);
      [status, data] = handle(c, req.method, req.url.split('?')[0], raw);
    } catch (err) {
      if (err instanceof Refusal) ({ status, headers } = err), (data = { error: err.message });
      else (status = 500), (data = { error: '内部错误' });
    }
    entry.status = status;
    entry.outcome = status < 300 ? 'allow' : headers['x-teamclu-approval'] ? 'require_approval' : status < 500 ? 'refused' : 'unknown';
    if (data.error) entry.error = data.error;
    audit.push(entry);
    if (audit.length > 500) audit.shift();
    log(entry);
    send(res, status, data, headers);
  });

  const state = () => ({ expenses: [...expenses.values()], audit });
  // 查看数据的端口只给本机用，不要暴露到公网。
  const admin = createServer((req, res) => {
    if (req.method === 'GET') return send(res, 200, state());
    send(res, 405, { error: '只读' });
  });
  return { api, admin, state };
}

export const listen = (server, port = 0) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      key: { type: 'string', default: 'teamclu.pub.pem' },
      name: { type: 'string', default: 'expense-demo' },
      kid: { type: 'string' },
      port: { type: 'string', default: '8787' },
      'admin-port': { type: 'string', default: '8788' },
      identity: { type: 'string' },
      staff: { type: 'string' },
      managers: { type: 'string' },
    },
  });
  const system = createExpenseSystem({
    publicKey: () => readFileSync(values.key, 'utf8'), // 每次重读，换公钥不用重启
    audience: values.name,
    keyId: values.kid,
    identity: values.identity,
    staff: values.staff?.split(','),
    managers: values.managers?.split(','),
    log: (e) => console.log(`${e.at} ${e.method} ${e.path} -> ${e.status} ${e.outcome}` +
      (e.requester ? ` 发起人=${e.requester}` : '') + (e.approver ? ` 审批人=${e.approver}` : '') + (e.error ? ` (${e.error})` : '')),
  });
  const port = await listen(system.api, Number(values.port));
  const adminPort = await listen(system.admin, Number(values['admin-port']));
  console.log(`报销示例「${values.name}」已启动：http://127.0.0.1:${port}（公钥文件 ${values.key}）`);
  console.log(`查看报销单和日志：curl http://127.0.0.1:${adminPort}/`);
}
