# 请求凭证：平台一侧的改动

- **Date**: 2026-12-31
- **Status**: DRAFT，待 review
- **上级文档**: [2026-12-30-approval-revision-design.md](2026-12-30-approval-revision-design.md)（方案）、[2026-12-31-business-system-integration-guide.md](2026-12-31-business-system-integration-guide.md)（业务系统接入）
- **基线**: `origin/dev` `4b107de7f`。来自读代码，没有运行，没有在任何环境里验证。
- **范围**: 只写云端（`services/fc`、`services/supabase`）和 daemon（`apps/daemon`）要改什么。字段名和接口路径是建议，实现前先写进 `docs/openapi/teamclu-api.v1.yaml`。

## 1. 先说结论

| 问题 | 结论 |
|---|---|
| 凭证怎么签发 | 可以做，有现成的样板。云端已经用 `jose` 做 ES256 签名（`services/fc/src/lib/apns-jwt.ts`），不用加依赖 |
| 密钥放哪里 | 每个业务连接一对密钥，私钥用现有的加密方式存在连接表里。不需要新的环境变量，也不需要公钥接口 |
| 「只认 daemon 上报」 | **按原来的写法做不到**，改成「云端用自己的记录核对」（§3）。原因和剩下的缺口见私密安全报告 `GHSA-29m8-hrgr-p3w9` |
| 调查中发现的新问题 | 一轮对话进行中，别人插进来一条消息，后面的写请求会变成后来那个人的身份（§3.2）。正常使用就会遇到，必须改 |

## 2. 凭证签发

### 2.1 连接增加一种类型

`amux.approval_connections` 增加：

| 列 | 说明 |
|---|---|
| `mode` | `forward`（现有：云端保存凭据、云端发请求）或 `token`（新：签发凭证、agent 的机器发请求）。默认 `forward` |
| `signing_key_id` | 密钥编号，写进凭证头的 `kid` |
| `signing_public_key` | 公钥（PEM）。管理员在设置页复制给业务系统 |

`token` 类型的连接：

- 私钥放在现有的 `secret_ciphertext` 列，用现有的 `seal` / `open`（`services/fc/src/lib/provisioning/app-secrets.ts`），加密类别用一个新值，不和现有的连接凭据混用。
- `auth_header` 不使用。`base_url` 照常填业务系统地址。
- 创建时由云端生成密钥对（`jose` 的 `generateKeyPair('ES256')`），私钥不出云端。
- 提供「更换密钥」：生成新的一对，旧的立即失效。业务系统换上新公钥之前请求会失败，所以换钥要和业务方约好时间。

每个连接一对密钥的好处：别的团队、别的连接签出的凭证，在这个业务系统上验不过，不依赖业务系统去检查 `aud`。

### 2.2 审批角色

审批单表的 `action_id` 是必填的，审批角色挂在动作上（`amux.approval_action_roles`）。为了不改这两张表：

- 创建 `token` 连接时，自动建一条内置动作（`kind = 'api'`，匹配这个连接的所有写请求）。
- 连接上配置的审批角色，就是这条动作的 `approve` 角色。
- 现有的「有没有除发起人以外的审批人」检查、审批界面、批准和拒绝，都照常使用。

### 2.3 凭证内容

JWT，`alg = ES256`，`kid = signing_key_id`。

| 字段 | 值 |
|---|---|
| `iss` | `teamclu` |
| `aud` | 连接名称 |
| `jti` | 这次调用的编号（§2.5 记录表的主键） |
| `iat`、`exp` | 签发时间；`exp = iat + 300` |
| `requester` | 发起人的邮箱 |
| `approver` | 批准人的邮箱，只有批准后签发的才有 |
| `agent` | agent 的显示名 |
| `method`、`path` | 方法大写；路径含查询串，和实际发出的完全一致 |
| `body_sha256` | 实际发出的请求内容字节的 SHA-256，十六进制。没有内容时是空串的摘要 |

**邮箱从哪里取**：新增一个数据库函数，按用户编号返回邮箱。读登录账号表要用 `security definer`，已有先例（`amux.actor_user_contact`）。取不到就不签发，返回 `requester_email_missing`。

真邮箱只有一个存放位置：登录账号的 `auth.users.email`。判断「是验证过的真邮箱」照现有函数 `auth._wecom_confirmed_email_matches` 的条件（`20261213115000_wecom_email_auth_boundary.sql`）：

