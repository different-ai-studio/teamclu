import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { AppViewsTabContent } from '../AppViewsTabContent'
import { useAppsStore } from '@/stores/apps-store'
import { useUIStore } from '@/stores/ui'
import type { AppViewRecord } from '@/lib/backend/types'

const mockListAppViews = vi.fn()
const mockSetAppViewEnabled = vi.fn()

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    apps: {
      listAppViews: (...args: unknown[]) => mockListAppViews(...args),
      setAppViewEnabled: (...args: unknown[]) => mockSetAppViewEnabled(...args),
    },
  }),
}))

const sampleApp = {
  id: 'app-1',
  teamId: 'team-1',
  name: 'CRM 助手',
  slug: 'crm',
  environmentMode: 'legacy' as const,
  publicUrl: 'https://crm.apps.teamclu.cn',
  canManageDeployment: true,
  relationship: 'owner' as const,
}

const sampleView: AppViewRecord = {
  id: 'v-1',
  appId: 'app-1',
  viewId: 'customer-detail',
  title: '客户工作台',
  description: '查看并编辑客户跟进记录、合同与账款',
  path: '/views/customer/:customerId',
  paramsSchema: {},
  enabled: true,
  updatedAt: '2026-12-30T00:00:00Z',
}

describe('AppViewsTabContent (#2816 control panel UI)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppsStore.setState({ items: [sampleApp as any] })
    useUIStore.setState({ appSidePanel: null })
  })

  it('renders empty state with teamclu.app.json example when no views are declared', async () => {
    mockListAppViews.mockResolvedValue([])
    render(<AppViewsTabContent appId="app-1" />)

    expect(await screen.findByTestId('app-views-empty')).toBeInTheDocument()
    expect(screen.getByText(/customer-detail/)).toBeInTheDocument()
  })

  it('lists declared views, toggles enabled state, and previews with interpolated path in AppSidePanel', async () => {
    mockListAppViews.mockResolvedValue([{ ...sampleView }])
    mockSetAppViewEnabled.mockImplementation(async (_appId: string, _viewId: string, enabled: boolean) => ({
      ...sampleView,
      enabled,
    }))

    render(<AppViewsTabContent appId="app-1" />)

    expect(await screen.findByTestId('app-view-card-customer-detail')).toBeInTheDocument()

    // Enter test param and click preview
    const paramInput = screen.getByPlaceholderText('customerId')
    fireEvent.change(paramInput, { target: { value: 'C-1024' } })
    fireEvent.click(screen.getByRole('button', { name: /右侧分栏预览/ }))

    const panel = useUIStore.getState().appSidePanel
    expect(panel?.appSlug).toBe('crm')
    expect(panel?.viewId).toBe('customer-detail')
    expect(panel?.resolvedUrl).toBe('https://crm.apps.teamclu.cn/views/customer/C-1024')

    // Toggle view disabled
    const toggle = screen.getByRole('switch')
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(mockSetAppViewEnabled).toHaveBeenCalledWith('app-1', 'customer-detail', false)
    })
  })
})
