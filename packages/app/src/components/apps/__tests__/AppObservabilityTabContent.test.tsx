import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppObservabilityTabContent } from '../AppObservabilityTabContent'

vi.mock('@/stores/apps-store', () => ({
  useAppsStore: (select: (s: unknown) => unknown) => select({ items: [{ id: 'app-1', environmentMode: 'legacy' }] }),
}))

const backend = vi.hoisted(() => ({ readAppRdsObservability: vi.fn() }))
vi.mock('../AppFcObservabilityTabContent', () => ({ AppFcObservabilityTabContent: () => <div>FC overview</div> }))
vi.mock('@/lib/backend', () => ({ getBackend: () => ({ apps: backend }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, values?: Record<string, unknown>) =>
      fallback.replace(/{{(\w+)}}/g, (_, key) => String(values?.[key] ?? '')),
  }),
}))

const window = { from: '2026-12-11T02:00:00Z', to: '2026-12-11T03:00:00Z' }
function selectTab(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0, ctrlKey: false })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-11T03:00:29Z'))
  backend.readAppRdsObservability.mockReset()
  backend.readAppRdsObservability.mockResolvedValue({
    window,
    observedAt: '2026-12-11T03:00:29Z',
    metrics: {
      scope: 'shared_rds_instance', instanceId: 'pgm-demo', status: 'available', unavailable: ['disk_latency'],
      series: [{ name: 'actual_rcu', unit: 'RCU', granularitySeconds: 5, points: [{ at: window.from, value: 0.5 }] }],
    },
    capacity: { min: 0.5, max: 2 },
    slow: { status: 'unavailable', samples: [] },
  })
})
afterEach(() => vi.useRealTimers())

it('keeps FC as the entry point and uses one minute-aligned RDS fetch across both RDS tabs', async () => {
  render(<AppObservabilityTabContent appId="app-1" />)
  expect(screen.getByText('FC overview')).toBeTruthy()
  expect(backend.readAppRdsObservability).not.toHaveBeenCalled()

  selectTab('RDS')
  await screen.findByText('pgm-demo')
  expect(backend.readAppRdsObservability).toHaveBeenCalledExactlyOnceWith('app-1', window)
  expect(screen.getByRole('img', { name: 'Actual RCU' })).toBeTruthy()
  expect(screen.getByText('Disk latency unavailable')).toBeTruthy()
  selectTab('Slow Queries')
  expect(screen.getByText('Slow query data is unavailable for this app.')).toBeTruthy()
  expect(backend.readAppRdsObservability).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull()
})

it('groups returned slow samples by template and expands the selected samples', async () => {
  const snapshot = await backend.readAppRdsObservability()
  backend.readAppRdsObservability.mockResolvedValue({
    ...snapshot,
    slow: { status: 'partial', samples: [
      { at: window.from, templateId: 'a', template: 'SELECT ?', sql: 'SELECT 1', durationMs: 2000 },
      { at: '2026-12-11T02:01:00Z', templateId: 'a', template: 'SELECT ?', sql: 'SELECT 2', durationMs: 3000 },
      { at: window.from, templateId: 'b', template: 'SELECT 3', sql: 'SELECT 3', durationMs: null },
    ] },
  })
  render(<AppObservabilityTabContent appId="app-1" />)
  selectTab('RDS')
  selectTab('Slow Queries')
  const template = await screen.findByRole('button', { name: 'SELECT ?' })
  expect(within(template.closest('tr')!).getByText('2')).toBeTruthy()
  expect(screen.queryByText('SELECT 2')).toBeNull()
  fireEvent.click(template)
  expect(screen.getByText('SELECT 2')).toBeTruthy()
  expect(screen.getByText('Only part of this window is available.')).toBeTruthy()
})
