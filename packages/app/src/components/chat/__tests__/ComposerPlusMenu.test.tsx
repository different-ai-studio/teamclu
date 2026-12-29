import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ComposerPlusMenu } from '../ComposerPlusMenu'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

describe('ComposerPlusMenu', () => {
  it('renders the first-level actions and reports the selected item', () => {
    const onSelect = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <ComposerPlusMenu open onOpenChange={onOpenChange} onSelect={onSelect} />,
    )

    expect(screen.getByTestId('composer-plus-menu')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('composer-plus-upload'))
    expect(onSelect).toHaveBeenCalledWith('upload')
    fireEvent.click(screen.getByTestId('composer-plus-mention'))
    expect(onSelect).toHaveBeenCalledWith('mention')
    fireEvent.click(screen.getByTestId('composer-plus-file'))
    expect(onSelect).toHaveBeenCalledWith('file')
    fireEvent.click(screen.getByTestId('composer-plus-command'))
    expect(onSelect).toHaveBeenCalledWith('command')
  })

  it('closes on Escape', () => {
    const onOpenChange = vi.fn()
    render(
      <ComposerPlusMenu open onOpenChange={onOpenChange} onSelect={vi.fn()} />,
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('hides mention when the redesign flag is off', () => {
    render(
      <ComposerPlusMenu open onOpenChange={vi.fn()} onSelect={vi.fn()} showMention={false} />,
    )
    expect(screen.queryByTestId('composer-plus-mention')).toBeNull()
    expect(screen.getByTestId('composer-plus-file')).toBeInTheDocument()
  })
})