- `email_confirmed_at` 不为空，账号没有删除，`is_sso_user` 为否；
- 域名不是合成域名。完整名单在 `20261213120000_wecom_verified_email_linking.sql`：`teamclu.wecom`、`teamclu.dingtalk`、`teamclu.feishu`、`teamclu.email`、`teamclu.mobile`、`teamclu.support`。

**一个人可能有不止一个登录账号。** 企业微信绑定邮箱，做的不是给扫码账号加一个邮箱，而是把企业微信身份挂到一个邮箱账号上（没有就新建一个，`amux.complete_wecom_email_link`）。所以成员在团队里的身份（`amux.actors.user_id`）指向的账号，不一定是带真邮箱的那一个。函数要这样取：

1. 这个账号自己有真邮箱，就用它。
2. 没有的话，在同一个人的其他账号里找（现有函数 `amux.person_identities`）。恰好找到一个真邮箱就用它。
3. 一个都没有，或者有两个不同的，不签发。

第 2 步能不能找到，取决于旧的扫码账号和新的邮箱账号有没有被关联起来。`amux.person_identities` 按相同手机号和 `public.email_users_links` 关联，扫码账号这两样可能都没有。这一点读代码定不了，要在环境里拿一个已绑定的成员查（§5）。

### 2.4 云端接口

| 接口 | 谁调 | 做什么 |
|---|---|---|
| `POST /v1/teams/{team}/approval-tokens` | daemon | 确认发起人（§3），签发凭证。请求里只有连接、方法、路径、内容摘要、说明，**不含请求内容**。返回凭证、业务系统地址、调用编号 |
| `POST /v1/teams/{team}/approval-tokens/{id}/result` | daemon | 回报结果。业务系统要求审批时，这一次才带上请求内容，云端据此生成审批单 |
| `POST /v1/teams/{team}/approval-requests/{id}/token` | daemon | 审批单已批准时，签发带批准人的凭证，并返回审批单里保存的那份请求 |

第三个接口不需要触发消息：发起人和批准人都已经记在审批单上。它只检查三件事：调用方是审批单上的那个 agent，审批单处于「已批准」，还没有被取走过。

审批单状态增加一个 `approved`（已批准，等 agent 的机器发出）。现在批准后是云端立即执行，`token` 连接做不到，所以多这一步：

```
pending ──批准──> approved ──取走凭证──> executing ──回报──> succeeded / failed / unknown
   └──拒绝/过期──> rejected / expired
```

`approved` 超过有效期没有被取走，按过期处理。

### 2.5 调用记录

新表 `amux.approval_token_calls`，每签发一份凭证一行：

| 列 | 说明 |
|---|---|
| `id` | 即 `jti` |
| `team_id`、`connection_id`、`request_id` | `request_id` 只有批准后签发的才有 |
| `requester_user_id`、`approver_user_id`、`agent_actor_id` | |
| `session_id`、`trigger_message_id` | |
| `method`、`path`、`body_sha256`、`reason` | 不存请求内容 |
| `issued_at`、`expires_at` | |
| `outcome`、`http_status`、`reported_at` | 回报后填写 |

过期后仍然没有回报的行，就是「签发了，但不知道有没有发出去」，要能查出来。现在未经审批的直接调用只有一行 `console.log`，这张表替代它。

### 2.6 daemon 一侧

技能里的命令不变：`amuxd approval call crm PATCH /customers/C002 --body-file body.json --reason "…"`。

daemon 的处理（`apps/daemon/src/http/team_cloud.rs` 的 `approval_call`）改为：

1. 把请求内容序列化成字节，只做一次。算摘要和实际发送用的是同一份字节。
2. 向云端要凭证。云端回答「这不是 token 连接」时，走现有的转发路径。
3. 发给业务系统：`base_url + path`，请求头 `X-TeamClu-Token`、`Content-Type: application/json`、`Idempotency-Key: <调用编号>`。
4. 把结果回报给云端，再返回给技能。

发送的要求，照 `apps/daemon/src/http/promotion_session.rs` 现有的做法：不跟随重定向、不重试、有超时、响应内容限长。另外要检查拼出来的地址，主机必须和 `base_url` 的主机相同。

