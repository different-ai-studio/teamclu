import { invoke } from '@tauri-apps/api/core'
import { capabilities } from '@/lib/config/platform'
import { useTeamModeStore } from '@/stores/team-mode'

export type DocumentExtractResult = {
  ok: boolean
  quality: string
  text: string
  markdown: string
  sourceSha256: string
  extractorName: string
  extractorVersion?: string
  locators?: string[]
  usedOcr: boolean
  cached: boolean
  degradedReason: string
}

export type ExtractDocumentInput = {
  teamId: string
  workspacePath: string
  absPath: string
  documentPath: string
  ocr?: boolean
  compilerModel?: string
}

export async function extractDocumentText(
  input: ExtractDocumentInput,
): Promise<DocumentExtractResult> {
  if (!capabilities.tauriInvoke) {
    return {
      ok: false,
      quality: 'unavailable',
      text: '',
      markdown: '',
      sourceSha256: '',
      extractorName: '',
      usedOcr: false,
      cached: false,
      degradedReason: 'unavailable',
    }
  }
  const compilerModel =
    input.compilerModel || useTeamModeStore.getState().teamModelConfig?.model || ''
  return invoke<DocumentExtractResult>('kb_extract_document', {
    request: {
      teamId: input.teamId,
      workspacePath: input.workspacePath,
      path: input.absPath,
      sourcePath: input.documentPath,
      ocr: input.ocr ?? true,
      compilerModel,
    },
  })
}
