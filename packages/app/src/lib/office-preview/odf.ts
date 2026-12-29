import { readZipEntries, zipText } from './zip'

export interface OdfPreview {
  pages: string[]
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function paragraphText(xml: string): string {
  return decodeXml(
    xml
      .replace(/<text:tab\b[^/]*\/>/g, '\t')
      .replace(/<text:line-break\b[^/]*\/>/g, '\n')
      .replace(/<text:s\b[^/]*\/>/g, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function collectParagraphs(xml: string): string[] {
  const parts: string[] = []
  const re = /<text:(?:p|h)\b[^>]*>([\s\S]*?)<\/text:(?:p|h)>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    const text = paragraphText(match[1])
    if (text) parts.push(text)
  }
  return parts
}

async function contentXml(buffer: ArrayBuffer): Promise<string> {
  const entries = await readZipEntries(buffer)
  const xml = zipText(entries, 'content.xml')
  if (!xml) throw new Error('OpenDocument package is missing content.xml')
  return xml
}

export async function extractOdtText(buffer: ArrayBuffer): Promise<string> {
  const xml = await contentXml(buffer)
  const paragraphs = collectParagraphs(xml)
  if (paragraphs.length === 0) throw new Error('OpenDocument text is empty')
  return paragraphs.join('\n\n')
}

export async function extractOdpPages(buffer: ArrayBuffer): Promise<OdfPreview> {
  const xml = await contentXml(buffer)
  const pages: string[] = []
  const re = /<draw:page\b[^>]*>([\s\S]*?)<\/draw:page>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) {
    const paragraphs = collectParagraphs(match[1])
    pages.push(paragraphs.join('\n'))
  }
  if (pages.length === 0) {
    const fallback = collectParagraphs(xml)
    if (fallback.length === 0) throw new Error('OpenDocument presentation is empty')
    pages.push(fallback.join('\n'))
  }
  return { pages }
}
