# 签发身份凭证的业务连接

- **Date**: 2026-12-31
- **Status**: 代码已完成，随 #2889 合入 `dev`；验证情况见第 8 节。正式使用前要满足第 9 节的条件
- **一句话**: 业务系统自己按「是谁在操作」决定执行、拒绝或要求审批；云端只负责证明是谁，不保存业务系统的凭据，也不替它发请求。
- **Related**: [给业务系统开发的接入说明](2026-12-31-business-system-integration-guide.md)

## 1. 业务连接

| | |
|---|---|
| 凭据 | 不存。云端只有一把签名私钥，业务系统拿公钥验签 |
| 谁发请求 | agent 所在的机器 |
| 谁决定要不要审批 | 业务系统，按发起人自己的权限 |
| 审批通过后 | agent 的机器再发一次，凭证里多一项审批人 |
| 谁能配置 | 只能是人：团队所有者或管理员。agent 一律拒绝（`human_member_required`） |

管理员在「设置 → 团队管理 → 审批」里新建业务连接，只填名称、HTTPS 地址、认人方式和谁能审批。保存后把公钥交给业务系统。平台上不再配置接口规则或审批动作。

技能用的命令：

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
| `identity_type` | `email` 或 `user_id`，说明 `requester` 和 `approver` 里是什么 |
| `requester` | 发起人：这一轮对话是谁的消息触发的 |
| `approver` | 审批人，只在审批通过后的那次请求里有 |
| `agent` | agent 的显示名，仅供记录 |
| `method` / `path` | 这张凭证只对这一个方法和路径有效，`path` 含查询参数 |
| `body_sha256` | 请求内容的 SHA-256（小写十六进制）；没有内容时是空字符串的摘要 |

### 2.1 认人方式

每个连接选一种（接口字段 `identityMode`）。凭证里只带所选的这一种。

| 方式 | `requester` / `approver` | 适用 | 取不到时 |
|---|---|---|---|
| `email`（默认） | 平台上已验证的真实邮箱 | 两边邮箱一致的业务系统 | `requester_email_missing` / `approver_email_missing` |
| `user_id` | 平台用户 ID（`actors.user_id`，即成员在这个团队里使用的登录账号 ID） | 认识这个 ID 的系统，例如同一组织的平台应用 | `requester_identity_unavailable` / `approver_identity_unavailable` |

- `user_id` 不需要邮箱，企业微信、手机号登录的成员都能用。应用登录会把访客换成他在应用所属组织里的账号（`apps-tenant-identity.ts`），所以同一组织的应用在 `X-Teamclu-User-Id` 里收到的通常就是这个值。跨组织的应用收到的是另一个 ID，对不上。
- 已删除的账号和组织共用的支持账号（`teamclu.support`）不能用 `user_id` 签发。支持账号由多名平台运营共用，并且持有 owner 角色。
- 凭证里的用户 ID 只证明这个人是团队的有效成员，不代表他通过了应用网关的准入和角色检查。接收方要自己检查权限。
- 改认人方式和改地址一样，会作废还没执行的审批单。调用记录和审批单各自记下当时的方式，执行时和连接当前的方式不一致也作废。
- 新建时不传 `identityMode` 按 `email` 处理，修改时不传则保持原值，旧客户端不会把它改回去。

业务系统要做的事：用公钥验签，核对 `aud`、有效期、方法、路径和内容摘要，同一个 `jti` 只接受一次，然后按 `requester`（以及有的话 `approver`）自己的权限处理。细节和自测清单见[接入说明](2026-12-31-business-system-integration-guide.md)。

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
3. 云端确认发起人、按认人方式取邮箱或用户 ID、记一条调用记录、签发凭证，返回凭证、连接地址和调用编号。
4. daemon 把请求发到 `连接地址 + 路径`：不跟随重定向，不重试，60 秒超时，只发到连接自己的主机。
5. daemon 把结果报给云端：`POST /v1/teams/{team}/approval-tokens/{调用编号}/result`。

云端拒绝签发时，请求不会发出，错误原样返回。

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

审批单的有效期从提交时算起 24 小时，批准不会延长：到期时还没有执行的会过期，需要重新提交。

