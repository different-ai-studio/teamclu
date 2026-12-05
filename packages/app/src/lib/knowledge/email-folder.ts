import { basenameOf, joinPathLike, normalizePathForCompare } from '@/lib/fs-path'

/**
 * Add a mailbox as one folder of messages in 资料库.
 *
 * The same reader runs on macOS, Windows, and Linux. Only the folder the
 * picker opens first is platform-specific (Mail.app, Outlook's export folder,
 * Thunderbird). A folder of messages becomes one library folder — never a
 * scatter of files at the library root.
 *
 * Outlook's database files (`.pst` / `.ost`) are not a folder of messages.
 * Those come back as `pst-only` so the caller can say to export the mailbox
 * folder as `.msg` and add that folder. `.msg`, `.eml`, Apple Mail `.emlx` /
 * `.mbox`, Thunderbird mbox, and Maildir are read here.
 */

export type DesktopOs = 'macos' | 'windows' | 'linux'

export function currentDesktopOs(nav?: {
  platform?: string
  userAgent?: string
  userAgentData?: { platform?: string }
}): DesktopOs {
  const source = nav ?? readNavigatorOs()
  const uaPlatform = source.userAgentData?.platform
  const platforms = [uaPlatform, source.platform]
    .filter((p): p is string => !!p)
    .map((p) => p.toLowerCase())
  if (platforms.some((p) => p.startsWith('win'))) return 'windows'
  if (platforms.some((p) => p.startsWith('mac'))) return 'macos'
  const ua = (source.userAgent ?? '').toLowerCase()
  if (ua.includes('windows')) return 'windows'
  if (ua.includes('macintosh') || ua.includes('mac os')) return 'macos'
  return 'linux'
}

function readNavigatorOs(): {
  platform?: string
  userAgent?: string
  userAgentData?: { platform?: string }
} {
  if (typeof navigator === 'undefined') return {}
  const withData = navigator as Navigator & { userAgentData?: { platform?: string } }
  return {
    platform: navigator.platform,
    userAgent: navigator.userAgent,
    userAgentData: withData.userAgentData,
  }
}

/**
 * Where the email-folder picker starts. A hint, not a requirement: the user
 * can choose any folder, and the reader does not care which OS it came from.
 */
export function emailMailboxDefaultDir(os: DesktopOs, home: string): string {
  const segments =
    os === 'macos'
      ? ['Library', 'Mail']
      : os === 'windows'
        ? ['Documents', 'Outlook Files']
        : ['.thunderbird']
  return segments.reduce((parent, child) => joinPathLike(parent, child), home.replace(/[/\\]+$/, ''))
}

export interface MailDirEntry {
  name: string
  isDirectory: boolean
}

/** Enough of a filesystem for the reader and for an in-memory test double. */
export interface MailFs {
  list(dir: string): Promise<MailDirEntry[]>
  read(path: string): Promise<Uint8Array>
  mkdir(path: string): Promise<void>
  write(path: string, data: Uint8Array): Promise<void>
}

export type EmailFolderImportResult =
  | { ok: true; folderName: string; messageCount: number }
  | { ok: false; reason: 'not-mail' | 'pst-only' | 'empty' }

interface Collected {
  /** Path under the new library folder, `/`-separated. */
  rel: string
  bytes: Uint8Array
}

