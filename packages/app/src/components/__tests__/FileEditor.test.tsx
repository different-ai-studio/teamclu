import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import React from 'react'

// Mock all heavy dependencies
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, fallback: string) =>
      ({
        'history.noFileHistory': '该文件还没有提交历史',
      })[key] ?? fallback,
  }),
}))

// Hoisted so it is initialized before any vi.mock factory runs. FileEditor now
// imports the OSS history provider, which transitively loads the oss-sync store;
// that store calls isTauri() at module-eval time, invoking this mock during the
// hoisted import phase — before a plain `const` would be initialized (TDZ).
const { isTauriMock } = vi.hoisted(() => ({ isTauriMock: vi.fn(() => false) }))
vi.mock('@/lib/utils', () => ({
  isTauri: () => isTauriMock(),
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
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
  useSessionStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({ sessionDiff: [] }),
}))

vi.mock('@/stores/ui', () => ({
  useUIStore: Object.assign(
    (sel: (s: Record<string, unknown>) => unknown) => sel({}),
    { getState: () => ({ setFileModeRightTab: vi.fn() }) },
  ),
}))

// OSS is the only history backend now. Stub the provider so the panel renders
// its empty state without reaching for the daemon.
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
  supportsPreview: (filename: string) => (filename.endsWith('.md') ? 'markdown' : null),
  // CodeEditor calls this during render; without it the mock throws mid-render
  // and the failure surfaces as an unrelated "no export defined" error.
  getLanguageFromFilename: () => 'markdown',
}))

vi.mock('@/components/editors/useAutoSave', () => ({
  useAutoSave: () => ({
    saveStatus: 'saved',
    isSelfWrite: vi.fn().mockResolvedValue(false),
    saveNow: vi.fn(),
    cancelPendingSave: vi.fn(),
  }),
}))

vi.mock('@/components/editors/ConflictBanner', () => ({
  ConflictBanner: () => null,
}))

vi.mock('@/lib/team/team-skill-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/team/team-skill-paths')>()
  return {
    ...actual,
    globalTeamKnowledgeShareDir: async () => '/sync/knowledge',
    globalTeamSyncShareRoot: async () => '/sync',
  }
})

vi.mock('@/components/viewers/UnsupportedFileViewer', () => ({
  default: () => <div>Unsupported</div>,
}))

vi.mock('@/components/viewers/PDFViewer', () => ({
  default: ({ filePath }: { filePath: string }) => (
    <div data-testid="pdf-viewer">{filePath}</div>
  ),
}))

import { getFileType, FileContentViewer, FileEditor } from '@/components/FileEditor'

