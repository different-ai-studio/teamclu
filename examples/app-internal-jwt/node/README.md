# App 内部调用 JWT guard（参考实现）

此例没有接入任何线上 handler。Node 20+，使用标准 `jose` 6.2.18；在 App 中安装本目录依赖或将 guard 拷入已有 jose6 项目。工厂第二参数显式接收标准 JOSE 模块，让 FC 测试复用自己的依赖，不要求先安装 example；禁止传入请求选择的 verifier。

```js
import * as jose from 'jose';
import { createInternalGuard } from './guard.mjs';

const verifyInternal = createInternalGuard({
  issuer: process.env.APP_INTERNAL_JWT_ISSUER, // 固定环境签发方，与 Kong 配置一致
  targetAppId: process.env.APP_ID,            // 可信部署配置中的 B UUID
  jwks: JSON.parse(process.env.APP_INTERNAL_PUBLIC_JWKS), // 只含 B 的 RSA 公钥
}, jose);

// 在所有内部 handler 之前执行；失败映射为 401，不记录 token。
const { callerAppId } = await verifyInternal(request.headers);
// Kong 已按 method + 精确 path + caller ACL 授权；App 此时可运行内部 handler。
```

只读 `X-TeamClu-Origin-Token: <RS256 compact JWT>`，不带 Bearer。固定 issuer、单个精确 audience、可信 Consumer username (`consumername`) 必须是小写 canonical UUID，作为 caller，必需 iat/exp/jti，寿命必须大于 0 且不超过 60 秒。仅允许 iat 比本机整秒时间领先 1 秒，exp 和 nbf 仍按原时间严格校验。只返回 caller/target，不返回用户身份。

JWKS 拒绝 oct/私钥；不要传入现有源站 HS256 JWKS，它是秘密。有效源站令牌只能通过源站门禁，不能授权内部接口。此例不实现逐接口清单、重放存储、密钥轮换或用户登录；jti 的存在不等于防重放。公钥变更需要部署刷新；逐接口调用方允许名单及撤权由 Kong 发布闭环负责，不要求 B 镜像维护第二份 ACL。

验证（从仓库根执行；先安装 FC 依赖）：

```sh
cd services/fc
node --import tsx --test test/app-api-jwt-compatibility.test.ts
```
