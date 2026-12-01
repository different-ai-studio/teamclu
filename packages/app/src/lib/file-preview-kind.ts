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
// No JavaScript renderer is faithful for these; macOS Quick Look is.
const QUICKLOOK_EXTENSIONS = new Set([
  'pptx',
  'ppt',
  'doc',
  'rtf',
  'odt',
  'odp',
  'key',
  'numbers',
  'pages',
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
      return 'asset'
    case 'quicklook':
    case 'binary':
      return 'none'
    case 'text':
      return 'text'
  }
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
