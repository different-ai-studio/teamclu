import i18n from '@/lib/i18n'
import {
  distillFromDocument,
  documentFileKind,
} from '@/lib/knowledge/document-knowledge-draft'
import { extractDocumentText } from '@/lib/knowledge/document-extract'
import { proposeKnowledgeCandidate } from '@/lib/knowledge/inbox-client'
import { materializeDocument } from '@/lib/knowledge/materialize-document'
import { distillDocumentWithTeamLlm } from '@/lib/knowledge/session-knowledge-llm'
import { openKnowledgeReview } from '@/lib/tabs/knowledge-tabs'
import { useKnowledgeInboxStore } from '@/stores/knowledge-inbox'

export type ProposeDocumentInput = {
  absPath: string
  /** Sync key, e.g. `documents/hr/合同.pdf`. */
  documentPath: string
  /** Listed in the manifest but not on this device — fetch first. */
  needsFetch?: boolean
  teamId?: string
  readText: (absPath: string) => Promise<string | undefined>
}

export type ProposeDocumentProgress = {
  stage: 'fetch' | 'extract' | 'ocr' | 'distill'
  documentPath: string
}

function fileNameOf(documentPath: string, absPath: string): string {
  const fromKey = documentPath.split('/').pop()
  if (fromKey) return fromKey
  return absPath.split(/[/\\]/).pop() || 'untitled'
}

export async function proposeDocumentToKnowledge(
  input: ProposeDocumentInput,
  onProgress?: (progress: ProposeDocumentProgress) => void,
): Promise<string> {
  if (input.needsFetch) {
    if (!input.teamId) {
      throw new Error('Cannot fetch this document without a current team')
    }
    onProgress?.({ stage: 'fetch', documentPath: input.documentPath })
    // Going on without the file would propose an empty draft.
    if (!(await materializeDocument(input.teamId, input.documentPath, input.absPath))) {
      throw new Error(
        i18n.t('fileExplorer.downloadFailedToast', 'Download failed — check your connection'),
      )
    }
  }

  const fileName = fileNameOf(input.documentPath, input.absPath)
  const kind = documentFileKind(fileName)
  let content: string | null = null
  let degradedReason = ''
  if (kind === 'extractable') {
    if (!input.teamId) {
      throw new Error('Cannot extract this document without a current team')
    }
    onProgress?.({ stage: 'extract', documentPath: input.documentPath })
    const extracted = await extractDocumentText({
      teamId: input.teamId,
      absPath: input.absPath,
      documentPath: input.documentPath,
      ocr: true,
    })
    if (extracted.usedOcr) {
      onProgress?.({ stage: 'ocr', documentPath: input.documentPath })
    }
    content = extracted.ok && extracted.text.trim() ? extracted.text : null
    degradedReason = extracted.degradedReason || extracted.quality
  } else if (kind !== 'binary') {
    const text = await input.readText(input.absPath)
    content = text ?? null
  }

  onProgress?.({ stage: 'distill', documentPath: input.documentPath })
  const heuristic = distillFromDocument({
    fileName,
    documentPath: input.documentPath,
    content,
    extractNote: content ? undefined : degradedReason,
  })
  const draft =
    content != null
      ? ((await distillDocumentWithTeamLlm({
          title: heuristic.title,
          text: content,
          documentPath: input.documentPath,
        })) ?? heuristic)
      : heuristic

  const candidate = await proposeKnowledgeCandidate({
    title: draft.title,
    content: draft.body,
    suggestedPath: draft.suggestedPath,
    source: 'document',
    documentPath: input.documentPath,
    summary: draft.summary,
    suggestions: draft.suggestions,
  })
  await useKnowledgeInboxStore.getState().load()
  openKnowledgeReview(candidate.id, candidate.title || draft.title)
  return candidate.id
}
