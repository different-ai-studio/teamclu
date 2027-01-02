import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendMock = vi.hoisted(() => vi.fn().mockResolvedValue('sent'))
vi.mock('@/lib/ui/notification-service', () => ({
  notificationService: { send: sendMock },
}))
vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))
vi.mock('@/lib/i18n', () => ({
  default: { t: (_key: string, fallback: string) => fallback },
}))
vi.mock('@/stores/ui', () => ({
  useUIStore: { getState: () => ({ openSettings: vi.fn() }) },
}))

import {
  noteWecomDisconnectAlerts,
  resetWecomDisconnectAlertForTests,
  WECOM_DISCONNECT_ALERT_SECS,
} from '../wecom-disconnect-alert'

describe('noteWecomDisconnectAlerts', () => {
  beforeEach(() => {
    sendMock.mockClear()
    resetWecomDisconnectAlertForTests()
  })

  it('stays quiet during a short disconnect', async () => {
    await noteWecomDisconnectAlerts(
      [{ botId: 'b1', connected: false, disconnectedSecs: 20 }],
      true,
    )
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('alerts once a bot stays down past a reconnect window', async () => {
    await noteWecomDisconnectAlerts(
      [{ botId: 'b1', connected: false, disconnectedSecs: WECOM_DISCONNECT_ALERT_SECS }],
      true,
    )
    expect(sendMock).toHaveBeenCalledTimes(1)
    await noteWecomDisconnectAlerts(
      [{ botId: 'b1', connected: false, disconnectedSecs: WECOM_DISCONNECT_ALERT_SECS + 5 }],
      true,
    )
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('does not alert when the channel is disabled', async () => {
    await noteWecomDisconnectAlerts(
      [{ botId: 'b1', connected: false, disconnectedSecs: 200 }],
      false,
    )
    expect(sendMock).not.toHaveBeenCalled()
  })
})
