import { fetchDocuments } from '@/lib/daemon/daemon-local-client'

/**
 * Download one listed document, and say whether it is on disk afterwards.
 *
 * The daemon answers 200 for a pull that failed and counts only what it wrote,
 * so the count decides. Zero also covers a file that was already local when the
 * listing was read, hence the look at the disk.
 */
export async function materializeDocument(
  teamId: string,
  documentPath: string,
  absPath: string,
): Promise<boolean> {
  if ((await fetchDocuments(teamId, [documentPath])) > 0) return true
  try {
    const { exists } = await import('@tauri-apps/plugin-fs')
    return await exists(absPath)
  } catch {
    return false
  }
}