结果的判定和现在云端的规则一致：

| 业务系统的回答 | 结果 |
|---|---|
| 2xx | 成功 |
| 403 且带 `X-TeamClu-Approval: required` | 需要审批。daemon 回报时带上请求内容 |
| 其他 4xx | 失败，原因返回给技能 |
| 超时、连接中断、5xx | 结果未知。告诉技能「可能已经改了，不要重试」 |

批准之后：通知唤醒 agent（现有机制），通知里写明要运行的命令。

```bash
amuxd approval run <审批单编号>
```

这条新命令从云端取回审批单里保存的请求和带批准人的凭证，发出去，回报结果。模型不需要重新拼一遍请求内容。

## 3. 发起人的确认

### 3.1 为什么「只认 daemon 上报」做不到

原来的想法是：云端的签发接口只接受 daemon 的调用。查代码后确认不成立，原因见私密安全报告 `GHSA-29m8-hrgr-p3w9`。

所以不能靠「谁在调用」来区分，改为靠「说的内容对不对」：**daemon 报上来的触发消息，云端用自己的消息记录逐项核对。**

### 3.2 daemon 要改的三处

这三处是正常使用就会遇到的错误，和有没有人绕过无关。

| # | 现状 | 问题 | 改为 |
|---|---|---|---|
| 1 | 一轮进行中又来一条消息时，这条消息被并入当前这一轮，并覆盖触发消息和发起人（`apps/daemon/src/runtime/pi_rpc/mod.rs` 的 `do_prompt`：`route.turn_reply_to = reply_to.clone()`） | 群聊里小李让 agent 改数据，进行中陈总也 @ 了它，后面的写请求变成陈总的身份 | 一轮里记下所有发过消息的人。超过一个人时，这一轮不能发起写请求，命令返回「这一轮里有不止一个人的消息，请分开提」 |
| 2 | `caller` 是可选的。不带时，daemon 取「机器上唯一在跑的那一轮」（`team_cloud.rs` 的 `asking_turn`） | 可能取到别人的那一轮 | 审批相关的接口必须带 `caller`，不带就拒绝 |
| 3 | daemon 识别「这条命令属于哪个会话」的方式有一处限制 | 细节不在公开文档里写 | 这一处 daemon 改不了，靠 §3.3 的云端核对限制范围 |

第 1 处选「拒绝」而不是「沿用第一个人」或「改用最新的人」：这两种都会让一个人的指令以另一个人的权限执行。

### 3.3 云端的核对

改 `amux.approval_resolve_trigger`（现在的定义在 `20261224130100_skill_approval_functions.sql`）。

| # | 检查 | 现状 |
|---|---|---|
| 1 | agent 是这个会话的参与者 | 已有 |
| 2 | 消息在这个会话里，是文字消息，发送者是有账号的成员 | 已有 |
| 3 | 消息 @ 了这个 agent（`metadata.mention_actor_ids` 里有它） | **新增**。和 daemon 决定要不要开始一轮用的是同一条规则（`messaging.rs` 的 `route_session_message_to_runtimes`） |
| 4 | 它是这个会话里 @ 这个 agent 的最新一条成员消息 | **新增** |
| 5 | 这条消息之后，这个会话里还没有这个 agent 的 `agent_reply` 消息 | **新增** |
| 6 | 消息不早于 30 分钟 | 现在是 2 小时 |

第 5 项只能看 `kind = 'agent_reply'`，不能看「agent 发的任何消息」：

- `agent_reply` 只在一轮结束时写入云端。一轮进行中的输出只走实时通道和本机文件（`apps/daemon/src/runtime/turn_aggregator.rs` 的 `cloud_persistent`：「Only non-empty turn-final AgentReply rows」）。所以它出现就表示这一轮结束了。
- agent 在一轮进行中可以用 `amuxd session send` 往会话里发消息，这种消息的类型是 `text`（`team_cloud.rs` 的 `send_message`）。按「任何消息」算，会把同一轮里靠后的写请求误拒。
- 一轮结束但没有产生回复时（内容为空），不会有 `agent_reply`。这种情况下这条消息要等 30 分钟才失效，靠第 6 项兜底。

### 3.4 改完之后还剩什么缺口

§3.3 的核对把缺口缩小了很多，但关不掉。现在和改完之后各自的范围，见私密安全报告 `GHSA-29m8-hrgr-p3w9`。

