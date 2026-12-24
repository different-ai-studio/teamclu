/**
 * How a file is previewed, decided by extension — the one table the store
 * (what to read, and how) and the viewer (what to render) both consult, so the
 * two cannot disagree about a format.
 *
 * Anything not listed is treated as text. A file that turns out not to be text
 * (an extension nobody listed: heic in a .HEIC.bak, .key, .epub …) is caught
 * by the Rust read, which answers with `BINARY_FILE_ERROR_PREFIX`, and lands
 * on the "cannot preview" page instead of an editor showing the error.
 */
export type PreviewKind =
  | 'image'
  | 'pdf'
  | 'video'
  | 'audio'
  | 'docx'
  | 'sheet'
  | 'pptx'
  | 'ppt'
  | 'legacyDoc'
  | 'rtf'
  | 'odt'
  | 'odp'
  | 'quicklook'
  | 'binary'
  | 'text'

/**
 * How the store loads the content handed to the viewer:
 * - `dataUrl` — read through `read_workspace_binary_file`, base64 `data:` URL;
 * - `asset` — granted to the asset protocol for this one file, `asset:` URL;
 * - `none` — nothing is read, the viewer works from the path alone;
 * - `text` — read through `read_workspace_text_file`.
 */
export type PreviewRead = 'dataUrl' | 'asset' | 'none' | 'text'

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // WebKit (macOS) decodes these natively; WebView2 does not decode heic/tiff,
  // and the image viewer falls back to "cannot preview" when it fails to load.
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
}

// Only containers the webview can actually play. mkv/avi/wmv/flv are not, and
// stay on the "open with default app" page.
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus'])
const DOCX_EXTENSIONS = new Set(['docx'])
const SHEET_EXTENSIONS = new Set(['xlsx', 'xls', 'xlsm', 'ods'])
const PPTX_EXTENSIONS = new Set(['pptx'])
const PPT_EXTENSIONS = new Set(['ppt'])
const LEGACY_DOC_EXTENSIONS = new Set(['doc'])
const RTF_EXTENSIONS = new Set(['rtf'])
const ODT_EXTENSIONS = new Set(['odt'])
const ODP_EXTENSIONS = new Set(['odp'])
// Apple iWork files have no cross-platform renderer; macOS Quick Look does.
const QUICKLOOK_EXTENSIONS = new Set(['key', 'numbers', 'pages'])

/** Office kinds that macOS still opens with Quick Look, matching prior behaviour. */
export const MAC_QUICKLOOK_OFFICE_KINDS = new Set<PreviewKind>([
  'pptx',
  'ppt',
  'legacyDoc',
  'rtf',
  'odt',
  'odp',
])

/** Known binaries with no preview. Not read at all. */
export const UNSUPPORTED_BINARY_EXTENSIONS = new Set([
  // Archives
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'tgz', 'lz', 'lzma',
  // Executables & installers
  'exe', 'dmg', 'app', 'msi', 'deb', 'rpm', 'appimage',
  // Video / audio the webview cannot play
  'avi', 'wmv', 'flv', 'mkv', '3gp', 'wma',
  // Fonts
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  // Database
  'sqlite', 'db', 'mdb',
  // Compiled / object
  'o', 'so', 'dylib', 'dll', 'class', 'pyc', 'pyo', 'wasm',
  // Disk images & misc binary
  'bin', 'dat', 'iso', 'img',
  // Design / media
  'psd', 'ai', 'sketch', 'fig', 'xd',
])

export function fileExtension(filename: string): string {
  const name = filename.split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function getPreviewKind(filename: string): PreviewKind {
  const ext = fileExtension(filename)
  if (ext in IMAGE_MIME) return 'image'
  if (ext === 'pdf') return 'pdf'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (DOCX_EXTENSIONS.has(ext)) return 'docx'
  if (SHEET_EXTENSIONS.has(ext)) return 'sheet'
  if (PPTX_EXTENSIONS.has(ext)) return 'pptx'
  if (PPT_EXTENSIONS.has(ext)) return 'ppt'
  if (LEGACY_DOC_EXTENSIONS.has(ext)) return 'legacyDoc'
  if (RTF_EXTENSIONS.has(ext)) return 'rtf'
  if (ODT_EXTENSIONS.has(ext)) return 'odt'
  if (ODP_EXTENSIONS.has(ext)) return 'odp'
  if (QUICKLOOK_EXTENSIONS.has(ext)) return 'quicklook'
  if (UNSUPPORTED_BINARY_EXTENSIONS.has(ext)) return 'binary'
  return 'text'
}

export function previewReadFor(kind: PreviewKind): PreviewRead {
  switch (kind) {
    case 'image':
      return 'dataUrl'
    case 'pdf':
    case 'video':
    case 'audio':
    case 'docx':
    case 'sheet':
    case 'pptx':
    case 'ppt':
    case 'legacyDoc':
    case 'rtf':
    case 'odt':
    case 'odp':
      return 'asset'
    case 'quicklook':
    case 'binary':
      return 'none'
    case 'text':
      return 'text'
  }
}

/** macOS keeps Quick Look for Office formats that previously used it. */
export function previewUsesQuickLook(kind: PreviewKind, mac: boolean): boolean {
  if (kind === 'quicklook') return true
  return mac && MAC_QUICKLOOK_OFFICE_KINDS.has(kind)
}

export function imageMimeType(filename: string): string {
  return IMAGE_MIME[fileExtension(filename)] ?? 'application/octet-stream'
}

/** Must match `BINARY_FILE_ERROR_PREFIX` in `commands/workspace_files.rs`. */
export const BINARY_FILE_ERROR_PREFIX = 'BINARY_FILE:'

export function isBinaryFileError(error: unknown): boolean {
  return String(error).includes(BINARY_FILE_ERROR_PREFIX)
}

/** Prefix of the store's `fileContent` when a read failed. */
export const LOAD_ERROR_PREFIX = 'Error loading file:'