describe('FileEditor', () => {
  it('getFileType classifies images correctly', () => {
    expect(getFileType('photo.png')).toBe('image')
    expect(getFileType('logo.svg')).toBe('image')
    expect(getFileType('pic.jpg')).toBe('image')
  })

  it('getFileType classifies text files as text', () => {
    expect(getFileType('main.ts')).toBe('text')
    expect(getFileType('readme.md')).toBe('text')
  })

  it('getFileType routes office, media and unknown-binary formats', () => {
    expect(getFileType('合同.docx')).toBe('docx')
    expect(getFileType('budget.XLSX')).toBe('sheet')
    expect(getFileType('deck.pptx')).toBe('pptx')
    expect(getFileType('notes.doc')).toBe('legacyDoc')
    expect(getFileType('deck.key')).toBe('quicklook')
    expect(getFileType('clip.mov')).toBe('video')
    expect(getFileType('memo.m4a')).toBe('audio')
    expect(getFileType('IMG_0001.HEIC')).toBe('image')
    expect(getFileType('movie.mkv')).toBe('binary')
  })

  it('getFileType classifies pdf files', () => {
    expect(getFileType('doc.pdf')).toBe('pdf')
    expect(getFileType('合同.PDF')).toBe('pdf')
  })

  it('FileContentViewer opens a pdf in the in-app viewer', async () => {
    render(
      <FileContentViewer
        selectedFile="/vault/team-sync/documents/合同.pdf"
        fileContent="data:application/pdf;base64,JVBERi0x"
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )

    expect((await screen.findByTestId('pdf-viewer')).textContent).toContain('合同.pdf')
  })

  it('FileContentViewer shows empty state when no file selected', () => {
    render(
      <FileContentViewer
        selectedFile={null}
        fileContent={null}
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Select a file from the explorer')).toBeDefined()
  })

  it('FileContentViewer shows unable-to-load when content is null but file selected', () => {
    render(
      <FileContentViewer
        selectedFile="/workspace/src/main.ts"
        fileContent={null}
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Unable to load file content')).toBeDefined()
  })

  it('FileContentViewer renders svg files in an iframe preview', () => {
    const svgDataUrl = 'data:image/svg+xml;base64,PHN2Zy8+'

    const { container } = render(
      <FileContentViewer
        selectedFile="/workspace/assets/logo.svg"
        fileContent={svgDataUrl}
        isLoadingFile={false}
        onClose={vi.fn()}
      />,
    )

    const iframe = container.querySelector('iframe[title="logo.svg"]')
    expect(iframe).toBeTruthy()
    expect(iframe?.getAttribute('src')).toBe(svgDataUrl)
  })

  it('shows a 资料库 markdown path relative to the sync root and keeps 已保存 in the header', async () => {
    render(
      <FileEditor
        content="# 对账口径"
        filename="对账口径.md"
        filePath="/sync/documents/会话结论/对账口径.md"
        onClose={() => {}}
      />,
    )
    const path = await screen.findByText('documents/会话结论/对账口径.md')
    expect(path.className).toContain('min-w-0')
    expect(path.className).toContain('truncate')
    const saved = await screen.findByText('Saved')
    expect(saved.className).toContain('shrink-0')
    expect(screen.queryByText('/sync/documents/会话结论/对账口径.md')).toBeNull()
  })

  it('does not render the history button for non-team files', () => {
    render(
      <FileEditor
        content=""
        filename="note.md"
        filePath="/workspace/note.md"
        onClose={() => {}}
      />,
    )
    expect(screen.queryByTitle(/查看历史|View history|历史/i)).toBeNull()
  })

  /**
   * Team content is exactly what sync carries: the `knowledge/` prefix. This
   * file arrives under the workspace `team-knowledge` symlink — the spelling
   * the workspace file panel produces — and maps to the same sync key as the
   * copy the Knowledge column opens by its real ~/.amuxd path.
   */
  it('renders the history button for team knowledge files and toggles history view', async () => {
    isTauriMock.mockReturnValue(true)
    render(
      <FileEditor
        content=""
        filename="note.md"
        filePath="/workspace/team-knowledge/note.md"
        onClose={() => {}}
      />,
    )
    const button = await screen.findByTitle(/查看历史|View history|历史/i)
    fireEvent.click(button)
    await waitFor(() =>
      expect(screen.getByText('该文件还没有提交历史')).toBeDefined(),
    )
    isTauriMock.mockReturnValue(false)
  })

  /**
   * `teamclu-team/` is a tree sync retired — nothing under it has versions. It
   * used to get the button anyway, which offered a history that could only ever
   * come back empty.
   */
  it('does not render the history button for retired teamclu-team content', () => {
    isTauriMock.mockReturnValue(true)
    render(
      <FileEditor
        content=""
        filename="note.md"
        filePath="/workspace/teamclu-team/skills/note.md"
        onClose={() => {}}
      />,
    )
    expect(screen.queryByTitle(/查看历史|View history|历史/i)).toBeNull()
    isTauriMock.mockReturnValue(false)
  })

  it('renders partner read-only banner, copy action, and hides history for _partner/ docs', async () => {
    isTauriMock.mockReturnValue(true)
    render(
      <FileEditor
        content="# Betly 客流口径"
        filename="metrics.md"
        filePath="/sync/knowledge/_partner/betly/guide/metrics.md"
        onClose={() => {}}
      />,
    )
    expect(await screen.findByTestId('partner-readonly-banner')).toBeDefined()
    expect(screen.getByTestId('file-editor-partner-readonly')).toBeDefined()
    expect(screen.getByRole('button', { name: /Copy to Team Knowledge/i })).toBeDefined()
    expect(screen.queryByTitle(/查看历史|View history|历史/i)).toBeNull()
    isTauriMock.mockReturnValue(false)
  })
})
