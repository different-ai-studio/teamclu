import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import en from '@/locales/en.json'
import zh from '@/locales/zh-CN.json'
import { approvalOutcomeReason } from '../outcome'

const t = ((_key: string, fallback: string) => fallback) as unknown as TFunction
const reason = (status: string, result?: Record<string, unknown> | null) => approvalOutcomeReason(t, { status, result })

describe('approvalOutcomeReason', () => {
  it('says nothing for a success, a rejection, or a result without a reason', () => {
    expect(reason('succeeded', { reason: 'ok', httpStatus: 200 })).toBeNull()
    expect(reason('rejected', null)).toBeNull()
    expect(reason('failed', null)).toBeNull()
  })

  it('shows a code it does not know instead of hiding it', () => {
    expect(reason('failed', { reason: 'something_new' })).toBe('something_new')
  })

  it('has words for what a connection reports', () => {
    expect(reason('failed', { reason: 'approval_required_again', httpStatus: 403 }))
      .toBe('批准后业务系统仍要求审批，没有修改 (HTTP 403)')
    expect(reason('failed', { reason: 'requester_email_missing' })).toBe('发起人没有已验证的邮箱，没有发出修改')
    expect(reason('failed', { reason: 'approver_email_missing' })).toBe('审批人没有已验证的邮箱，没有发出修改')
    expect(reason('unknown', { reason: 'no_response', httpStatus: null })).toBe('业务系统没有返回结果，修改可能已经生效')
    // Approved and not yet sent: there is nothing to explain.
    expect(reason('approved', null)).toBeNull()
  })

  // Written by services/fc/src/lib/approvals/service.ts, and the last two by SQL.
  it.each([
    'rejected_by_business_system',
    'business_system_error',
    'no_response',
    'not_sent',
    'approval_required_again',
    'action_changed',
    'requester_email_missing',
    'approver_email_missing',
    'requester_identity_unavailable',
    'approver_identity_unavailable',
    'internal_error',
    'execution_timed_out',
    'requester_not_team_member',
  ])('has words for %s in both languages', (code) => {
    const lookup = (locale: typeof en) =>
      ((key: string) => (locale.approvals.outcome as Record<string, string>)[key.replace('approvals.outcome.', '')]) as unknown as TFunction
    const request = { status: 'failed', result: { reason: code } }
    expect(approvalOutcomeReason(lookup(zh), request)).toBe(approvalOutcomeReason(t, request))
    expect(approvalOutcomeReason(lookup(en), request)).toBeTruthy()
    expect(approvalOutcomeReason(t, request)).not.toBe(code)
  })
})
