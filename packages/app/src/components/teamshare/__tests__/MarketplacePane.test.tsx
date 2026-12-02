import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MarketplacePane } from '../MarketplacePane'
import { useCurrentTeamStore } from '@/stores/current-team'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string, values?: Record<string, string>) =>
      (typeof fallback === 'string' ? fallback : _key).replace(/\{\{(\w+)\}\}/g, (_m, name) => values?.[name] ?? ''),
  }),
}))

const listMarketplaceSkills = vi.hoisted(() => vi.fn())
vi.mock('@/lib/backend/provider', () => ({
  getBackend: () => ({ marketplace: { listMarketplaceSkills, getMarketplaceSkill: vi.fn() } }),
}))

const startPrefilled = vi.hoisted(() => vi.fn())
vi.mock('@/lib/session/start-prefilled-chat', () => ({
  usePrefilledChatStarter: () => ({ starting: false, start: startPrefilled }),
}))

describe('MarketplacePane empty states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    useCurrentTeamStore.setState({ team: { id: 'team-1' } as never })
  })

  it('pitches writing a skill when the catalog itself is empty', async () => {
    listMarketplaceSkills.mockResolvedValue([])
    render(<MarketplacePane />)
    expect(await screen.findByTestId('marketplace-empty')).toBeInTheDocument()
    fireEvent.click(screen.getAllByTestId('empty-hero-idea')[0])
    expect(startPrefilled).toHaveBeenCalledWith('帮我写一个 skill：按我们公司的模板写报价单，导出 PDF')
  })

  it('a search that matches nothing is not an empty catalog', async () => {
    listMarketplaceSkills.mockResolvedValue([])
    render(<MarketplacePane />)
    await screen.findByTestId('marketplace-empty')
    fireEvent.change(screen.getByPlaceholderText('搜索'), { target: { value: 'zzzz' } })
    expect(await screen.findByText('没有匹配的 skill')).toBeInTheDocument()
    expect(screen.queryByTestId('marketplace-empty')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('清除筛选'))
    expect(await screen.findByTestId('marketplace-empty')).toBeInTheDocument()
  })

  it('an unreachable catalog offers a retry, not the pitch', async () => {
    listMarketplaceSkills.mockRejectedValue(new Error('offline'))
    render(<MarketplacePane />)
    expect(await screen.findByText('连不上 Skills 市场')).toBeInTheDocument()
    expect(screen.queryByTestId('marketplace-empty')).not.toBeInTheDocument()
    listMarketplaceSkills.mockResolvedValue([])
    fireEvent.click(screen.getByText('重试'))
    await waitFor(() => expect(screen.getByTestId('marketplace-empty')).toBeInTheDocument())
  })
})
