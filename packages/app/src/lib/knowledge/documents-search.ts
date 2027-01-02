/** Helpers for 资料库 full-text search results. */

export function documentsSearchAbsPath(documentsRoot: string, syncKey: string): string | null {
  const key = syncKey.replace(/\\/g, '/')
  // By segment: `报告..pdf` is an ordinary name, `../` is not.
  if (!key.startsWith('documents/') || key.split('/').includes('..')) return null
  const rel = key.slice('documents/'.length)
  if (!rel) return null
  const separator = documentsRoot.includes('\\') ? '\\' : '/'
  return `${documentsRoot.replace(/[/\\]+$/, '')}${separator}${rel.replace(/\//g, separator)}`
}

export function highlightSnippet(snippet: string, query: string): Array<{ text: string; hit: boolean }> {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  if (!snippet || terms.length === 0) return [{ text: snippet, hit: false }]

  const lower = snippet.toLowerCase()
  const marks = new Array<boolean>(snippet.length).fill(false)
  for (const term of terms) {
    const needle = term.toLowerCase()
    let from = 0
    while (from < lower.length) {
      const at = lower.indexOf(needle, from)
      if (at < 0) break
      for (let i = at; i < at + needle.length && i < marks.length; i++) marks[i] = true
      from = at + Math.max(needle.length, 1)
    }
  }

  const parts: Array<{ text: string; hit: boolean }> = []
  let cursor = 0
  while (cursor < snippet.length) {
    const hit = marks[cursor]
    let end = cursor + 1
    while (end < snippet.length && marks[end] === hit) end++
    parts.push({ text: snippet.slice(cursor, end), hit })
    cursor = end
  }
  return parts
}
