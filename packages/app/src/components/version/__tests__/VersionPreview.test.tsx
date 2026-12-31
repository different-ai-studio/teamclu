import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}))
vi.mock('@/components/version/simple-diff', () => ({
  SimpleDiff: ({ oldContent, newContent }: { oldContent: string; newContent: string }) => (
    <div data-testid="diff">{`${oldContent}=>${newContent}`}</div>
  ),
}))

import { VersionPreview } from '../VersionPreview'

function compare(currentContent: string | null | undefined) {
  render(
    <VersionPreview
      hasSelection
      content="old"
      currentContent={currentContent}
      canRestore
      onRestore={() => {}}
      restoring={false}
    />,
  )
  fireEvent.click(screen.getByText('Compare with current'))
}

describe('VersionPreview compare', () => {
  it('diffs the version against the current file', () => {
    compare('now')
    expect(screen.getByTestId('diff').textContent).toBe('now=>old')
  })

  it('says so when there is no current text, instead of diffing against nothing', () => {
    compare(null)
    expect(screen.queryByTestId('diff')).toBeNull()
    expect(screen.getByText(/nothing to compare with/)).toBeTruthy()
  })
})
