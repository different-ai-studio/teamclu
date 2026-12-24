# Stage 1 首批实施记录

> 后续授权清单 API 已在独立切片实施，见 [授权清单 API 本地验证](2026-12-23-app-api-stage-one-authorization-api.md)。本文保留首批当时的范围与结果。

本轮范围：FC两类JWT兼容验证、最小Stage1基座移植、香蕉手动Kong安装包。后续完整授权API、持续publisher、GitOps发布及真实FC验收仍需对应任务。没有访问香蕉或应用真实迁移。

## 基线

- 任务分支：`codex/app-api-stage-one-reassessment-20261223`。
- 业务基线：upstream dev `f9f64ced869c752305ad792bf1aa33166faf5b4f`。
- 实施前HEAD：`0c48519ce`（仅设计与条件评估）。
- 已有验证：Cloud API build/typecheck及252项源站/登录/部署/provider测试通过。
- 不恢复旧分支整树；从最新dev按模块迁移。
- 本机Docker CLI存在，daemon未启动；本轮不假定真实Kong/FC调用已经通过。

## 执行方式

Superpowers子Agent逐任务实现；每个交付做独立的规格符合性与代码质量评审，修复后复核，最后整分支评审。数据库迁移交给DBA owner；Kubernetes变更不在本轮实施范围。

## 实施证据

各任务完成后在本节记录提交、验证命令、测试结果与未验证边界。

### Task 0A — 本地兼容验证完成，独立评审通过

- 提交：`deb61af5f`。
- 27项新增真实JOSE/provider边界测试通过。
- FC完整测试：2,843项；2,809通过、0失败、34项因外部环境缺失而跳过；build/typecheck通过。
- 保留现有HS256源站签名；新RS256 guard只返回可信caller/target，不创建用户身份，不镜像Kong ACL。
- 真正FC同App独立入口能力仍未验证，不将本地配置模型当作上线证明。
- 审查：Spec compliant；Task quality Approved，无Critical/Important问题。
- 完整技术记录：[JWT兼容验证](2026-12-23-app-api-jwt-compatibility.md)。

### Task 0B-SQL — 最小服务端基座完成，修复后评审通过

- 提交：`93034959d`；评审修复：`6f4ac5e31`。
- 10项PGlite实际SQL测试通过；FC build/typecheck通过。
- 部署环境使用一个UUID与共享generation，支持多个团队；具体调用的同团队检查由后续授权清单完成。
- 密文仍存现有App Secrets，AAD包含环境与App；RPC与任务租约仅服务角色可用。
- 删除App使活动权限/租约失效，但保留发布hash和审计历史；已登记v1公钥不可原地替换。
- 两轮独立审查后Spec/Quality Approved，3项发现均已修复。
- 26项pgTAP已编写，未执行；完整迁移链、原生并发和线上库仍未验证。本次仅使用隔离的当前schema形状fixture，未称为生产数据库副本。
- 生命周期已使metadata/旧lease失效，但自动入队撤权与Kong收敛仍待后续publisher接线；不能据此宣称旧网关配置已经撤回。

### Task 0B-core — 默认关闭的核心库和 runtime

- 提交：`86a2d2165`；级联删除保护修复：`435a85617`；独立规格/质量复核通过。
- 服务端功能开关默认off且懒构造；凭据/租约RPC封装遵循已审查SQL；public PEM与v1路径校验。
- 精确路由编译、先撤路由再开放的Postgres发布库、环境owner保护和loopback Admin；没有启动实际publisher。
- 父实体删除额外要求可信的固定schema支持和明确的级联依赖检查；默认未提供支持时拒绝删除。仅启用plugins不能证明不存在旧DAO关系；当前bundled清单不能直接当作支持证明，须单独预检，安装包不自动确认。
- FC聚焦77/77；Admin18/18；runtime2/2；build/typecheck/contract check通过。
- runtime导出库与validate-only命令；只输出配置元数据摘要，不打印密码和快照正文。生成模块与FC canonical源逐字校验。
- 尚无业务HTTP授权API、实际快照DB loader、外部持久fence、持续任务loop和自动撤权；管理员/部署回执回调也不能替代后续业务事务内复核。

### Task 10B — 香蕉手动安装包（准备阶段）

