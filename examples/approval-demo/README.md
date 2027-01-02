# 审批示例：报销系统

一个用来测试审批功能的小型报销系统。它验证 TeamClu 签发的身份凭证，再按金额决定怎么处理。
设计见 [签发身份凭证的业务连接](../../docs/specs/2026-12-31-approval-token-connections.md)。

| 请求 | 结果 |
| --- | --- |
| `POST /expenses`，`{"amount":60,"note":"打车"}` | 100 元及以下，直接通过 |
| `POST /expenses`，金额 800 | 超过 100 元，要求审批 |
| `POST /expenses`，金额 50000 | 超过 10000 元，直接拒绝 |
| `DELETE /expenses/E001` | 要求审批（无请求内容） |
| `POST /expenses/E001/pay` | 记为已付款后故意返回 500，用来看「结果未知」 |

## 本地演练

不需要登录，也不连线上环境。需要先在 `services/fc` 安装依赖，然后在仓库根目录运行：

```sh
node --import ./services/fc/node_modules/tsx/dist/loader.mjs examples/approval-demo/local-demo.mjs
```

在命令末尾加 `--user-id`，演练两个人都没有邮箱、按平台用户 ID 认人的情况。

审批流程和签名用的是 `services/fc/src/lib/approvals/` 里的真实代码。数据库、会话和 amuxd 由脚本模拟。

## 在 Dev 环境实测

前提：使用包含 `amuxd approval run` 的桌面端和 daemon，连接 `https://api.dev.teamclu.cn`。
你是团队所有者或管理员，并且属于某个「组织角色」。一个人可以批准自己的申请。

1. 启动示例服务，并给它一个临时 HTTPS 地址（各开一个终端）：

   ```sh
   cd examples/approval-demo
   node server.mjs
   ```

   ```sh
   cloudflared tunnel --url http://127.0.0.1:8787
   ```

2. 在桌面端打开「设置 → 团队管理 → 审批 → 新建业务连接」。连接名称填 `expense-demo`，HTTPS 地址填上一步得到的 `https://….trycloudflare.com`，「认人方式」选「平台用户 ID」（账号有已验证的邮箱时也可以用「邮箱」），「谁能审批」选你所在的角色。
3. 点连接上的「公钥」，把复制的内容存成本目录的 `teamclu.pub.pem`。服务不用重启。
4. 新建一个和本机 agent 的会话，发给它：

   > 运行 `bash <仓库绝对路径>/examples/approval-demo/agent-smoke.sh`，把输出原样告诉我。

   这条命令必须由 agent 在回复你的过程中执行，在普通终端里运行会被拒绝。等它回复完再发下一条消息。
5. 在「待我审批」里批准 800 元那张，拒绝 2000 元那张。批准后 agent 会自动执行 `amuxd approval run <编号>`，卡片变为「已成功」。
6. 运行 `curl http://127.0.0.1:8788/` 核对：应该只有 60 元和 800 元两张报销单，800 元那张带有审批人。
7. 测完停掉两个进程，并在设置里停用这个连接。

## 说明

- 默认任何通过验签的发起人都算员工，任何审批人都算主管。可以用 `--staff a@x.com,b@x.com --managers b@x.com` 限定名单，按用户 ID 认人时填用户 ID。`--identity email` 或 `--identity user_id` 让它只接受一种认人方式。
- 数据只在内存里。8788 端口仅供本机查看，不要暴露出去。
- `requester_email_missing`（`has no verified email`）：连接按邮箱认人，而账号没有已验证的真实邮箱。把连接的「认人方式」改成「平台用户 ID」。
- `no_eligible_approver` 或提示没人能批准：连接上没选角色，或角色里没有本团队的成员。
- 签名无效或「凭证不是给 expense-demo 的」：检查公钥文件和连接名称。
