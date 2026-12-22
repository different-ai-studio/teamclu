/**
 * Byte-level checks shared by the Office previewers. Encrypted OOXML files are
 * OLE compound documents rather than ZIP packages, so a `.pptx` that starts
 * with the OLE magic is treated as password-protected.
 */

export type OfficePreviewFailure = 'password' | 'corrupt' | 'empty' | 'unsupported'

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const ZIP_MAGIC = [0x50, 0x4b] // PK
const RTF_MAGIC = [0x7b, 0x5c, 0x72, 0x74, 0x66] // {\rtf

export function startsWithBytes(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false
  return magic.every((value, index) => bytes[index] === value)
}

export function isOleCompoundFile(bytes: Uint8Array): boolean {
  return startsWithBytes(bytes, OLE_MAGIC)
}

export function isZipPackage(bytes: Uint8Array): boolean {
  return startsWithBytes(bytes, ZIP_MAGIC)
}

export function isRtfDocument(bytes: Uint8Array): boolean {
  // UTF-8 BOM is occasionally prepended by Windows editors.
  const offset =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  return startsWithBytes(bytes.subarray(offset), RTF_MAGIC)
}

export function classifyOfficePreviewFailure(
  error: unknown,
  bytes?: Uint8Array,
  expected?: 'zip' | 'ole' | 'rtf',
): OfficePreviewFailure {
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (/password|encrypt|PASSWORD_|Encrypted \.doc/i.test(message)) return 'password'
  if (bytes && bytes.byteLength === 0) return 'empty'
  if (bytes && expected === 'zip' && isOleCompoundFile(bytes)) return 'password'
  if (bytes && expected === 'zip' && !isZipPackage(bytes)) return 'corrupt'
  if (bytes && expected === 'ole' && !isOleCompoundFile(bytes)) return 'corrupt'
  if (bytes && expected === 'rtf' && !isRtfDocument(bytes)) return 'corrupt'
  if (/empty|no slides|PPTX_FILE_EMPTY|PPTX_NO_SLIDES|nothing to display/i.test(message)) {
    return 'empty'
  }
  if (/invalid|corrupt|not a|missing|PPTX_INVALID|PPTX_PARSE|Compound File/i.test(message)) {
    return 'corrupt'
  }
  return 'unsupported'
}

export async function fetchPreviewBuffer(src: string): Promise<ArrayBuffer> {
  const response = await fetch(src)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.arrayBuffer()
}
