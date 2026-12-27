# 用杭州 dev 的注册表接入 App

只在受准入控制的同团队 QA App 使用。管理员通过 Cloud API 操作，Agent 沿用当前用户权限。以下路径相对 `/v1/apps/{appId}/internal-api`，写请求携带当前用户认证和新的 `Idempotency-Key`。网络中断时用原键及原请求体重试。改变请求体必须换键。

1. 调用方管理员 POST `/caller`，提供方管理员 POST `/provider`，JSON 均只传 `environmentId`。同一 App 可以登记两次，分别开通两个角色。202 仅表示已受理。
2. GET `/enrollment?environmentId=…`。等待提供方从 `provisioning_key` 经 `waiting_projection` 到 `waiting_deploy`。管理员确认常规部署。双角色 App 等两个角色都具备部署条件后一次部署。平台注入调用凭据和公钥，业务代码不读取私钥。
3. 提供方在 Node 服务启动时初始化 `const guard = createGuard()`。对原始内部请求在框架路由之前执行以下逻辑。只把受信常量作为后两个参数。未匹配的内部路径一律终止，禁止落到普通处理器。就绪探针也交给该 guard。尚未开通角色的版本将内部路由整体关闭。

```js
const result = guard(req, 'GET', '/internal/api/v1/items')
if (result.status) {
  res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'})
  return res.end(JSON.stringify(result.body ?? {}))
}
return serveItems(result.callerAppId, res)
```

4. 等待角色 `ready`，检查 provider 的 `guardStatus`、指纹、部署 attempt 和受信 `gatewayHost`。负探针通过只证明缺失和错误 JWT 被拒绝。还要用真实 Kong 请求证明验签成功。不要自动接受风险。
5. 提供方管理员 GET `/routes?environmentId=…`，对新 UUID 或已有路由 PUT `/routes/{routeId}`。请求示例中的环境和调用方使用实际 UUID。首次 expectedVersion 为 0，后续使用 GET 版本。每次提交完整调用方列表。

```js
const grant = {environmentId, expectedVersion:0, method:'GET', path:'/internal/api/v1/items',
  enabled:true, callerAppIds:[callerAppId]}
```

6. GET 核对 applied 和代数。调用方部署代码中用 `await callProvider(gatewayHost,'GET','/internal/api/v1/items')`。示例只返回状态和请求 ID。目标 Host 取受信配置，禁止用户输入、任意 URL 或跟随重定向。私网 HTTP 传输 Basic，禁止外网使用。用户登录 JWT 无法替代内部 JWT。
7. 选择性撤权时从列表移除一个调用方。彻底禁用时传 `enabled:false,callerAppIds:[]`。核对 GET 后继续实测直到连续拒绝，代理收敛有延迟。停用角色用 POST `/enrollment/actions`，传 environmentId、role、当前角色 expectedVersion、action=suspend。失败后排除原因再用 retry。改变方法或路径先登记新路由并验证，再通知调用方迁移、停用旧路由。输入输出变化需评估兼容性。

执行 `node --test examples/internal-api/guard.test.mjs`。故障处理见[运行手册](../../docs/operations/app-api-stage-1b.md)。
