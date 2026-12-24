import { readZipEntries, zipText } from './zip'

/** Fallback text extract when the visual PPTX renderer cannot paint a deck. */
export async function extractPptxSlideTexts(buffer: ArrayBuffer): Promise<string[]> {
  const entries = await readZipEntries(buffer)
  const slides = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? 0)
      const nb = Number(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? 0)
      return na - nb
    })
  if (slides.length === 0) throw new Error('PPTX package has no slides')
  return slides.map((path) => {
    const xml = zipText(entries, path) ?? ''
    const texts = [...xml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map((m) =>
      m[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .trim(),
    )
    return texts.filter(Boolean).join('\n')
  })
}
