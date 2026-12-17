# {{APP_NAME}}

你在维护一个叫 **{{APP_NAME}}** 的**数据操作**应用（app id `{{APP_ID}}`）。
它是一个 TanStack Start 全栈应用，带一个属于自己的 Postgres schema。

## 内容放哪

- `src/routes/` — 页面与路由（TanStack Router 的文件式路由）
- `src/lib/platform-auth.ts` — 读平台转发过来的访客身份（登录本身由代理完成）
- `src/lib/teamclu-action.ts` / `src/lib/server-action.ts` — 页面 / 后端请 agent 做事（见「让 agent 参与这个应用」）
- `src/db.ts` — 数据库连接
- `migrations/` — 初始建表与后续结构改动，本地验证和平台部署共用

## 数据库

连接串由平台通过环境变量 **`DATABASE_URL`** 注入，**不要写死、不要提交任何连接串或
密码**。这个角色只能访问本 app 自己的 schema，`search_path` 已经固定好了 ——
正常写 `select * from your_table` 即可，不需要也不应该加 schema 前缀。

每次部署平台都会轮换角色密码并更新环境变量。开发和测试只使用为当前 app 单独创建的本地库。

### 改表结构：写进 `migrations/`

谁都连不上这个库（你、用户、别的 agent 都不行），所以**不要**写一个脚本让人"去生产库
跑一下"，也不要因为等人建表而不部署。表结构的改动一律放进仓根的 `migrations/`：

- 一个改动一个 SQL 文件，命名 `NNNN_说明.sql`（数字、下划线、字母数字），例如
  `0002_add_scan_tasks.sql`。按文件名顺序执行，每个只执行一次，以本 app 自己的数据库
  角色、在本 app 的 schema 里执行，记录在 `_teamclu_migrations` 表。
- 部署时、新代码上线**之前**执行；某个文件失败会整体回滚并中止部署，旧版本照常在线。
- **已部署过的文件不要改**（会被拒：`migration_modified`），修正写成新的、编号更大的文件。
- 迁移跑完到新代码接管之间，旧代码还在跑，所以只做**加法**：加表、加可空列、加索引。
  删列 / 改名分两次部署。
- 文件里不要写 `BEGIN` / `COMMIT`，也不要用 `CREATE INDEX CONCURRENTLY`。

### 本地数据库验证

先读内置 `deploy-app` skill 的本地数据库检查约定。Docker 可用时用与目标环境同大版本的
Postgres，只绑定 `127.0.0.1`，以应用和 checkout 区分容器与数据卷。操作步骤见
`README.md`。Docker 不可用时，JS/TS 可用 PGlite 测试适配器，使用已忽略的
`.pglite/` 目录、单实例单连接，并确认所需扩展有对应移植。两条路径都走不通时，如实
记录未验证项及原因。

不要继承线上的 `DATABASE_URL`。部署前从隔离的空库按文件名顺序应用同一批
`migrations/*.sql`，每个文件一个事务，报错即停。本模板至少验证首页能新增条目并重新
加载读回。报告使用的数据库与版本、迁移结果和读写结果。

## 文件存储

平台给每个 app 一块自己的对象存储空间，通过环境变量注入：

| 变量 | 含义 |
|---|---|
| `TEAMCLU_STORAGE_STS_URL` | 换取临时凭证的地址 |
| `TEAMCLU_STORAGE_TOKEN` | 换凭证用的身份令牌，**每次部署都会轮换** |
| `TEAMCLU_STORAGE_BUCKET` / `TEAMCLU_STORAGE_PREFIX` | 你能写的桶和前缀 |
| `TEAMCLU_STORAGE_REGION` / `TEAMCLU_STORAGE_ENDPOINT` | 区域与 endpoint |

这几个变量不存在时，说明这个部署没开文件存储 —— 代码要能在没有它们时正常跑，
不要在启动时断言。

**换凭证**（拿到的凭证只能读写 `TEAMCLU_STORAGE_PREFIX` 下的对象，越界一律
`AccessDenied`）：

