#!/usr/bin/env bash
# 在 TeamClu 会话里让 agent 运行。普通终端里运行会被 daemon 拒绝。
# 用法：bash agent-smoke.sh [连接名称]
set -u
CONN="${1:-expense-demo}"
AMUXD="${AMUXD:-amuxd}"
failed=0

# step 标题 期望 方法 路径 内容 原因
step() {
  local out rc got
  out=$(printf '%s' "$5" | "$AMUXD" approval call "$CONN" "$3" "$4" --body-file - --reason "$6")
  rc=$?
  case "$out" in
    *'"decision":"allow"'*) got=allow ;;
    *'"decision":"require_approval"'*) got=require_approval ;;
    *'the business system answered 403'*) got=refused ;;
    *) got="error(exit $rc)" ;;
  esac
  if [ "$got" = "$2" ]; then echo "✓ $1：$got"; else echo "✗ $1：期望 $2，实际 $got"; failed=1; fi
  echo "  $out"
  # 环境或配置有问题时，后面的步骤没有意义。
  case "$got" in error*) exit 1 ;; esac
}

step "小额报销" allow POST /expenses '{"amount":60,"note":"打车"}' "测试：直接通过"
step "超额报销" refused POST /expenses '{"amount":50000,"note":"买服务器"}' "测试：直接拒绝"
step "待批准的报销" require_approval POST /expenses '{"amount":800,"note":"客户招待"}' "测试：请批准这一张"
step "待拒绝的报销" require_approval POST /expenses '{"amount":2000,"note":"团建"}' "测试：请拒绝这一张"
exit $failed