审批通过后的那次请求如果又被业务系统要求审批，按失败处理，不会再生成一张审批单。

### 5.1 规则

- 角色沿用组织级；业务连接、审批角色的授权和审批单都归属团队，不跨团队生效。
- 发起人和审批人都必须是该团队的有效真人成员（`actors.actor_type = 'member'` 且 `members.status = 'active'`）。agent 账号会复制邀请人的角色，只查角色会把 agent 当成有资格的人。
- 审批人要具备连接上配置的审批角色。发起人具备这个角色时，也可以批准自己的申请。
- 批准时用数据库的原子更新，重复点击或多人同时批准只有一次生效。
- 连接的地址或认人方式改了，还没执行的审批单作废（`stale`）。
- `executing` 超过时限的审批单标为 `unknown`。
- 过期、执行超时和作废的结果，由云端后台任务约每 30 秒检查一次，发回原会话并唤醒 agent。批准和拒绝的结果当场发回，没发成功的由同一个任务从约两分钟后重试，超过一天放弃。同一结果的消息 id 固定，不会重复出现。

## 6. 数据

所有表只允许云端服务直接读写。

- `amux.approval_connections`：业务连接。签名私钥加密后存在 `secret_ciphertext`，依赖部署环境配置 `APP_SECRETS_ENCRYPTION_KEY`；公钥在 `signing_public_key`。`mode` 固定写 `token`。
- `amux.approval_actions`：每个连接在新建时由数据库自动生成一条内置动作（`builtin`），名称跟随连接。审批单挂在它上面；改连接地址或认人方式时它的版本加一。
- `amux.approval_action_roles`：内置动作的 `approve` 角色就是连接的审批人。角色必须属于该团队所在的组织，仍被引用的角色不能直接删除。
- `amux.approval_requests`：审批单，同时是操作记录。

迁移 `20270102102000_approval_token_calls.sql`：

- 表 `amux.approval_token_calls`：每签发一张凭证一行。记录连接、发起人、审批人、agent、会话、方法、路径、内容摘要、原因、签发和到期时间，以及上报的结果和 HTTP 状态。**不存请求内容，也不存凭证本身。** 只有服务端能读写。
- 审批单状态增加 `approved`。`approval_claim_request` 先调用原来的 `approval_claim_execution` 判断能不能批准，再在同一个事务里把这类连接的审批单改成 `approved` 并返回 `approved`。`approval_take_for_agent` 把「已批准」交给提交它的 agent 一次。
- 过期清理和通知补发改走 `approval_settle_requests` 和 `approval_take_due_request_notices`，都覆盖 `approved`。
- 判断「这一轮是谁触发的」改用 `approval_resolve_current_turn`（迁移 `20270102100000`）：消息必须 @ 了这个 agent、之后没有新的消息 @ 它、agent 还没有回复，并且不超过 30 分钟。

这些都是新增的 SECURITY INVOKER 函数，只有 `service_role` 能调用，原有函数保持不变。原因是杭州的迁移角色不能新建 SECURITY DEFINER 函数，也不一定能替换旧属主的函数（见 `deploy/db-migrate-psql/README.md`）。

邮箱由 Cloud API 通过认证服务的管理接口读取（`services/fc/src/lib/approvals/verified-email.ts`），因为迁移角色没有 `auth.users` 的权限。当前账号没有真实邮箱时，用 `amux.person_identities` 找同一个人的其他账号；恰好找到一个不同的真实邮箱才采用。认证服务出错时报错，不会当成「没有邮箱」。

迁移 `20270102120000_approval_identity_modes.sql` 给连接、调用记录和审批单各加一列 `identity_mode`，默认 `email`。用户 ID 是否可用同样通过认证服务的管理接口检查（`platform-user.ts`）。

需要审批时，请求内容原文存在审批单的 `api_request.bodyText` 里，审批通过后原样发出。

## 7. 接口

| 接口 | 谁调用 | 作用 |
|---|---|---|
| `POST /v1/teams/{team}/approval-tokens` | daemon | 为一次请求签发凭证 |
| `POST /v1/teams/{team}/approval-tokens/{callId}/result` | daemon | 上报结果；需要审批时带上内容并生成审批单 |
| `POST /v1/teams/{team}/approval-requests/{id}/token` | daemon | 取走已批准的审批单和带审批人的凭证 |

