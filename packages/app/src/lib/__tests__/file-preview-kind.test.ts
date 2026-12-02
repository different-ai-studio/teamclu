import { describe, expect, it } from 'vitest'
import {
  getPreviewKind,
  imageMimeType,
  isBinaryFileError,
  previewReadFor,
  fileExtension,
} from '../file-preview-kind'

describe('file preview routing', () => {
  it('reads each kind the way its viewer needs', () => {
    expect(previewReadFor(getPreviewKind('a.png'))).toBe('dataUrl')
    for (const name of ['a.pdf', 'a.mp4', 'a.mp3', 'a.docx', 'a.xlsx']) {
      expect(previewReadFor(getPreviewKind(name))).toBe('asset')
    }
    expect(previewReadFor(getPreviewKind('a.key'))).toBe('none')
    expect(previewReadFor(getPreviewKind('a.zip'))).toBe('none')
    expect(previewReadFor(getPreviewKind('a.csv'))).toBe('text')
    expect(previewReadFor(getPreviewKind('Makefile'))).toBe('text')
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
