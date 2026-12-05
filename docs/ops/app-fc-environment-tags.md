# App FC 环境标签

在 Cloud API 的可信部署配置中设置 `APPS_FC_TAG_ENV`。dev 用 `dev`，prod 用 `prod`。设置后，新建用户 App 函数的 `CreateFunction` 请求直接携带 `t-env`，适用于 ZIP 和容器函数。该值从 Cloud API 进程环境读取，App 的环境变量仍只进入函数运行环境。变量未定义时按旧方式创建函数，配置为其他值（包括空字符串）时拒绝发布。

重发已有函数走 `UpdateFunction`，保留其所有标签。对尚未打标的函数，重发后仍需走存量补标流程。因此启用依赖 `acs:ResourceTag/t-env` 的运行权限之前，需先核对正在使用的函数是否已正确标记。

## 存量盘点与审批

1. 按 Cloud API 环境、FC 账号和区域导出只读候选清单。以对应环境的 App 发布记录和存储的函数名、区域为依据，对照 FC 3.0 `ListFunctions` 的分页结果。初次盘点不要按 `t-env` 过滤，确保包含未打标函数。逐个读取候选 ARN 的当前标签。缺少函数名或环境证据的旧记录需要人工核实。
2. 审核清单至少记录 App ID、环境、FC ARN、资源组、当前完整标签、拟写入值、归属依据和处置结果。确认归属且缺标签的可进入待补标清单。已有正确值的跳过。现有值冲突、跨环境归属重复、无匹配发布记录、函数不存在或标签配额已满的交人工核实。
3. 单独批准写入清单后，由授权运维身份在 dev 选一个函数做小范围验证。写入前重读标签和归属，按批准 ARN 使用 `TagResources` 仅添加 `t-env`。回读验证新值和原有标签，记录请求 ID 和前后差异。若需回退，只从本次成功写入且当前值仍匹配的 ARN 上移除本次添加的键。prod 批次单独审批。
4. 将审核结果与运行角色策略对照。可以在 dev 分别实测创建用的 `acs:RequestTag/t-env` 和函数管理用的 `acs:ResourceTag/t-env`，包括跨环境拒绝。审查角色可用的标签修改接口和其他允许语句，避免写权限绕开标签条件。待存量确认后，再收紧函数管理权限。

私网 JWT 发布仍需检查指向目标函数的所有域名路由。FC 3.0 `ListCustomDomains` 只有分页和域名前缀参数，检查需遍历全部分页，涵盖任意命名的额外入口。函数标签可用于函数管理授权和 `ListFunctions` 筛选。

[CreateFunctionInput](https://www.alibabacloud.com/help/en/functioncompute/api-fc-2023-03-30-struct-createfunctioninput) · [ListTagResources](https://www.alibabacloud.com/help/en/functioncompute/api-fc-2023-03-30-listtagresources) · [TagResources](https://www.alibabacloud.com/help/en/functioncompute/api-fc-2023-03-30-tagresources) · [ListCustomDomains](https://www.alibabacloud.com/help/en/functioncompute/api-fc-2023-03-30-listcustomdomains) · [FC 标签授权](https://www.alibabacloud.com/help/en/functioncompute/grant-different-grouping-function-operation-permissions-to-different-ram-roles)
