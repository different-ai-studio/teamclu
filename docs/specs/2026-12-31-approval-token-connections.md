# 签发身份凭证的业务连接

- **Date**: 2026-12-31
- **Status**: 代码已写完。云端、数据库和网页端的测试已跑通；**daemon 的代码和测试没有编译运行过，整体没有部署**（见第 8 节）
- **一句话**: 业务系统自己按「是谁在操作」决定执行、拒绝或要求审批；云端只负责证明是谁，不保存业务系统的凭据，也不替它发请求。
- **Related**: `2026-12-26-approval-api-rules-design.md`（云端代发的连接，继续可用）、`2026-12-24-skill-approval-phase1-design.md`

## 1. 两种连接

管理员新建业务连接时选一种，建好后不能改。

| | 云端代发（原有） | 签发身份凭证（新增） |
|---|---|---|
| 凭据 | 存在云端 | 不存。云端只有一把签名私钥，业务系统拿公钥验签 |
| 谁发请求 | 云端 | agent 所在的机器 |
| 谁决定要不要审批 | 平台上的接口规则 | 业务系统，按发起人自己的权限 |
| 审批通过后 | 云端执行 | agent 的机器再发一次，凭证里多一项审批人 |
| 谁能配置 | 管理员（含受管理员委托的 agent） | 只能是人：团队所有者或管理员 |

技能用的命令不变：

```bash
amuxd approval call crm PATCH /customers/C001 --body-file body.json --reason "客户来电要求更换"
```

## 2. 凭证

一次请求一张，ES256 签名的 JWT，放在请求头 `X-TeamClu-Token`。

| 字段 | 含义 |
|---|---|
| 头部 `kid` | 连接当前的签名密钥编号 |
| `iss` | 固定 `teamclu` |
| `aud` | 连接名称 |
| `jti` | 这次调用的编号，同时作为 `Idempotency-Key` 请求头 |
| `iat` / `exp` | 签发时间，有效 5 分钟 |
| `requester` | 发起人的邮箱：这一轮对话是谁的消息触发的 |
| `approver` | 审批人的邮箱，只在审批通过后的那次请求里有 |
| `agent` | agent 的显示名，仅供记录 |
| `method` / `path` | 这张凭证只对这一个方法和路径有效，`path` 含查询参数 |
| `body_sha256` | 请求内容的 SHA-256（小写十六进制）；没有内容时是空字符串的摘要 |

邮箱是平台上已验证的真实邮箱，是双方对应账号的唯一标识。发起人没有已验证邮箱时不签发，返回 `requester_email_missing`。

业务系统要做的事：用公钥验签，核对 `aud`、有效期、方法、路径和内容摘要，同一个 `jti` 只接受一次，然后按 `requester`（以及有的话 `approver`）自己的权限处理。

## 3. 业务系统的三种回答

| 回答 | 平台的理解 | 技能看到的 |
|---|---|---|
| 2xx | 已执行 | `decision: allow`，`result` 是业务系统的回答 |
| 403 且带响应头 `X-TeamClu-Approval: required` | 这个人不能直接做，但可以申请审批 | `decision: require_approval`，生成审批单 |
| 其他 4xx | 拒绝，没有改动 | 退出码 2 和业务系统的说明 |
| 超时、连接中断、5xx、重定向 | 结果未知，可能已经改了 | 退出码 8：去业务系统核对，不要重试 |

连接不上业务系统（请求没有发出去）算「没有执行」，不算未知。

## 4. 流程

### 4.1 直接执行或被拒绝

1. 技能执行 `amuxd approval call`。daemon 认出是哪一轮对话在调用，把请求内容序列化一次，算出摘要。
2. daemon 向云端要凭证：`POST /v1/teams/{team}/approval-tokens`，只带连接名、方法、路径、摘要和原因，**不带内容**。
3. 云端确认发起人、取邮箱、记一条调用记录、签发凭证，返回凭证、连接地址和调用编号。
4. daemon 把请求发到 `连接地址 + 路径`：不跟随重定向，不重试，60 秒超时，只发到连接自己的主机。
5. daemon 把结果报给云端：`POST /v1/teams/{team}/approval-tokens/{调用编号}/result`。