```js
async function storageCredentials() {
  const res = await fetch(process.env.TEAMCLU_STORAGE_STS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.TEAMCLU_STORAGE_TOKEN}` },
  })
  if (!res.ok) throw new Error(`storage credentials: ${res.status}`)
  return res.json() // { accessKeyId, accessKeySecret, securityToken, expiration, bucket, prefix, ... }
}
```

三条要点：

1. **按 `expiration` 提前刷新，不要等 403。** 凭证有有效期，过期后所有请求都会失败，
   而 403 也可能是别的原因，靠它来判断会把两种问题混在一起。
2. **每个 key 都要带上 `prefix`**：`` `${creds.prefix}avatars/${id}.png` ``。少了前缀
   不是"存到别处去了"，是直接被拒。
3. **删 app 不会删这些文件**（和数据库一样），所以不要把它当临时目录用。

用量是**周期统计**的，不是实时计数：超配额时平台会停发新的写凭证，但那之前你可能
已经写超了一点。不要在应用里依赖它做精确计费。

## 定时任务

控制面板「定时任务」到点由云端向本应用发请求，**不带登录身份**，所以定时接口一般是公开的
—— 谁知道网址都能调。开启了平台签名的部署会给每次定时请求（包括「立即运行」）签名，
密钥由部署注入：

| 变量 | 含义 |
|---|---|
| `TEAMCLU_CRON_SIGNING_KEY` | 校验定时请求签名的密钥。平台生成、跨部署不变，**不要自己设置，也不要另起一个 `XXX_CRON_SECRET`** |

定时接口一开头先校验，用现成的 `src/lib/teamclu-cron.ts`，再拒绝重放：

```ts
import { verifyTeamcluCron } from '../lib/teamclu-cron'
import { sql } from '../db'

const body = await request.text()            // 只读一次、按文本读，校验后再 JSON.parse
const check = verifyTeamcluCron(request, body)
if (!check.ok) return Response.json({ code: check.code, message: check.reason }, { status: check.status })
// 同一个签名请求 5 分钟内可被截获重放：每个 nonce 只认第一次
const [fresh] = await sql`insert into _teamclu_cron_nonces (nonce) values (${check.nonce})
                          on conflict do nothing returning nonce`
if (!fresh) return Response.json({ code: 'CRON_REPLAYED', message: '重复的定时请求' }, { status: 409 })
```

对应的表放进 `migrations/`（顺手清理旧记录即可，5 分钟以前的 nonce 已经没用）：

```sql
create table if not exists _teamclu_cron_nonces (
  nonce text primary key,
  seen_at timestamptz not null default now()
);
```

接口本身重复执行无害（幂等）时，可以不做 nonce 去重。

签名覆盖方法、路径（含查询串）、请求体、nonce 和时间戳，5 分钟以外的请求一律拒绝。
不需要在定时任务上配 `Authorization` 头。`TEAMCLU_CRON_SIGNING_KEY` 不存在时校验函数回
503 并说明原因：要么应用部署于签名上线之前（重新部署一次），要么这个部署没开平台签名。
出错时返回 JSON `{"code": "...", "message": "..."}`，运行记录里会显示这两项。

## 不要动的东西

- **构建产物契约** —— `pnpm build` 必须产出 `.output/server/index.mjs` 且监听
  `$PORT`。这是平台部署这个 app 的唯一契约，改坏了就传不上去。
- **`pnpm-lock.yaml`** —— 故意提交并锁死精确版本。构建用
  `pnpm install --frozen-lockfile`。曾经 `@tanstack/react-start` 用的是 caret 范围，
  上游发了一版删掉了模板引用的入口，所有 app 的构建当场全挂。加依赖时也请写精确版本
  并更新锁文件。

## 部署声明（`teamclu.app.json`）

仓根 `teamclu.app.json` 声明本模板的 `build` 和 `start`。构建必须产出 `.output/server/index.mjs`，服务器监听平台提供的 `$PORT`。修改启动声明或上线时，读取内置 `deploy-app` skill；运行环境、版本、迁移与发布步骤以该 skill 和实时控制面信息为准。

本地预览：`pnpm dev`，打开 `http://localhost:9000`。

涉及平台登录、角色权限或受保护接口时，使用内置 `app-auth` skill。

## 让 agent 参与这个应用（主会话）

app 可以开启**主会话**：主人的 agent 在一个专用 worktree 里照看这个 app。页面或
后端发一个「动作」，平台把它写进主会话、唤醒 agent；agent 读库、做事、把结果写回表，
再回一句话给页面。

### 设计时先想清楚哪些交给 agent

搭页面之前，过一遍用户描述的流程，把每一步分成两类：

- **规则能算清的**（校验、计数、排序、状态流转、按条件筛选）写在代码里，不要交给 agent。
- **要判断的**（评估、打分、分类、摘要、从自由文本里提取、起草回复、核对是否合理）
  做成动作，比如 `resume.screen`、`ticket.triage`、`report.summarize`。

用户没提 AI 也值得想一下：一个审批表里「帮我看看这条报销是否合规」、一个线索表里
「给这条线索写跟进建议」，往往就是用户最想要、却没想到能要的那一步。拿不准就在回复里
提一句，让用户决定，不要自作主张加一堆按钮。

做成动作时：

