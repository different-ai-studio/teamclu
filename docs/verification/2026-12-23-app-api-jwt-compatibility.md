# FC 源站 JWT / App 内部 JWT 本地兼容验证

日期：2026-12-23。基线：`0c48519ce`，分支 `codex/app-api-stage-one-reassessment-20261223`。本记录是 Task 0A 的本地证据，不是 FC 现场验收。

## 结论与推荐

保留现有公网代理签发的 HS256 源站凭据及 FC JWT-only 入口。新增 RS256 头不能直接通过当前入口：当前 TokenLookup 只读取旧头，当前 JWKS 只有该 App 的 HS256 密钥。不要停止源站签名、改 anonymous、把平台 master key 交给 Kong，或把 App JWT 当用户登录令牌。

优先进入评审的候选是 **同一个 App 的独立受控内部入口**：保持旧入口，内部入口只接受 B 的 RS256 公钥与新头；App 必须在内部 handler 前验签。它需要真实 FC 验证入口可配置性及完整入口审计。它不等于已决定创建第二个 FC function，也没有新增部署/数据库对象。若 FC 限制使同 function 独立入口不可行，独立 function 仅是待评估的替代方案，需单独评审成本、身份、制品和生命周期。

同一入口混合两种凭据仍是备选，尚未验证 FC 是否支持混合 JWKS、多个 TokenLookup 或明确的 OR 语义。**JOSE 能验证混合集合中的两种签名，不代表 FC 支持该配置。** 含 oct 的混合 JWKS 是秘密，不可作为公开公钥分发。

## 已验证的代码事实

| 事实 | 代码位置 |
| --- | --- |
| 现有签发是每 App 派生的 HS256、60 秒；JWKS 含 oct 秘密 | `services/fc/src/lib/apps-origin-auth.ts`: `originJwks` / `signOriginToken` |
| provider 固定旧头、Bearer 后有一个空格，只映射 version 元数据 | `services/fc/src/lib/app-platform/aliyun/fc.ts`: `jwtInfo` / `jwtDrift` |
| 原生入口使用 jwt、关闭公网 URL，允许七种 HTTP 方法 | 同文件 `ensurePrivateOrigin` |
| 审计遍历 trigger/domain 分页，额外 HTTP trigger 一律 drift；原生私网模式拒绝 domain alias | 同文件 `verifyExtraEntrypoints` |
| 公网代理删除来访者旧源站头与用户身份头，再签发新的源站凭据 | `services/fc/src/lib/apps-vanity.ts`: `proxyToApp` |

本轮没有修改上述生产文件。当前代理没有本方案所需的内部路径拒绝及新头删除接线；后续任务必须补充，不能把本例当作公网隔离已完成。

## 精确契约（新增部分为推荐，非已部署）

| 项目 | 现有源站门禁 | 新内部调用 |
| --- | --- | --- |
| 请求头 | `X-Teamclu-Origin-Authorization: Bearer <JWT>` | `X-TeamClu-Origin-Token: <JWT>`，无 Bearer |
| 算法 / 密钥 | HS256 / FC 管理 API 内的 App 派生 oct 密钥 | RS256 / 每 B 独立私钥，B 与其受控入口只配 RSA 公钥 |
| 查找配置 | `header:X-Teamclu-Origin-Authorization:Bearer `（末尾空格必须保留） | 候选 `header:X-TeamClu-Origin-Token:`，待真实 FC 验证 |
| claims | `appId`, `originHost`, `version`, `iat`, `exp`；没有 issuer/audience | 必须 `iss`, `aud`, `consumername`, `iat`, `exp`, `jti` |
| issuer | 无新增要求 | 按环境固定配置，Kong 与 guard 完全相同；fixture 用 `urn:teamclu:app-internal:test` |
| audience | 无 | 单个精确 B App UUID 字符串；数组也拒绝 |
| caller | 不提供内部 caller 身份 | `consumername` 为认证 Consumer username，规范为小写 caller A UUID；不能从来访者头复制 |
| 时间 | 60 秒 | 签发固定 60 秒；guard 接受 `0 < exp-iat <= 60`，整数 NumericDate，拒绝未来 iat、已过 exp；无时钟宽限 |
| JWT header | HS256、kid=源站 key version | RS256、配置的 B key kid；不从请求 jku/x5u 拉取密钥 |
| claim 映射 | `header:version:X-Teamclu-Origin-Version`，仅元数据 | 候选 `header:jti:X-TeamClu-Internal-Request-Id`，仅元数据；App 直接验签 token，不能信任映射头代替验签 |
| 用户身份 | 不把 version 当身份 | 即使携带 sub/email 也不输出登录用户；guard 只返回 callerAppId/targetAppId |

`consumerid` 可作网关内部诊断，不能作为稳定 App UUID 替代 `consumername`。历史草稿 Consumer username 使用 `tc-app-api-caller-<uuid>`；后续 publisher 必须显式统一到 UUID，不能把该草稿直接接入本契约。App guard 不维护第二份必需的 caller ACL；Kong 按可信 Consumer、目标 B、HTTP method 和精确 path 授权，新增授权不要求 B 重部署。App 可以自行叠加业务权限。

## 本地验证边界

