import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { openExternalUrl } from '@/lib/utils'
import { RequestDiff } from '../RequestDiff'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/utils', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/utils')>(), openExternalUrl: vi.fn() }))
afterEach(cleanup)

it('opens separate live and PR comparisons on the forge', () => {
  const links = { live: 'https://git.example/app/compare/a...b', pull: 'https://git.example/app/pulls/3' }
  render(<RequestDiff links={links} first={false} />)
  fireEvent.click(screen.getByText('apps.requests.liveDiff'))
  fireEvent.click(screen.getByText('apps.requests.prDiff'))
  expect(openExternalUrl).toHaveBeenNthCalledWith(1, links.live)
  expect(openExternalUrl).toHaveBeenNthCalledWith(2, links.pull)
})

it('rejects unsafe URLs and distinguishes unknown history from first release', () => {
  const { rerender } = render(<RequestDiff links={{ live: 'https://name@git.example/a', pull: 'http://git.example/b' }} first={false} />)
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.getByText('apps.requests.unknown')).toBeVisible()
  rerender(<RequestDiff first />)
  expect(screen.getByText('apps.requests.first')).toBeVisible()
})