契约见 `docs/openapi/teamclu-api.v1.yaml`。daemon 本地新增 `POST /v1/team/approval-requests/{id}/run`，对应命令 `amuxd approval run`。

连接的新建、改地址、换密钥、设置审批人见 `/v1/teams/{team}/approval-connections*`（迁移 `20270102101000`）。daemon 提供三条命令：`amuxd approval call`、`amuxd approval run`、`amuxd approval show`。CLI 不提供批准命令，也不提供配置命令。

## 8. 现状和上线前要做的事

### 已经验证的

以下是 #2889 合入时的记录，其中的测试数量包含后来删除的云端代发部分。

- **Cloud API**（`services/fc`）：`tsc -p tsconfig.test.json` 和 `test/approvals/*.test.ts` 共 174 条在 2027-01-02 全部通过。新增的覆盖：
  - `token.test.ts`：三个接口在服务层的行为。签出的凭证用连接的公钥验签，核对每一项声明；调用记录只有摘要没有 body；结果只能由签出凭证的 agent 上报一次；被要求审批时生成审批单；摘要对不上时拒绝且可以重报；批准后只交给提交它的 agent 一次；过期、连接改动、审批人没有邮箱；六种结果对应的终态和原因。
  - `store.test.ts`：同一流程经过仓库层，核对写进 `approval_token_calls`、`approval_requests` 和会话消息的内容。
  - `routes.test.ts`：三条路由的路径、参数和状态码。
  - `verified-email.test.ts`：真实邮箱的取值规则，包括合成邮箱、关联账号和认证服务出错。
- **数据库**：三个迁移都通过了 `deploy/db-migrate-psql/stage-image.sh` 的编译检查。`tests/081_approval_token_connections.sql` 和 `tests/082_approval_token_calls.sql`（36 条断言）覆盖连接类型、调用记录表的约束和权限、令牌连接批准后变成 `approved`、`approval_take_for_agent` 只交一次且只交给提交的 agent、批准后没人执行会过期并通知会话。全量迁移和 pgTAP 由 #2889 的 Database Tests (pgTAP) 检查执行。
- **桌面和网页端**（`packages/app`，2026-12-31，开发机）：审批相关 10 个测试文件 73 条全部通过，改动的文件 ESLint 通过。这一轮补了两处：审批人批准令牌连接的申请后提示「已批准，等待执行」；三种新的失败原因（批准后业务系统仍要求审批、发起人或审批人没有已验证的邮箱）有了中英文说明。全量 `tsc` 只剩 `src/lib/dynamic-ui/streaming.ts` 的两条报错，是开发机上依赖目录缺 `@json-render` 包，和这批改动无关。

- **CI**（#2889，迁移改写前的提交 `535293f3a`，2027-01-01）：全部检查通过，包括 Daemon Unit Tests (Linux)、Daemon (Windows)、Rust Format & Clippy、Database Tests (pgTAP)、Cloud API 和前端检查。

### 还没有验证的

1. 用一个真实的测试业务系统把第 4 节的两条流程各走一遍，包括结果未知和重复上报。
2. `redocly lint` 检查契约。

部署顺序：先依次应用迁移 `20270102100000`、`20270102101000`、`20270102102000` 、`20270102110000` 和 `20270102120000`，再发布 Cloud API，最后发布 daemon 和桌面端。不支持凭证的旧版 daemon 调用的接口已经删除，不会发出请求。

### 还没有做的

- iOS 和 Expo 客户端没有改动，也没有查过它们怎么显示 `approved` 状态。
- 调用记录（`approval_token_calls`）还没有查看界面。
- 平台应用的网关还不认审批凭证：受保护路径会把请求重定向到登录页，Kong 应用网关会清掉 `x-teamclu-` 开头的请求头，应用页面上触发的 `app_action` 也不能发起审批。
- 给外部业务系统用的账号对照表（平台成员对应外部工号或账号）。

## 9. 上线前要满足的条件