云端回答「这个连接由云端代发」（409 `approval_connection_forward_mode`）时，daemon 改走原来的 `approval-calls`。所以同一条命令对两种连接都能用。

### 4.2 需要审批

1. 业务系统回答 403 + `X-TeamClu-Approval: required`。
2. daemon 上报 `approval_required`，这时才把请求内容交给云端。云端核对内容和签发时的摘要一致，然后生成待审批的审批单，在原会话里发一张卡片。连接上没有可用的审批人时返回 `no_eligible_approver`，不生成审批单。
3. 审批人在平台上批准。云端不执行，审批单变成 **已批准，待执行**（`approved`），并在原会话里唤醒 agent，告诉它执行：

   ```bash
   amuxd approval run <审批单编号>
   ```

4. daemon 向云端取这张单：`POST /v1/teams/{team}/approval-requests/{id}/token`。云端只交给当初提交这张单的 agent，而且只交一次（审批单变成执行中），返回存下来的请求和一张带 `approver` 的新凭证。
5. daemon 原样发出存下来的请求，把结果报给云端。审批单变成成功、失败或结果未知，原会话里的卡片更新。

agent 只传审批单编号。请求的方法、路径和内容以云端存的为准，不由模型重新拼。

## 5. 审批单状态

```
pending ──批准──▶ approved ──取走──▶ executing ──▶ succeeded / failed / unknown
   │                 │
   └─ rejected       └─ 到期未执行 ──▶ expired
```

`approved` 只出现在签发身份凭证的连接上。云端代发的连接仍然是 `pending → executing → …`。审批单的有效期从提交时算起 24 小时，批准不会延长：到期时还没有执行的会过期，需要重新提交。

审批通过后的那次请求如果又被业务系统要求审批，按失败处理，不会再生成一张审批单。

## 6. 数据

迁移 `20261231160000_approval_token_calls.sql`：

- 表 `amux.approval_token_calls`：每签发一张凭证一行。记录连接、发起人、审批人、agent、会话、方法、路径、内容摘要、原因、签发和到期时间，以及上报的结果和 HTTP 状态。**不存请求内容，也不存凭证本身。** 只有服务端能读写。
- 函数 `amux.approval_requester_email`：取一个人已验证的真实邮箱。
- 审批单状态增加 `approved`；`approval_claim_execution` 对这类连接返回 `approved`；新增 `approval_take_for_agent`，把「已批准」交给提交它的 agent 一次。
- 过期清理和通知补发都覆盖 `approved`。

需要审批时，请求内容原文存在审批单的 `api_request.bodyText` 里，审批通过后原样发出。

## 7. 接口

| 接口 | 谁调用 | 作用 |
|---|---|---|
| `POST /v1/teams/{team}/approval-tokens` | daemon | 为一次请求签发凭证 |
| `POST /v1/teams/{team}/approval-tokens/{callId}/result` | daemon | 上报结果；需要审批时带上内容并生成审批单 |
| `POST /v1/teams/{team}/approval-requests/{id}/token` | daemon | 取走已批准的审批单和带审批人的凭证 |

契约见 `docs/openapi/teamclu-api.v1.yaml`。daemon 本地新增 `POST /v1/team/approval-requests/{id}/run`，对应命令 `amuxd approval run`。

连接的新建、改地址、换密钥、设置审批人在上一步已经完成（迁移 `20261231150000`，设置页「审批动作」）。

## 8. 现状和上线前要做的事

### 已经验证的（2026-12-31，开发机）

