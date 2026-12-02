import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}))

const openWithDefaultApp = vi.fn(async (_path: string) => {})
vi.mock('@/components/workspace/file-tree-operations', () => ({
  openWithDefaultApp: (path: string) => openWithDefaultApp(path),
}))

vi.mock('@/lib/platform', () => ({
  isMacPlatform: () => true,
  isWindowsPlatform: () => false,
}))

import { KnowledgeOpenButton } from '../KnowledgeOpenButton'

/**
 * The 文档 header's quick-open slot follows the tab. Before it did, the
 * Obsidian button sat on 资料库 too and opened the knowledge vault from there.
 */
describe('KnowledgeOpenButton', () => {
  const onOpenObsidian = vi.fn()

  const setup = (props: Partial<React.ComponentProps<typeof KnowledgeOpenButton>> = {}) =>
    render(
      <KnowledgeOpenButton
        tab="documents"
        documentsRoot="/home/u/.amuxd/teams/t1/shared/team-sync/documents"
        obsidianInstalled
        canOpenObsidian
        onOpenObsidian={onOpenObsidian}
        {...props}
      />,
    )

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  test('资料库 opens the documents folder itself in the file manager', () => {
    setup()
    const button = screen.getByTestId('teamshare-open-documents-folder')
    expect(button.getAttribute('title')).toBe('Open in Finder')
    expect(screen.queryByTestId('teamshare-open-obsidian')).toBeNull()

    fireEvent.click(button)
    expect(openWithDefaultApp).toHaveBeenCalledWith(
      '/home/u/.amuxd/teams/t1/shared/team-sync/documents',
    )
    expect(onOpenObsidian).not.toHaveBeenCalled()
  })

  test('资料库 button is disabled before the team directory exists', () => {
    setup({ documentsRoot: null })
    const button = screen.getByTestId('teamshare-open-documents-folder')
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(openWithDefaultApp).not.toHaveBeenCalled()
  })

  test('知识库 opens Obsidian, not the file manager', () => {
    setup({ tab: 'knowledge' })
    expect(screen.queryByTestId('teamshare-open-documents-folder')).toBeNull()

    fireEvent.click(screen.getByTestId('teamshare-open-obsidian'))
    expect(onOpenObsidian).toHaveBeenCalledTimes(1)
    expect(openWithDefaultApp).not.toHaveBeenCalled()
  })

  test('知识库 button is disabled and says why when Obsidian is missing', () => {
    setup({ tab: 'knowledge', obsidianInstalled: false })
    const button = screen.getByTestId('teamshare-open-obsidian') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('title')).toBe('Obsidian is not installed on this machine')
  })
})