1. **每个动作都要有不靠 agent 的退路**：主会话没开、agent 离线、今天额度用完时，页面
   照样能用（规则打分、人工填写、稍后再试）。
2. **只传 id 和少量字段**：agent 自己用 `amuxd app data rows` 读整行，处理完用
   `amuxd app data update` 写回；页面在动作 `done` 后重新读库，不要只靠 `reply` 显示结果。
3. **表里留好放结果的列**（如 `ai_score`、`ai_summary`、`ai_status`），写进 `migrations/`。
4. `clientId` 用业务主键（`resume-<id>`），同一条记录重复点击是同一个动作。

### 页面发动作：用 `src/lib/teamclu-action.ts`

**直接用这个文件，不要自己再包一层 `/__teamclu/sdk.js`。** 它负责加载 SDK、把平台的
各种拒绝翻译成访客看得懂的状态、等待结果，本地预览和 SSR 时返回 `unavailable` 而不是崩溃：

```ts
import { requestAgent } from '../lib/teamclu-action'

const out = await requestAgent('resume.screen', { resumeId }, {
  clientId: `resume-${resumeId}`,
  onUpdate: (a) => a.reply && setProgress(a.reply),
})
if (out.kind === 'done') await refetch()            // 结果在表里，重新读
else if (out.kind === 'pending') setNote('还在处理，稍后刷新查看')
else if (out.kind !== 'signing_in') setNote(out.message)
```

- 主会话没开时平台回 `409 no_main_session`，这个文件把它变成 `unavailable`，页面显示
  「暂不可用」并走退路。
- 只在部署后的 app 域名上可用，本地 `pnpm dev` 没有 `/__teamclu/`；这个前缀被平台
  保留，不要建这个前缀下的路由。
- 访客必须登录；没登录时 SDK 会自动跳转平台登录，页面本身照旧公开。

### 后端发动作：用 `src/lib/server-action.ts`

访客**不是平台用户**时（求职者用 App 自己的短信登录、webhook、定时任务），由服务端
在自己的校验之后调用 `postServerAction`。文件先存进本 app 的存储再传 key。

### 做完要告诉用户

部署后在回复里说清楚，否则功能看起来是坏的：

- 「AI 功能要在 TeamClu 的 app 面板 → Agent 分组 → **开启主会话**后才会工作。」
- 用了后端动作时再加一句：「还要勾选**允许 App 后端投递动作**。」

页面、数据格式、错误处理和 agent 怎么回复，都以内置 `app-actions` skill 为准。

## 登录（`auth_mode`）

**模板不实现登录。** app 没有登录页、没有回调路由、没有自己的会话 cookie，也没有任何
可写错的地方。平台的代理挡在每个请求前面：它在自己的域名上跑完整个邮箱验证码流程，判断
谁可以进来，然后才把请求转发过来，并把访客身份放在请求头里。

这么放是有意的 —— 这些代码会被 agent 反复重写，写在 app 里的登录墙活不过下一次重写，而
控制面还会一直显示「已启用登录」。放在代理层，它改不掉。

三档设置都在 TeamClu 控制面，与 TeamClu 桌面端自己的登录无关：

| 设置 | 含义 |
|---|---|
| 登录方式 | 有没有墙（`none` / `platform`；`third` 暂不可部署） |
| 谁可以进入 | 任何登录用户 / 只有同组织的员工 |
| 拦哪些页面 | 整站 / 只拦列出的路径（按前缀，最长匹配优先） |

**改动立即生效，不需要重新部署** —— 墙在代理层，不在函数里。

### 平台转发过来的身份

```
X-Teamclu-User-Id     访客在平台 Supabase 里的 id
X-Teamclu-User-Email  邮箱
X-Teamclu-Org-Id      所属组织（有的话）
```

身份头表示网关验证过的访客身份，不表示拥有全部员工权限。只有当前请求路径配置了相应员工角色规则，才能依赖网关的员工准入检查。代理删除客户端自带的同名头再注入身份；未经网关的源站请求必须被拒绝。

### 一个必须知道的边界

路径规则挡的是「谁能取到这个地址的响应」，不是「谁能看到这个界面」。应用内部的客户端
跳转不经过代理。**要保护的是数据**：把取数据的接口一并列进受保护路径。代理是外层，
app 自己的查询层才是真正的边界。

读身份用 `src/lib/platform-auth.ts` 的 `visitorFrom(headers)`，返回 `null` 就当作没人。
`auth_mode=platform` 时平台还会注入 `SUPABASE_URL` / `SUPABASE_ANON_KEY`（浏览器可达的
公开值，绝不是 service role），app 想自己用 supabase-js 可以取用 —— 但登录墙不依赖它们。
