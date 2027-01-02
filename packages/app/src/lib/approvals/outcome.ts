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
    case 'action_changed':
      return t('approvals.outcome.actionChanged', '业务连接已停用或配置有变化，没有发出修改')
    case 'requester_not_team_member':
      return t('approvals.outcome.requesterLost', '发起人已不在团队，没有发出修改')
    case 'approval_required_again':
      return t('approvals.outcome.heldAgain', '批准后业务系统仍要求审批，没有修改') + http
    case 'requester_email_missing':
      return t('approvals.outcome.requesterNoEmail', '发起人没有已验证的邮箱，没有发出修改')
    case 'approver_email_missing':
      return t('approvals.outcome.approverNoEmail', '审批人没有已验证的邮箱，没有发出修改')
    case 'requester_identity_unavailable':
      return t('approvals.outcome.requesterNoIdentity', '发起人的账号不能用于业务系统，没有发出修改')
    case 'approver_identity_unavailable':
      return t('approvals.outcome.approverNoIdentity', '审批人的账号不能用于业务系统，没有发出修改')
    case 'internal_error':
      return t('approvals.outcome.internal', '云端处理时出错')
    default:
      return reason
  }
}