export async function importEmailFolder(
  fs: MailFs,
  sourceDir: string,
  targetParent: string,
  /**
   * Folder names that exist for the team but not on this disk. The new mail
   * folder must not take one, or its messages would be written onto paths the
   * teammate already owns.
   */
  reservedFolderNames?: ReadonlySet<string>,
): Promise<EmailFolderImportResult> {
  const picked = basenameOf(sourceDir)
  const stripped = stripMailDirSuffix(picked)
  const top = sanitizeSegment(stripped ?? picked, 'Mail')
  const collected: Collected[] = []
  const used = new Set<string>()
  let sawPst = false
  let recognized = false
  const seenDirs = new Set<string>()

  const add = (relUnderTop: string, bytes: Uint8Array) => {
    if (bytes.length === 0) return
    const rel = allocate(used, relUnderTop)
    collected.push({ rel, bytes })
  }

  const walk = async (dir: string, destRel: string, flattenMboxFile: boolean) => {
    const dirKey = normalizePathForCompare(dir)
    if (seenDirs.has(dirKey)) return
    seenDirs.add(dirKey)

    let entries: MailDirEntry[]
    try {
      entries = await fs.list(dir)
    } catch {
      return
    }
    const maildir = entries.some(
      (e) => e.isDirectory && (e.name === 'cur' || e.name === 'new'),
    )

    for (const entry of entries) {
      if (!entry.name || isMailNoise(entry.name)) continue
      const child = joinPathLike(dir, entry.name)

      if (entry.isDirectory) {
        if (maildir && (entry.name === 'cur' || entry.name === 'new')) {
          recognized = true
          await collectLooseMessages(fs, child, destRel, add)
          continue
        }
        if (maildir && entry.name === 'tmp') continue

        const suffix = stripMailDirSuffix(entry.name)
        if (suffix !== null) {
          recognized = true
          const nextFlatten = entry.name.toLowerCase().endsWith('.mbox')
          await walk(child, joinRel(destRel, folderLabel(suffix)), nextFlatten)
          continue
        }
        if (flattenMboxFile && isMboxContainerDir(entry.name)) {
          await walk(child, destRel, true)
          continue
        }
        await walk(child, joinRel(destRel, folderLabel(entry.name)), flattenMboxFile)
        continue
      }

      // Dot files are indexes and metadata. Dot directories (Maildir++) are folders.
      if (entry.name.startsWith('.')) continue

      if (isOutlookStore(entry.name)) {
        sawPst = true
        continue
      }

      const lower = entry.name.toLowerCase()
      if (lower.endsWith('.eml') || lower.endsWith('.msg')) {
        recognized = true
        const bytes = await readOrNull(fs, child)
        if (!bytes) continue
        const name = lower.endsWith('.msg')
          ? ensureExt(sanitizeSegment(entry.name, 'message.msg'), '.msg')
          : ensureExt(sanitizeSegment(stripExt(entry.name, '.eml'), 'message'), '.eml')
        add(joinRel(destRel, name), bytes)
        continue
      }
      if (lower.endsWith('.emlx')) {
        recognized = true
        const raw = await readOrNull(fs, child)
        const rfc = raw ? emlxToRfc822(raw) : null
        if (!rfc) continue
        const name = ensureExt(sanitizeSegment(stripExt(entry.name, '.emlx'), 'message'), '.eml')
        add(joinRel(destRel, name), rfc)
        continue
      }
      if (!looksLikeMboxName(entry.name)) continue
      const bytes = await readOrNull(fs, child)
      if (!bytes || !looksLikeMboxBytes(bytes)) continue
      recognized = true
      const parts = splitMbox(bytes)
      const flatten = flattenMboxFile && entry.name === 'mbox'
      const base = flatten
        ? destRel
        : joinRel(destRel, folderLabel(entry.name === 'mbox' ? 'messages' : entry.name))
      parts.forEach((part, index) => {
        add(joinRel(base, messageFileName(index + 1, subjectOfRfc822(part))), part)
      })
    }
  }

  await walk(sourceDir, '', stripped !== null && picked.toLowerCase().endsWith('.mbox'))

  if (collected.length === 0) {
    if (sawPst) return { ok: false, reason: 'pst-only' }
    if (recognized) return { ok: false, reason: 'empty' }
    return { ok: false, reason: 'not-mail' }
  }

  const folderName = await unusedFolderName(fs, targetParent, top, reservedFolderNames)
  for (const file of collected) {
    const abs = file.rel.split('/').reduce((parent, part) => joinPathLike(parent, part), joinPathLike(targetParent, folderName))
    const parent = abs.slice(0, Math.max(abs.lastIndexOf('/'), abs.lastIndexOf('\\')))
    if (parent) await fs.mkdir(parent)
    await fs.write(abs, file.bytes)
  }
  return { ok: true, folderName, messageCount: collected.length }
}

/** Tauri-backed import. Grants nothing; the caller scopes the picked folder. */
export async function importEmailFolderFromDisk(
  sourceDir: string,
  targetParent: string,
  reservedFolderNames?: ReadonlySet<string>,
): Promise<EmailFolderImportResult> {
  const { mkdir, readDir, readFile, writeFile } = await import('@tauri-apps/plugin-fs')
  const fs: MailFs = {
    async list(dir) {
      const entries = await readDir(dir)
      return entries
        .filter((entry) => !!entry.name)
        .map((entry) => ({ name: entry.name as string, isDirectory: !!entry.isDirectory }))
    },
    read: (path) => readFile(path),
    async mkdir(path) {
      await mkdir(path, { recursive: true })
    },
    write: (path, data) => writeFile(path, data),
  }
  return importEmailFolder(fs, sourceDir, targetParent, reservedFolderNames)
}

