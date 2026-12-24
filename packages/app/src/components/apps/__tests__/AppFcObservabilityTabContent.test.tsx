import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppFcObservabilityTabContent } from '../AppFcObservabilityTabContent'
import type { AppFcQuery } from '@/lib/backend/types'

const backend = vi.hoisted(() => ({ readAppFcObservability: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }) }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps: backend }) }))

beforeEach(() => {
  backend.readAppFcObservability.mockClear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-11T03:00:00Z'))
  backend.readAppFcObservability.mockImplementation(async (_appId: string, query: AppFcQuery) => ({
    ...query, status: 'ok', nextCursor: null, truncated: false,
    items: query.kind === 'invocations'
      ? [{ kind: query.kind, ts: '2026-12-11T02:55:00Z', requestId: 'req-503', instanceId: 'instance-A', path: '/inventory', statusCode: 503 }]
      : [{ kind: query.kind, ts: '2026-12-11T02:55:00Z', instanceId: 'instance-A', cpuPercent: 98, cpuQuotaPercent: 75 }],
  }))
})

afterEach(() => vi.useRealTimers())

it('only annotates instance metrics when entered from an invocation', async () => {
  render(<AppFcObservabilityTabContent appId="app-1" />)
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Instance details' }), { button: 0, ctrlKey: false })
  await screen.findByRole('img', { name: /vCPU/ })
  expect(screen.queryByRole('button', { name: 'Return to invocation' })).toBeNull()

  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Logs' }), { button: 0, ctrlKey: false })
  fireEvent.click(await screen.findByRole('button', { name: 'req-503' }))
  fireEvent.click(screen.getByRole('button', { name: 'View instance metrics' }))
  expect(await screen.findByText('Selected invocation')).toBeTruthy()
  expect(backend.readAppFcObservability).toHaveBeenCalledWith('app-1', expect.objectContaining({
    kind: 'instance-metrics', instanceId: 'instance-A', from: '2026-12-11T02:00:00Z', to: '2026-12-11T03:00:00Z',
  }))

  fireEvent.click(screen.getByRole('button', { name: 'Return to invocation' }))
  const row = await screen.findByRole('button', { name: 'req-503' })
  expect(document.activeElement).toBe(row)
  expect(within(row.closest('tr')!).getByText('503')).toBeTruthy()
  expect(backend.readAppFcObservability).toHaveBeenLastCalledWith('app-1', expect.objectContaining({
    kind: 'invocations', requestId: 'req-503',
  }))
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Metrics' }), { button: 0, ctrlKey: false })
  await screen.findByRole('img', { name: /vCPU/ })
  expect(screen.queryByText('Selected invocation')).toBeNull()
})
