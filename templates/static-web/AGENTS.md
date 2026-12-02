# {{APP_NAME}}

你在维护一个叫 **{{APP_NAME}}** 的**静态网页**应用（app id `{{APP_ID}}`）。

## 内容放哪

网站的全部内容在 `public/`：

- `public/index.html` — 首页
- `public/styles.css` — 样式
- 想加页面就在 `public/` 下加 `.html`，想加图片/字体也放这里

`public/` 下的东西按原路径提供服务：`public/about.html` → `/about.html`，
目录会回落到该目录的 `index.html`，找不到的路径回落到首页。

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

这是纯静态站：`server.mjs` 只负责把 `public/` 发出去，而且属于下面「不要动的东西」，
所以**这个模板不能写定时接口**，也没法校验平台给定时请求的签名
（`TEAMCLU_CRON_SIGNING_KEY`）。需要定时任务（定时同步、定时拉数据之类）时，
请让用户改用「数据应用」（tanstack-postgres 模板）新建一个应用，不要为此改写 `server.mjs`。

## 不要动的东西

- **`server.mjs` 和 `build.mjs`** —— 它们保证 `pnpm build` 产出
  `.output/server/index.mjs` 且监听 `$PORT`。这是平台部署这个 app 的唯一契约，
  改坏了就传不上去。要加功能请改 `public/`，不要改服务器。
- **`pnpm-lock.yaml`** —— 故意提交并锁死版本。构建时用的是
  `pnpm install --frozen-lockfile`；曾经有一次依赖用了 caret 范围，上游发了个新版本
  就把所有 app 的构建打挂了。

## 部署声明（`teamclu.app.json`）

仓根 `teamclu.app.json` 声明本模板的 `build` 和 `start`。构建必须产出 `.output/server/index.mjs`，服务器监听平台提供的 `$PORT`。修改启动声明或上线时，读取内置 `deploy-app` skill；运行环境、版本、迁移与发布步骤以该 skill 和实时控制面信息为准。

本地预览：`pnpm dev`，打开 `http://localhost:9000`。

涉及平台登录、角色权限或受保护接口时，使用内置 `app-auth` skill。

## 让页面请 agent 做事（`teamclu.action`）

app 可以开启**主会话**：主人的 agent 在一个专用 worktree 里照看这个 app。页面引入
`/__teamclu/sdk.js` 后调用 `teamclu.action(name, data)`，平台确认访客身份后把动作写进
主会话、唤醒 agent，agent 处理完把一句话结果回给页面：

```html
<script src="/__teamclu/sdk.js"></script>
<script type="module">
  const h = await teamclu.action('feedback.submit', { text })
  const done = await h.wait()          // { status, reply, result }
</script>
```

- 主会话要由 app 管理员在 TeamClu 的 app 面板（Agent 分组）开启；没开时动作会收到
  `409 no_main_session`，页面要把它显示成「暂不可用」。
- 只在部署后的 app 域名上可用，本地 `pnpm dev` 没有 `/__teamclu/`；这个前缀被平台
  保留，不要在 `public/` 下建同名目录。
- 访客必须登录；没登录时 SDK 会自动跳转平台登录，页面本身照旧公开。
- 页面、数据格式、错误处理和 agent 怎么回复，都以内置 `app-actions` skill 为准。

**什么时候用**：访客交上来的东西需要有人判断再处理（反馈分类后回复、报名申请初审、按访客的请求更新页面内容），就做成动作；
页面上能直接算出来的不要交给 agent。用户没提 AI 时，拿不准就在回复里提一句让用户决定，
不要自作主张加按钮。每个动作都要有退路：没开主会话、agent 离线时，页面照样能看能用，
按钮显示「暂不可用」即可。

**做完要告诉用户**：部署后在回复里说一句「这个功能要在 TeamClu 的 app 面板 → Agent 分组
→ **开启主会话**后才会工作」，否则访客点了只会看到「暂不可用」。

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

**静态模板同样受保护。** 这一点和以前的说明相反：因为墙在代理层而不在应用代码里，纯静态
的页面和资源一样挡得住，不需要再建「数据操作」类型的应用才能加登录。

## 没有数据库

这是纯静态应用，没有后端、没有数据库。如果用户要的功能需要存数据，
告诉他们应该建一个「数据操作」类型的应用。只是想让访客提交点东西、请 agent 处理
（反馈、申请、让 agent 更新页面内容），可以用上面的 `teamclu.action`，不需要数据库。