要关掉，得让技能进程和 daemon 用不同的系统用户或在沙箱里运行，不在本稿范围。

对这个缺口的两点说明：

- 正常的技能、出错的模型都走 `amuxd approval call`，不受它影响。
- 拿到的凭证只对单个请求有效，记录表里有这一行，事后查得到。

### 3.5 连接配置只有真人能改

`token` 连接的创建、修改、更换密钥、审批角色，接口只接受成员本人的登录，agent 的令牌一律拒绝。现有代码里批准和拒绝已经是这样做的（`humanMember`），照用。

## 4. 实施顺序

每一步都可以单独合并，前一步不依赖后一步。

| # | 做什么 | 在哪里 | 大小 |
|---|---|---|---|
| 1 | §3.2 的第 1、2 处，§3.3 的第 3、4、5、6 项 | daemon、一个迁移 | 小。**对现有的转发连接同样有效，可以先做** |
| 2 | 连接的 `mode`、密钥生成和保存、内置动作、设置页显示公钥 | 云端、迁移、桌面端设置页 | 中 |
| 3 | 签发接口、记录表、邮箱函数 | 云端、迁移 | 中 |
| 4 | daemon 发请求并回报 | daemon | 中 |
| 5 | `approved` 状态、批准后取凭证、`amuxd approval run`、通知里写命令 | 云端、daemon | 中 |
| 6 | §3.5 | 云端 | 小 |

第 1 步不依赖业务系统，也不依赖凭证，现在就能做，它修的是已经存在的问题。

## 5. 实现前要先确认的

这些我没有查到，或者查到的不足以下结论：

| # | 要确认什么 | 影响 |
|---|---|---|
| 1 | ~~agent 在一轮进行中会不会往会话里发消息~~ | **已查清（2026-12-31）**：会，但类型是 `text`；一轮结束的回复是 `agent_reply`。§3.3 第 5 项已改成只看 `agent_reply` |
| 2 | ~~绑定的真邮箱存在哪里~~ | **已查清（2026-12-31）**：在 `auth.users.email`，§2.3 已写明取法 |
| 2a | 已经在团队里的扫码成员绑定邮箱后，他在团队里的身份指向哪个账号；旧账号和邮箱账号有没有被关联 | **新发现，读代码定不了**。没有关联的话，§2.3 第 2 步找不到邮箱，这些成员绑定了也拿不到凭证。要在环境里拿一个已绑定的成员查 `amux.actors.user_id` 和 `amux.person_identities` 的结果 |
| 3 | 生产环境 `ENABLE_EMAIL_AUTOCONFIRM` 的值 | 是 `true` 的话成员能把邮箱改成别人的，这个方案不能上线 |
| 4 | 业务系统的地址是不是 https | 连接表现在只允许 https 地址。内网系统如果只有 http，要另外决定 |
| 5 | Windows 上 daemon 识别技能所属宿主的方式和其他系统不同 | 不影响设计，实现 §3.2 时要分别验证 |
| 6 | 30 分钟够不够 | 一轮跑得比这更久时，靠后的写请求会被拒绝 |

## 6. 测试

对应方案文档 §8，另加这几条：

| # | 操作 | 预期 |
|---|---|---|
| 1 | 小李的一轮进行中，陈总在同一个会话里 @ 了 agent，之后技能发写请求 | 命令被拒绝，提示分开提 |
| 2 | 不带 `caller` 调 daemon 的审批接口 | 拒绝 |
| 3 | 报上来的触发消息没有 @ 这个 agent | `requester_unresolved` |
| 4 | 报上来的触发消息 @ 过它，但已经回复过 | `requester_unresolved` |
| 5 | 报上来的触发消息是 31 分钟前的 | `requester_unresolved` |
| 6 | 用 A 连接签出的凭证调 B 连接的业务系统 | 验签失败 |
| 7 | 签发后不回报 | 记录表里这一行过期后能查出来 |
| 8 | 业务系统回 5xx 或超时 | 技能收到「结果未知，不要重试」，记录为未知 |
| 9 | 审批单批准后运行 `amuxd approval run` 两次 | 第二次被拒绝 |
| 10 | 用 agent 的令牌调连接的修改接口 | 拒绝 |
