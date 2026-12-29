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
