import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import React from 'react'

const platform = vi.hoisted(() => ({ mac: false }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (_key: string, fallback: unknown) => (typeof fallback === 'string' ? fallback : _key),
  }),
}))

vi.mock('@/lib/utils', () => ({
  isTauri: () => false,
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}))

vi.mock('@/lib/platform', () => ({
  isMacPlatform: () => platform.mac,
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      reloadSelectedFile: vi.fn(),
      fileIsBinary: false,
      targetLine: null,
      targetHeading: null,
      workspacePath: '/workspace',
    }),
}))

vi.mock('@/stores/session-store', () => ({
  useSessionStore: (sel: (s: Record<string, unknown>) => unknown) => sel({ sessionDiff: [] }),
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: Object.assign((sel: (s: Record<string, unknown>) => unknown) => sel({}), {
    getState: () => ({ setFileModeRightTab: vi.fn() }),
  }),
}))

vi.mock('@/lib/history/oss-provider', () => ({
  OssHistoryProvider: class {
    async list() {
      return { entries: [], nextCursor: null }
    }
    async getContent() {
      return null
    }
  },
}))

vi.mock('@/components/editors/utils', () => ({
  getEditorType: () => 'code',
  supportsPreview: () => null,
  getLanguageFromFilename: () => 'markdown',
}))

vi.mock('@/components/viewers/QuickLookViewer', () => ({
  default: ({ filename }: { filename: string }) => (
    <div data-testid="quicklook-viewer">{filename}</div>
  ),
}))

vi.mock('@/components/viewers/PptxViewer', () => ({
  default: ({ filePath }: { filePath: string }) => <div data-testid="pptx-viewer">{filePath}</div>,
}))

vi.mock('@/components/viewers/LegacyDocViewer', () => ({
  default: ({ filePath }: { filePath: string }) => (
    <div data-testid="legacy-doc-viewer">{filePath}</div>
  ),
}))

vi.mock('@/components/viewers/LegacyPptViewer', () => ({
  default: ({ filePath }: { filePath: string }) => (
    <div data-testid="legacy-ppt-viewer">{filePath}</div>
  ),
}))

vi.mock('@/components/viewers/OfficeTextViewer', () => ({
  default: ({ filePath, kind }: { filePath: string; kind: string }) => (
    <div data-testid="office-text-viewer">
      {kind}:{filePath}
    </div>
  ),
}))

vi.mock('@/components/viewers/DocxViewer', () => ({
  default: ({ filePath }: { filePath: string }) => <div data-testid="docx-viewer">{filePath}</div>,
}))

vi.mock('@/components/viewers/SheetViewer', () => ({
  default: ({ filePath }: { filePath: string }) => <div data-testid="sheet-viewer">{filePath}</div>,
}))

import { FileContentViewer, getFileType } from '@/components/FileEditor'

describe('Office preview dispatch', () => {
  it('routes Office extensions to the JS preview kinds', () => {
    expect(getFileType('deck.pptx')).toBe('pptx')
    expect(getFileType('old.ppt')).toBe('ppt')
    expect(getFileType('memo.doc')).toBe('legacyDoc')
    expect(getFileType('sheet.xlsx')).toBe('sheet')
    expect(getFileType('report.docx')).toBe('docx')
  })

  it('opens pptx/doc in the in-app viewers on Windows', async () => {
    platform.mac = false
    const { rerender } = render(
      <FileContentViewer
        selectedFile="/vault/documents/deck.pptx"
        fileContent="asset://deck.pptx"
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )
    expect((await screen.findByTestId('pptx-viewer')).textContent).toContain('deck.pptx')

    rerender(
      <FileContentViewer
        selectedFile="/vault/documents/memo.doc"
        fileContent="asset://memo.doc"
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )
    expect((await screen.findByTestId('legacy-doc-viewer')).textContent).toContain('memo.doc')
  })

  it('keeps macOS on Quick Look for pptx and legacy doc', async () => {
    platform.mac = true
    render(
      <FileContentViewer
        selectedFile="/vault/documents/deck.pptx"
        fileContent="asset://deck.pptx"
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )
    expect((await screen.findByTestId('quicklook-viewer')).textContent).toContain('deck.pptx')
  })

  it('still uses Quick Look for Keynote on every platform', async () => {
    platform.mac = false
    render(
      <FileContentViewer
        selectedFile="/vault/documents/deck.key"
        fileContent=""
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )
    expect((await screen.findByTestId('quicklook-viewer')).textContent).toContain('deck.key')
  })
})