- 首次提交：`72442ca8a`；上级目录ownership修复：`ff851e9d3`，独立复核通过。
- 独立安装目录：`deploy/belayo/app-gateways/`；复制后只需要Node20/Docker/Compose，无monorepo或node_modules依赖。
- 两Kong+独立Postgres持久卷；受限Kong DB账号；私网HTTP80/loopback Admin；外网空DB-less配置且无私钥。没有启动发布器。
- 显式专用空库bootstrap、安装/停止/标识命令；新增App v1密钥原子写入且拒绝覆盖，不调用Docker。
- 首次runtime全包测试9/9；包含密码保真、复制运行、输入/输出和bootstrap边界；真实Compose配置解析exit0。
- 本机原无Compose插件。验证使用[官方Compose v5.8.1发布](https://github.com/docker/compose/releases/tag/v5.8.1)的Darwin aarch64临时二进制，校验其官方SHA256：`775ddf9cfad37b21a29dd83707481d3806c2a83ed2139bc5f19543857d341d81`。只使用临时目录，不修改用户Docker配置、不启动daemon或容器。
- 镜像可用性/架构、实际UID与ACL、原生Kong/Postgres、FC网络、重启持久化和回滚恢复仍由现场维护者验收，均未报告通过。

## 全量验证记录

- Controller在`435a85617`运行FC完整suite：2,889项；2,855通过、0失败、34环境依赖跳过，42.3秒。
- 此后手动包不修改FC源/测试，FC结果可沿用；最终会检查树一致性。
- Controller在`72442ca8a`运行runtime完整suite：9/9通过，strict build、contract check、typecheck通过。

## 实现决策与代价

- 本轮只做用户指定首批，不自动扩展至授权业务API和真实部署；代价是本批代码不是完整可调用的Stage1产品。
- 保留旧HS256源站防护，新增RS256独立语义；同App独立入口仅为候选，代价是真实FC入口契约仍需验证。
- Kong持有逐接口ACL，App guard不镜像名单，避免每次授权变更重部署B；代价是必须信任经验证的Kong签发路径。
- 环境UUID/generation覆盖共享部署而非单团队；具体grant仍校验双方同团队，代价是未来快照loader需聚合全部团队。
- 保留非秘密审计与发布历史，活动凭据/lease失效；代价是需未来明确历史保留策略。
- v1密钥身份/内容不可变，不实现轮换；代价是换钥需要后续轮换方案。
- 父实体删除缺少可信固定schema支持时拒绝；代价是当前bundled清单不能直接启用发布删除路径，须验证schema与四插件能力。
- Feature-off跳过应用RPC/Secret依赖；已安装SQL trigger继续使旧权限metadata失效，代价是有Stage1 metadata时保留必要的索引检查。
- 香蕉先装空网关与专属数据库，不伪造自动publisher/fence/schema证明；代价是业务授权需后续接线。
- 子Agent逐任务实现/独立评审，遵循上级模型策略继承模型；代价是评审和修复增加执行时间。SDD ledger保留供后续计划恢复，不删除未完成计划工作区。

## 最终检查

- Controller在`ff851e9d3`重跑runtime完整测试：11/11通过，strict build、contract check和typecheck通过。
- `git diff --exit-code 435a85617..ff851e9d3 -- services/fc services/supabase`为空，最终FC/SQL测试输入未改变；沿用本轮完整FC的2,889项结果，不重复无变化测试。
- 祖先目录保护已检查root/当前UID，root1777系统临时目录例外被限定；复制安装包验证与真实shell密码保真回归通过。
- 首批实现任务的规格和质量评审均通过；整分支审查另行记录。未push、提PR、合并、部署或变更现场数据库。

## 下一批任务边界

直接授权清单/Cloud API业务端点、可信快照加载、外部持久fence与持续publisher、自动生命周期撤权、App凭据/公钥部署接线、真实FC入口兼容与数据面验收仍未完成。安装Kong或通过本地测试均不表示这些条件已经满足。全链迁移/nativepgTAP/并发与现场网络等验证保持待执行。

## 整分支审查与首批交付结论

- 整分支审查发现唯一Important/P2：私网compiler漏清理平台组织身份头。修复提交`5f18f668e`补齐Caller-App/User-Id/User-Email/Org-Id，并保留新签发的OriginToken与业务Authorization；生成runtime同步。
- 新回归RED为9通过/1失败（缺Org-Id），GREEN10/10；相关FC聚焦183/183，build/typecheck通过。
- 独立最终复核确认该发现ADDRESSED；本批未解决Critical/Important/Minor均为0。本结论只适用于首批默认关闭代码与手动安装包准备。
- Controller在最终代码`5f18f668e`上运行完整FC：**2,890项，2,856通过，0失败，34环境依赖跳过**，42.6秒。没有把skip计作通过。
- 最终runtime完整suite：**11/11通过**，包含strict build/生成契约校验；typecheck通过。
- 真实Compose5.8.1配置解析exit0；最终修复未改Compose文件。没有启动Docker daemon/容器、访问香蕉、运行真实迁移或部署。
- 当前分支`codex/app-api-stage-one-reassessment-20261223`保留，按Git workflow等待明确push/PR指令；未合并或推送。未完成的完整计划继续保留SDD ledger，供后续恢复，不删除工作区。
