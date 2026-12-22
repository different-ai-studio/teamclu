import { describe, expect, it } from 'vitest'
import {
  classifyOfficePreviewFailure,
  isOleCompoundFile,
  isRtfDocument,
  isZipPackage,
} from '../detect'
import { extractOdpPages, extractOdtText } from '../odf'
import { extractPptxSlideTexts } from '../pptx-text'
import { extractRtfText } from '../rtf'
import { readZipEntries } from '../zip'
import { buildStoredZip } from './zip-fixture'

const OLE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
const ZIP = Uint8Array.from([0x50, 0x4b, 0x03, 0x04])
const RTF = new TextEncoder().encode('{\\rtf1\\ansi Hello}')

describe('office preview detection', () => {
  it('recognises ZIP, OLE and RTF containers', () => {
    expect(isZipPackage(ZIP)).toBe(true)
    expect(isOleCompoundFile(OLE)).toBe(true)
    expect(isRtfDocument(RTF)).toBe(true)
    expect(isZipPackage(OLE)).toBe(false)
  })

  it('treats an OLE-wrapped pptx as password-protected', () => {
    expect(classifyOfficePreviewFailure(new Error('Invalid ZIP'), OLE, 'zip')).toBe('password')
  })

  it('classifies parser password errors', () => {
    expect(
      classifyOfficePreviewFailure(new Error('Encrypted .doc files are not supported yet')),
    ).toBe('password')
    expect(classifyOfficePreviewFailure(new Error('PASSWORD_INVALID'))).toBe('password')
  })

  it('classifies corrupt and empty files', () => {
    expect(classifyOfficePreviewFailure(new Error('Invalid ZIP package'), new Uint8Array([1, 2, 3]), 'zip')).toBe(
      'corrupt',
    )
    expect(classifyOfficePreviewFailure(new Error('truncated'), new Uint8Array(), 'zip')).toBe('empty')
    expect(classifyOfficePreviewFailure(new Error('PPTX package has no slides'))).toBe('empty')
  })
})

describe('office preview extractors', () => {
  it('reads stored ZIP entries used by OOXML and OpenDocument', async () => {
    const zip = buildStoredZip({ 'hello.txt': '你好', 'ppt/slides/slide1.xml': '<a:t>Hi</a:t>' })
    const entries = await readZipEntries(zip)
    expect(new TextDecoder().decode(entries.get('hello.txt'))).toBe('你好')
  })

  it('extracts slide text from a minimal PPTX package', async () => {
    const zip = buildStoredZip({
      '[Content_Types].xml': '<Types/>',
      'ppt/slides/slide1.xml': '<p:sld><a:t>封面</a:t><a:t>TeamClu</a:t></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:t>第二页</a:t></p:sld>',
    })
    await expect(extractPptxSlideTexts(zip)).resolves.toEqual(['封面\nTeamClu', '第二页'])
  })

  it('extracts RTF body text and skips font tables', () => {
    const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}\pard Hello\par 世界\'a1}`
    expect(extractRtfText(rtf)).toContain('Hello')
    expect(extractRtfText(rtf)).toContain('世界')
    expect(extractRtfText(rtf)).not.toContain('Arial')
  })

  it('rejects a non-RTF payload', () => {
    expect(() => extractRtfText('not rtf')).toThrow(/RTF/)
  })

  it('extracts ODT paragraphs and ODP pages', async () => {
    const odt = buildStoredZip({
      'content.xml':
        '<office:document-content><text:h>标题</text:h><text:p>正文一段</text:p></office:document-content>',
    })
    await expect(extractOdtText(odt)).resolves.toBe('标题\n\n正文一段')

    const odp = buildStoredZip({
      'content.xml':
        '<office:document-content><draw:page><text:p>第一页</text:p></draw:page><draw:page><text:p>第二页</text:p></draw:page></office:document-content>',
    })
    await expect(extractOdpPages(odp)).resolves.toEqual({ pages: ['第一页', '第二页'] })
  })
})