/** Apple Mail `.emlx`: a byte count, that many RFC822 bytes, then a plist. */
export function emlxToRfc822(bytes: Uint8Array): Uint8Array | null {
  let i = 0
  while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++
  const countStr = ascii(bytes.subarray(0, i)).trim()
  if (!/^\d+$/.test(countStr)) return null
  const count = Number(countStr)
  if (!Number.isFinite(count) || count < 0) return null
  if (bytes[i] === 0x0d) i++
  if (bytes[i] === 0x0a) i++
  if (i + count > bytes.length) return null
  // A copy: a subarray view still points at the plist, and callers compare bytes.
  return bytes.slice(i, i + count)
}

/** Unix mbox: messages divided by lines that start with `From `. */
export function splitMbox(bytes: Uint8Array): Uint8Array[] {
  const starts: number[] = []
  if (isFromLine(bytes, 0)) starts.push(0)
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a && isFromLine(bytes, i + 1)) starts.push(i + 1)
  }
  const messages: Uint8Array[] = []
  for (let s = 0; s < starts.length; s++) {
    const contentStart = endOfLine(bytes, starts[s])
    const contentEnd = s + 1 < starts.length ? starts[s + 1] : bytes.length
    if (contentEnd > contentStart) messages.push(bytes.subarray(contentStart, contentEnd))
  }
  return messages
}

export function subjectOfRfc822(bytes: Uint8Array): string | null {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 8192)))
  const lines = head.split(/\r?\n/)
  let subject: string | null = null
  for (const line of lines) {
    if (line === '') break
    if (subject !== null && /^[ \t]/.test(line)) {
      subject += ` ${line.trim()}`
      continue
    }
    if (subject !== null) break
    const match = /^Subject:\s*(.*)$/i.exec(line)
    if (match) subject = match[1]
  }
  if (subject === null) return null
  const decoded = decodeEncodedWords(subject).replace(/\s+/g, ' ').trim()
  return decoded || null
}

export function looksLikeMboxBytes(bytes: Uint8Array): boolean {
  let i = 0
  while (i < bytes.length && (bytes[i] === 0x0a || bytes[i] === 0x0d || bytes[i] === 0x20)) i++
  if (!isFromLine(bytes, i)) return false
  const after = endOfLine(bytes, i)
  const window = bytes.subarray(after, Math.min(bytes.length, after + 400))
  return window.includes(0x3a)
}

function looksLikeMboxName(name: string): boolean {
  if (name.startsWith('.')) return false
  if (name === 'mbox' || name.toLowerCase().endsWith('.mbox')) return true
  // Thunderbird stores a folder as one extensionless file.
  return !name.includes('.')
}

async function collectLooseMessages(
  fs: MailFs,
  dir: string,
  destRel: string,
  add: (rel: string, bytes: Uint8Array) => void,
) {
  let entries: MailDirEntry[]
  try {
    entries = await fs.list(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isDirectory || !entry.name || entry.name.startsWith('.')) continue
    const bytes = await readOrNull(fs, joinPathLike(dir, entry.name))
    if (!bytes) continue
    const base = sanitizeSegment(stripExt(entry.name, '.eml'), 'message')
    add(joinRel(destRel, ensureExt(base, '.eml')), bytes)
  }
}

async function readOrNull(fs: MailFs, path: string): Promise<Uint8Array | null> {
  try {
    return await fs.read(path)
  } catch {
    return null
  }
}

async function unusedFolderName(
  fs: MailFs,
  parent: string,
  name: string,
  reserved?: ReadonlySet<string>,
): Promise<string> {
  let entries: MailDirEntry[]
  try {
    entries = await fs.list(parent)
  } catch {
    entries = []
  }
  const taken = new Set(entries.map((entry) => entry.name.toLowerCase()))
  for (const reservedName of reserved ?? []) taken.add(reservedName.toLowerCase())
  if (!taken.has(name.toLowerCase())) return name
  const first = `${name} copy`
  if (!taken.has(first.toLowerCase())) return first
  let n = 2
  while (taken.has(`${name} copy ${n}`.toLowerCase())) n++
  return `${name} copy ${n}`
}