- **Cloud API**（`services/fc`）：`tsc -p tsconfig.test.json` 通过；`test/approvals/*.test.ts` 共 169 条全部通过，其中新增 36 条：
  - `token.test.ts`：三个接口在服务层的行为。签出的凭证用连接的公钥验签，核对每一项声明；调用记录只有摘要没有 body；结果只能由签出凭证的 agent 上报一次；被要求审批时生成审批单；摘要对不上时拒绝且可以重报；批准后只交给提交它的 agent 一次；过期、连接改动、审批人没有邮箱；六种结果对应的终态和原因。
  - `store.test.ts`：同一流程经过仓库层，核对写进 `approval_token_calls`、`approval_requests` 和会话消息的内容。
  - `routes.test.ts`：三条路由的路径、参数和状态码。
- **数据库**：全部迁移在 CI 使用的 Postgres 镜像上应用成功（`20261231160000` 是第一次应用）。新增 `tests/080_approval_token_calls.sql`，46 条断言全部通过：调用记录表的约束和权限、`approval_requester_email` 的取值规则、令牌连接批准后变成 `approved`、`approval_take_for_agent` 只交一次且只交给提交的 agent、批准后没人执行会过期并通知会话。全量 238 个测试文件跑了一遍，237 个通过；`app_promotion_requests.test.sql` 因为拿不到表锁失败一次，单独重跑通过，和审批无关。
- **桌面和网页端**（`packages/app`）：审批相关 10 个测试文件 73 条全部通过，改动的文件 ESLint 通过。这一轮补了两处：审批人批准令牌连接的申请后提示「已批准，等待执行」；三种新的失败原因（批准后业务系统仍要求审批、发起人或审批人没有已验证的邮箱）有了中英文说明。全量 `tsc` 只剩 `src/lib/dynamic-ui/streaming.ts` 的两条报错，是开发机上依赖目录缺 `@json-render` 包，和这批改动无关。

### 还没有验证的

1. **daemon 没有编译通过过，它的测试一条都没有运行过。** 在 Docker 里启动过一次测试构建，21 分钟内没有出现编译错误，但没有等到链接和运行就停了；那一次构建不包含后来加进 `http/server.rs` 的路由测试。上线前要跑 `pnpm rust:check` 和 `pnpm daemon:test`，重点是：
   - `http/approval_token.rs`：除原有 4 条外新增 10 条，用本机的一个假业务系统验证带凭证发送一次、请求头和 body 原样、五种结果的上报、不跟随重定向、路径不能离开连接的主机、成功后上报丢失仍算成功、回显里的凭证被遮盖。为了连本机的假业务系统，`target_url` 只在 `cfg(test)` 下接受 `http://127.0.0.1`，正式构建仍然只接受 https。
   - `http/server.rs`：`a_token_connection_request_is_sent_from_this_machine`，从 `approval-calls` 和 `approval-requests/:id/run` 两条路由走完整流程。
   - `cli/approval.rs` 的 `run_takes_only_the_request_id`，`daemon/server/messaging.rs` 的 `an_approved_request_tells_the_agent_the_one_command_to_run`。
2. 用一个真实的测试业务系统把第 4 节的两条流程各走一遍，包括结果未知和重复上报。
3. `redocly lint` 检查契约。

部署顺序：先应用迁移 `20261231150000` 和 `20261231160000`，再发布 Cloud API，最后发布 daemon。旧版 daemon 遇到这类连接会被云端拒绝（`approval_connection_token_mode`），不会发出请求。新版 daemon 遇到还没有新接口的旧云端，会退回原来的 `approval-calls`。

### 还没有做的

- iOS 和 Expo 客户端没有改动，也没有查过它们怎么显示 `approved` 状态。
- 调用记录（`approval_token_calls`）还没有查看界面。
- 网页端审批按钮的文字仍是「批准并执行」，对令牌连接来说批准后是由 agent 所在的机器执行。
- 云端代发的连接和接口规则的配置权限没有改动，仍然可以由受管理员委托的 agent 配置。
