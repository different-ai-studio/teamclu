import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastWarning = vi.hoisted(() => vi.fn())
const sendNotification = vi.hoisted(() => vi.fn(async () => 'sent'))
const canManage = vi.hoisted(() => ({ value: true }))

vi.mock('sonner', () => ({ toast: { warning: toastWarning } }))
vi.mock('@/lib/i18n', () => ({
  default: { t: (_k: string, d: string, opts?: Record<string, unknown>) =>
    d.replace(/\{\{(\w+)\}\}/g, (_, name) => String(opts?.[name] ?? '')) },
}))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: {
    getState: () => ({
      currentMember: { roles: canManage.value ? [{ code: 'admin' }] : [{ code: 'member' }] },
    }),
  },
}))
vi.mock('@/lib/ui/notification-service', () => ({
  notificationService: { send: sendNotification },
}))
vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ openSettings: vi.fn() }) },
}))

const { noteLowBalanceAlert, resetLowBalanceAlertForTests } = await import('../low-balance-alert')

beforeEach(() => {
  toastWarning.mockClear()
  sendNotification.mockClear()
  canManage.value = true
  resetLowBalanceAlertForTests()
})

describe('noteLowBalanceAlert', () => {
  it('prompts a team admin once per episode', async () => {
    await noteLowBalanceAlert({ teamId: 'team-1', balanceCredits: 50_000_000, thresholdCredits: 100_000_000, ts: 1 })
    await noteLowBalanceAlert({ teamId: 'team-1', balanceCredits: 50_000_000, thresholdCredits: 100_000_000, ts: 1 })
    expect(toastWarning).toHaveBeenCalledTimes(1)
    expect(sendNotification).toHaveBeenCalledTimes(1)
  })

  it('does not prompt an ordinary member', async () => {
    canManage.value = false
    await noteLowBalanceAlert({ teamId: 'team-1', ts: 2 })
    expect(toastWarning).not.toHaveBeenCalled()
    expect(sendNotification).not.toHaveBeenCalled()
  })
})
