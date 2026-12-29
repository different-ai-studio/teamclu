import { beforeEach, describe, expect, it, vi } from 'vitest'

const invokeMock = vi.fn()
const isTauriMock = vi.fn(() => true)

vi.mock('@/lib/utils', () => ({
  isTauri: () => isTauriMock(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

vi.mock('@/stores/team-mode', () => ({
  useTeamModeStore: {
    getState: () => ({ teamModelConfig: { model: 'team-default' } }),
  },
}))

describe('extractDocumentText', () => {
  beforeEach(() => {
    vi.resetModules()
    invokeMock.mockReset()
    isTauriMock.mockReset()
    isTauriMock.mockReturnValue(true)
  })

  it('returns an unavailable stub outside the desktop app', async () => {
    isTauriMock.mockReturnValue(false)
    const { extractDocumentText } = await import('@/lib/knowledge/document-extract')
    await expect(
      extractDocumentText({
        teamId: 'team-1',
        workspacePath: '/vault',
        absPath: '/vault/documents/hr/合同.pdf',
        documentPath: 'documents/hr/合同.pdf',
      }),
    ).resolves.toMatchObject({
      ok: false,
      quality: 'unavailable',
      degradedReason: 'unavailable',
    })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('invokes kb_extract_document with OCR on by default and the team model', async () => {
    invokeMock.mockResolvedValue({
      ok: true,
      quality: 'accepted',
      text: '年假十五天',
      markdown: '',
      sourceSha256: 'abc',
      extractorName: 'pdf-text-v1',
      usedOcr: false,
      cached: false,
      degradedReason: '',
    })
    const { extractDocumentText } = await import('@/lib/knowledge/document-extract')
    await extractDocumentText({
      teamId: 'team-1',
      workspacePath: '/vault',
      absPath: '/vault/documents/hr/合同.pdf',
      documentPath: 'documents/hr/合同.pdf',
    })
    expect(invokeMock).toHaveBeenCalledWith('kb_extract_document', {
      request: {
        teamId: 'team-1',
        workspacePath: '/vault',
        path: '/vault/documents/hr/合同.pdf',
        sourcePath: 'documents/hr/合同.pdf',
        ocr: true,
        compilerModel: 'team-default',
      },
    })
  })

  it('lets the caller turn OCR off and pin a compiler model', async () => {
    invokeMock.mockResolvedValue({ ok: true })
    const { extractDocumentText } = await import('@/lib/knowledge/document-extract')
    await extractDocumentText({
      teamId: 'team-1',
      workspacePath: '/vault',
      absPath: '/vault/documents/hr/合同.pdf',
      documentPath: 'documents/hr/合同.pdf',
      ocr: false,
      compilerModel: 'pinned',
    })
    expect(invokeMock.mock.calls[0][1].request).toMatchObject({
      ocr: false,
      compilerModel: 'pinned',
    })
  })
})
