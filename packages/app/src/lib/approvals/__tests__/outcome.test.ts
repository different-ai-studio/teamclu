import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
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

  it('has words for what a token connection reports', () => {
    expect(reason('failed', { reason: 'approval_required_again', httpStatus: 403 }))
      .toBe('批准后业务系统仍要求审批，没有修改 (HTTP 403)')
    expect(reason('failed', { reason: 'requester_email_missing' })).toBe('发起人没有已验证的邮箱，没有发出修改')
    expect(reason('failed', { reason: 'approver_email_missing' })).toBe('审批人没有已验证的邮箱，没有发出修改')
    expect(reason('unknown', { reason: 'no_response', httpStatus: null })).toBe('业务系统没有返回结果，修改可能已经生效')
    // Approved and not yet sent: there is nothing to explain.
    expect(reason('approved', null)).toBeNull()
  })

  it('has words for every reason the Cloud API writes', () => {
    const dir = resolve(process.cwd(), '../../services/fc/src/lib/approvals')
    const executor = readFileSync(resolve(dir, 'executor.ts'), 'utf8')
    const service = readFileSync(resolve(dir, 'service.ts'), 'utf8')
    const codes = new Set([
      ...[...executor.matchAll(/reason: [^\n]*/g)].flatMap((m) => [...m[0].matchAll(/"([a-z]+(?:_[a-z]+)+)"/g)].map((x) => x[1])),
      ...[...service.matchAll(/reason: "([a-z_]+)"/g)].map((m) => m[1]),
    ])
    expect(codes.size).toBeGreaterThanOrEqual(10)
    for (const code of codes) expect(reason('failed', { reason: code }), code).not.toBe(code)
  })
})