/** A leading dot is Maildir++ (` .Sent`), not a hidden file we should keep. */
function folderLabel(name: string): string {
  return sanitizeSegment(name.replace(/^\./, ''), 'folder')
}

function stripMailDirSuffix(name: string): string | null {
  if (name.toLowerCase().endsWith('.mbox')) return name.slice(0, -5)
  if (name.toLowerCase().endsWith('.sbd')) return name.slice(0, -4)
  return null
}

function isMboxContainerDir(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === 'messages' || lower === 'data' || lower === 'attachments') return true
  if (/^\d+$/.test(name)) return true
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)
}

function isMailNoise(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === '.ds_store' || lower === 'thumbs.db' || lower === 'desktop.ini') return true
  if (lower.endsWith('.plist') || lower.endsWith('.msf') || lower.endsWith('.toc')) return true
  if (lower.endsWith('.sqlite') || lower.endsWith('.sqlite-wal') || lower.endsWith('.sqlite-shm')) return true
  if (lower === 'envelope index' || lower.startsWith('envelope index')) return true
  return false
}

function isOutlookStore(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.pst') || lower.endsWith('.ost')
}

function sanitizeSegment(name: string, fallback: string): string {
  let cleaned = ''
  for (const ch of name) {
    const code = ch.charCodeAt(0)
    cleaned += code < 0x20 || '<>:"/\\|?*'.includes(ch) ? ' ' : ch
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '')
  if (!cleaned) return fallback
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(cleaned)) return fallback
  const cut = cleaned.length > 80 ? cleaned.slice(0, 80).replace(/[. ]+$/g, '') : cleaned
  return cut || fallback
}

function messageFileName(index: number, subject: string | null): string {
  const n = String(index).padStart(3, '0')
  const slug = subject ? sanitizeSegment(subject, '') : ''
  return slug ? `${n}-${slug}.eml` : `${n}.eml`
}

function allocate(used: Set<string>, rel: string): string {
  const parts = rel.split('/').filter(Boolean)
  const file = parts.pop() ?? 'message.eml'
  const dir = parts.join('/')
  const ext = file.includes('.') ? `.${file.split('.').pop()}` : ''
  const base = ext ? file.slice(0, -ext.length) : file
  let candidate = file
  let n = 2
  const keyOf = (name: string) => `${dir}/${name}`.toLowerCase()
  while (used.has(keyOf(candidate))) {
    candidate = `${base}-${n}${ext}`
    n++
  }
  used.add(keyOf(candidate))
  return dir ? `${dir}/${candidate}` : candidate
}

function joinRel(dir: string, name: string): string {
  return [dir, name].filter(Boolean).join('/')
}

function stripExt(name: string, ext: string): string {
  return name.toLowerCase().endsWith(ext) ? name.slice(0, -ext.length) : name
}

function ensureExt(name: string, ext: string): string {
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`
}

function isFromLine(bytes: Uint8Array, pos: number): boolean {
  return (
    pos + 5 <= bytes.length &&
    bytes[pos] === 0x46 &&
    bytes[pos + 1] === 0x72 &&
    bytes[pos + 2] === 0x6f &&
    bytes[pos + 3] === 0x6d &&
    bytes[pos + 4] === 0x20
  )
}

function endOfLine(bytes: Uint8Array, pos: number): number {
  let i = pos
  while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++
  if (bytes[i] === 0x0d) i++
  if (bytes[i] === 0x0a) i++
  return i
}

function ascii(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += String.fromCharCode(b)
  return out
}

function decodeEncodedWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, enc: string, data: string) => {
    try {
      const bytes = enc.toUpperCase() === 'B' ? bytesFromBase64(data) : bytesFromQ(data)
      const label = charset.toLowerCase() === 'utf8' ? 'utf-8' : charset
      return new TextDecoder(label).decode(bytes)
    } catch {
      return data
    }
  })
}

function bytesFromBase64(data: string): Uint8Array {
  const bin = atob(data.replace(/\s/g, ''))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesFromQ(data: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < data.length; i++) {
    if (data[i] === '_') {
      bytes.push(0x20)
      continue
    }
    if (data[i] === '=' && i + 2 < data.length && /^[0-9A-Fa-f]{2}$/.test(data.slice(i + 1, i + 3))) {
      bytes.push(parseInt(data.slice(i + 1, i + 3), 16))
      i += 2
      continue
    }
    bytes.push(data.charCodeAt(i) & 0xff)
  }
  return Uint8Array.from(bytes)
}
