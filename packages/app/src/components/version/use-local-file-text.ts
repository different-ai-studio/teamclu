import { useEffect, useState } from 'react'

/**
 * A file on this disk as text, to compare a stored version against.
 *
 * `undefined` while it is being read, null when it cannot be: missing, or not
 * text. Bump `revision` to read it again after something rewrote it.
 */
export function useLocalFileText(path: string | null, revision = 0): string | null | undefined {
  const [text, setText] = useState<string | null | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setText(undefined)
    void (async () => {
      let next: string | null = null
      try {
        if (path) {
          const { readTextFile } = await import('@tauri-apps/plugin-fs')
          next = await readTextFile(path)
        }
      } catch {
        next = null
      }
      if (!cancelled) setText(next)
    })()
    return () => {
      cancelled = true
    }
  }, [path, revision])

  return text
}
