import type { TFunction } from 'i18next'

/**
 * Why a request ended without the change being confirmed, in words. Null when
 * there is nothing to explain. Codes come from the Cloud API's result summary;
 * one this client does not know is shown as is rather than hidden.
 */
export function approvalOutcomeReason(
  t: TFunction,
  request: { status: string; result?: Record<string, unknown> | null },
): string | null {
  if (!['failed', 'stale', 'unknown'].includes(request.status)) return null
  const reason = request.result?.reason
  if (typeof reason !== 'string' || !reason) return null
  const status = request.result?.httpStatus
  const http = typeof status === 'number' ? ` (HTTP ${status})` : ''
  switch (reason) {
    case 'rejected_by_business_system':
      return t('approvals.outcome.businessRejected', '业务系统拒绝了这次修改') + http
    case 'business_system_error':
      return t('approvals.outcome.businessError', '业务系统出错，修改可能已经生效') + http
    case 'no_response':
      return t('approvals.outcome.noResponse', '业务系统没有返回结果，修改可能已经生效')
    case 'execution_timed_out':
      return t('approvals.outcome.timedOut', '执行超时，修改可能已经生效')
    case 'not_sent':
      return t('approvals.outcome.notSent', '连不上业务系统，没有发出修改')
    case 'target_blocked':
      return t('approvals.outcome.blocked', '业务系统的地址不允许访问，没有发出修改')
    case 'read_failed':
      return t('approvals.outcome.readFailed', '执行前读取当前数据失败，没有发出修改')
    case 'data_changed':
      return t('approvals.outcome.dataChanged', '等待审批期间数据已被改动，没有发出修改')
    case 'action_changed':
      return t('approvals.outcome.actionChanged', '等待审批期间动作或连接的配置有变化，没有发出修改')
    case 'direct_calls_disabled':
      return t('approvals.outcome.directOff', '业务连接已关闭直接调用，没有发出修改')
    case 'requester_not_team_member':
    case 'requester_role_missing':
      return t('approvals.outcome.requesterLost', '发起人已不能发起这个动作')
    case 'requester_action_unavailable':
      return t('approvals.outcome.actionOff', '审批动作已停用')
    case 'approval_required_again':
      return t('approvals.outcome.heldAgain', '批准后业务系统仍要求审批，没有修改') + http
    case 'requester_email_missing':
      return t('approvals.outcome.requesterNoEmail', '发起人没有已验证的邮箱，没有发出修改')
    case 'approver_email_missing':
      return t('approvals.outcome.approverNoEmail', '审批人没有已验证的邮箱，没有发出修改')
    case 'internal_error':
      return t('approvals.outcome.internal', '云端处理时出错')
    default:
      return reason
  }
}
