import { describe, expect, it } from 'vitest'
import {
  getPreviewKind,
  imageMimeType,
  isBinaryFileError,
  previewReadFor,
  previewUsesQuickLook,
  fileExtension,
} from '../file-preview-kind'

describe('file preview routing', () => {
  it('reads each kind the way its viewer needs', () => {
    expect(previewReadFor(getPreviewKind('a.png'))).toBe('dataUrl')
    for (const name of [
      'a.pdf',
      'a.mp4',
      'a.mp3',
      'a.docx',
      'a.xlsx',
      'a.xls',
      'a.pptx',
      'a.ppt',
      'a.doc',
      'a.rtf',
      'a.odt',
      'a.odp',
    ]) {
      expect(previewReadFor(getPreviewKind(name))).toBe('asset')
    }
    expect(previewReadFor(getPreviewKind('a.key'))).toBe('none')
    expect(previewReadFor(getPreviewKind('a.zip'))).toBe('none')
    expect(previewReadFor(getPreviewKind('a.csv'))).toBe('text')
    expect(previewReadFor(getPreviewKind('Makefile'))).toBe('text')
  })

  it('classifies Office formats that used to be Quick Look only', () => {
    expect(getPreviewKind('deck.pptx')).toBe('pptx')
    expect(getPreviewKind('legacy.PPT')).toBe('ppt')
    expect(getPreviewKind('合同.doc')).toBe('legacyDoc')
    expect(getPreviewKind('notes.rtf')).toBe('rtf')
    expect(getPreviewKind('brief.odt')).toBe('odt')
    expect(getPreviewKind('slides.odp')).toBe('odp')
    expect(getPreviewKind('sheet.xls')).toBe('sheet')
    expect(getPreviewKind('report.docx')).toBe('docx')
  })

  it('keeps macOS Quick Look for Office formats and iWork files', () => {
    expect(previewUsesQuickLook('pptx', true)).toBe(true)
    expect(previewUsesQuickLook('legacyDoc', true)).toBe(true)
    expect(previewUsesQuickLook('ppt', true)).toBe(true)
    expect(previewUsesQuickLook('quicklook', true)).toBe(true)
    expect(previewUsesQuickLook('pptx', false)).toBe(false)
    expect(previewUsesQuickLook('legacyDoc', false)).toBe(false)
    expect(previewUsesQuickLook('quicklook', false)).toBe(true)
    expect(previewUsesQuickLook('docx', true)).toBe(false)
  })

  it('takes the extension from the file name, not a dotted directory', () => {
    expect(fileExtension('/w/v1.2/README')).toBe('')
    expect(fileExtension('C:\\w\\Report.PDF')).toBe('pdf')
    expect(fileExtension('.gitignore')).toBe('')
  })

  it('maps image MIME types for data URLs', () => {
    expect(imageMimeType('x.heic')).toBe('image/heic')
    expect(imageMimeType('x.jpg')).toBe('image/jpeg')
  })

  it('recognises the Rust binary-file error however it is wrapped', () => {
    expect(isBinaryFileError("BINARY_FILE: '/w/a' is a binary file")).toBe(true)
    expect(isBinaryFileError(new Error("BINARY_FILE: x"))).toBe(true)
    expect(isBinaryFileError('Failed to read text file')).toBe(false)
  })
})