`services/fc/test/fixtures/app-api-jwt-provider.ts` 的 SDK fixture 调用真实 `makeFcOps`，捕获生成配置并回放 readback；`verifyEntryModel` 明确是本地配置语义模型，不模拟 FC 的全部路由/验签实现。它使用标准 jose6 `importJWK` / `jwtVerify`，没有自写加密算法。

| 情况 | 本地结果 |
| --- | --- |
| 真实公网代理生成旧头 → 现有 provider 配置 + JOSE | 通过；普通公网代理行为未改变 |
| 只有新 RS256 头 → 现有配置模型 | 拒绝，旧头缺失 |
| 把 RS256 放到旧 Bearer 头 → 原 JWKS | 拒绝，密钥不匹配 |
| 有效旧源站头或伪造用户头 → App guard | 拒绝；源站可信不等于内部 caller 可信 |
| 控制实验：原 lookup + 混合 JWKS | RS256 放旧头可由 JOSE 验证；新头仍拒绝；真实 provider readback 报 JWKS drift |
| 控制实验：独立新 lookup + RSA-only JWKS | 模型和 App guard 通过；HS256 拒绝；原入口保持不变 |
| 替换原入口配置 / 增加额外 trigger 或 domain | 真实 provider readback / 审计拒绝；未放宽 allowlist |
| guard 非法 issuer/audience/caller/时间/签名/重复头/oct/私钥 | 拒绝 |
| 新的 canonical caller UUID、相同可信 B 签名 | guard 通过，无 B 侧 ACL 镜像或重新部署依赖 |

参考 guard：`examples/app-internal-jwt/node/guard.mjs`；用法见同目录 README。标准 JOSE 模块由构造时显式传入；测试用 FC 已安装的真实 jose6，避免 FC 单独 npm ci 时暗中依赖 example 安装。公钥不是请求选择的；没有远程服务。jti 存在不代表防重放，本例允许有效期内重放；实际防重放不在 Task 0A 范围。

## 后续接线影响与验收门槛

评审后预计涉及 `app-platform/aliyun/fc.ts` 的显式入口配置/allowlist 与读回、App 部署的公钥和 issuer、内网 Kong 的 Consumer username/header/claims、`apps-vanity.ts` 的内部路径拒绝与新头移除，以及 App 的 handler guard。源站签发器和普通公网入口策略应继续保持有效。

Task 9/11 必须在获授权且已核对账号/地域的隔离 FC 环境记录以下证据；香蕉没有访问权限不阻塞本地结论，但不能标记真实兼容通过：

1. 保存旧配置及完整分页入口清单；确认私网 URL、关闭公网原生 URL、所有 domain/trigger 所属 function/qualifier。无 anonymous 入口。不得输出 JWKS 的 oct 值或 token。
2. 在隔离副本验证候选新入口的 TokenLookup、RSA-only JWKS、claim mapping 的 provider 创建/读回；旧 HS256 入口的配置和行为前后都必须通过。未经验证不向原入口加入混合 JWKS。
3. 新入口只覆盖 App 的内部命名空间，并由 App 在任何 handler 前统一验签；禁止免 JWT 的普通路径暴露业务 handler。方法覆盖 GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS：FC 入口统一鉴权，Kong 对未显式授权的 HEAD/OPTIONS 也拒绝。
4. 根 `/internal/api/v1`、末尾斜杠、子路径、大小写、点段、编码斜杠/双编码和 query 变体逐项验证；对照 Kong 与 App 实际看到的 path。不能仅靠 provider 路径规则作为安全边界。
5. 新头缺失/伪造/过期、HS256 放新头、RS256 放旧头、错目标密钥/audience/issuer/caller 均拒绝；有效源站头不能直达内部 handler。额外未知入口（包括下一页条目）必须失败关闭。
6. 验证公网原登录门禁、删除来访者新头、拒绝内部命名空间，以及复制源站头不获得 caller。App JWT 不得建立用户 session。
7. 明确额外入口 allowlist 必须包含准确资源身份、目标、qualifier、方法/路径范围、JWT 配置和公网禁用状态；未实现该审计前不标记 protected。保存无秘密的读回证据，删除隔离资源并复核旧入口。

本轮未调用真实 FC、未启动 Docker、未部署、未修改平台签名配置、未验证实际 Kong 插件。上述现场项全部待验。

## 已执行验证

- 新兼容测试最终 **27/27** 通过；现有 origin/provider 连同此前 26 项新增用例的 focused run **172/172** 通过。
- 最终 `npm test -- --test-concurrency=2`：**2,843 tests / 2,809 pass / 0 fail / 34 skipped**，退出 0。第一次全量（新增 caller 用例前）2,842 / 2,808 / 0 / 34。
- `npm run build`、`npm run typecheck`、`git diff --check` 通过。初次类型检查发现测试使用未引入的 `CryptoKey` 类型，改用 jose 返回类型后通过。
- 34 项跳过包括需隔离 Gitea、真实 Postgres/App SQL fixture、显式 live 配置、本地 Supabase 的测试。`sync-flow.test.ts` 的 5 个环境跳过项会被 Node 输出到 `failing tests` 标题下；统计仍为 fail=0、退出 0，不能声称这些现场行为已验收。
- 日志在本机 `/tmp/task-0A-{red,red-caller,green,focused,focused-final,build,typecheck,full-fc,full-fc-final}.log`；未入 Git，也不含生成的 token/私钥。