这类连接没有单独的功能开关。代码部署后，团队所有者或管理员就能新建。在一个环境里接入真实业务系统之前，要逐项确认。第 1 到 4 项针对用邮箱认人的连接；只要这个环境里有人能新建这种连接，第 1、2 项仍然要满足。

| # | 条件 | 为什么 | 怎么确认 |
|---|---|---|---|
| 1 | **注册和修改邮箱都必须验证新邮箱**：认证服务的 `GOTRUE_MAILER_AUTOCONFIRM` 为 `false`（自部署模板里是 `ENABLE_EMAIL_AUTOCONFIRM`） | 用邮箱认人的连接只靠邮箱。`PATCH /v1/auth/user` 把请求原样转给认证服务；自动确认打开时，成员可以把邮箱改成一个只在业务系统里存在的人，冒用他的身份。**这一项不满足就不能上线** | 查该环境认证服务的实际配置，再用测试账号改邮箱，确认必须通过新邮箱的验证。2026-09 的[一份设计文档](2026-09-08-apps-login-and-custom-domain-design.md)记录过线上是 `true`，现在的值还没有核实 |
| 2 | 平台生成的合成邮箱都不会被当成真邮箱 | Cloud API 排除已知的合成邮箱域名（`teamclu.wecom`、`teamclu.dingtalk`、`teamclu.feishu`、`teamclu.email`、`teamclu.mobile`、`teamclu.support`、`teamclu.betly`、`amuxd.run`）、该环境配置的 `PHONE_EMAIL_DOMAIN`，以及合作方免登账号自己的 `teamclu.<provider>`。名单之外、由别的途径生成的合成邮箱仍会被签进凭证 | 确认 Cloud API 配了该环境的 `PHONE_EMAIL_DOMAIN`，并核对没有其他来源的合成邮箱域名。有的话先补进 `verified-email.ts` 再使用 |
| 3 | 会用到的成员（包括审批人）都绑定了公司邮箱 | 扫码和手机号登录的账号默认只有合成邮箱。发起人没有真邮箱时拿不到凭证；审批人没有真邮箱时仍能点批准，但执行时审批单会失败 | 逐个核对名单 |
| 4 | 扫码登录后绑定邮箱的成员，平台能找到他的真邮箱 | 真邮箱在另一个登录账号上，靠 `amux.person_identities` 关联。关联到多个不同的真邮箱时同样取不到 | 在该环境里用一个已绑定邮箱的扫码成员发一次请求，确认拿到凭证 |
| 5 | 给多人用的 agent 跑在专用的机器或专用的系统用户下，审批人不要在那台机器上登录桌面端 | 审批人和 agent 分开，批准这一步才是独立的 | 检查 agent 的部署位置 |
| 6 | 业务系统已经停掉 agent 旧凭据的写权限 | 否则可以绕开凭证直接写 | 用旧凭据调写接口，确认被拒绝 |
| 7 | 审批角色里的人在业务系统里有相应权限 | 否则批准了也会被业务系统拒绝 | 和业务方核对名单，走一遍审批流程 |
| 8 | 业务方知道平台允许自己批准自己的申请 | 审批角色里的成员可以批准自己发起的请求，凭证里 `approver` 和 `requester` 相同。不允许这样做的接口要由业务系统拒绝 | 和业务方逐个确认允许审批的接口 |

另外两点限制：业务系统地址必须是 https；涉及资金的接口上线前要单独评估。

## 10. 已删除的云端代发方式

2027-01-02 删除了原来由云端保存写凭据、替 agent 发请求的方式，包括字段级审批动作、接口级审批规则、`amuxd approval request` 和 CLI 配置命令。当时没有团队在使用。

- 迁移 `20270102110000_remove_forward_approval_connections.sql` 删除遗留的 `forward` 连接及其凭据、动作、授权和审批单。
- 表结构和旧函数保留，因为现在的连接沿用它们，杭州环境里的旧函数也可能归早先的属主所有。`auth_header`、`direct_calls`、`params_schema`、`read_request`、`params`、`before_values` 这些列不再使用。
- 旧客户端提交 `mode: forward`、`secret` 或 `directCalls: true` 时返回 400。
