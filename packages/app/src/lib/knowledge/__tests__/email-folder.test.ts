import { describe, expect, it } from 'vitest'
import { normalizePathForCompare } from '@/lib/fs-path'
import {
  currentDesktopOs,
  emailMailboxDefaultDir,
  emlxToRfc822,
  importEmailFolder,
  looksLikeMboxBytes,
  splitMbox,
  subjectOfRfc822,
  type MailDirEntry,
  type MailFs,
} from '../email-folder'

const enc = new TextEncoder()

function bytes(text: string): Uint8Array {
  return enc.encode(text)
}

function eml(subject: string, body = 'body'): Uint8Array {
  return bytes(`Subject: ${subject}\r\n\r\n${body}`)
}

function emlx(rfc822: Uint8Array): Uint8Array {
  const header = bytes(`${rfc822.length}\n`)
  const plist = bytes('<?xml version="1.0"?><plist><string>meta</string></plist>')
  const out = new Uint8Array(header.length + rfc822.length + plist.length)
  out.set(header, 0)
  out.set(rfc822, header.length)
  out.set(plist, header.length + rfc822.length)
  return out
}

interface Mem {
  files: Map<string, Uint8Array>
  written: string[]
}

function memFs(initial: Record<string, Uint8Array>): { fs: MailFs; mem: Mem } {
  const mem: Mem = { files: new Map(), written: [] }
  for (const [path, data] of Object.entries(initial)) {
    mem.files.set(normalizePathForCompare(path), data)
  }
  const fs: MailFs = {
    async list(dir: string): Promise<MailDirEntry[]> {
      const prefix = normalizePathForCompare(dir)
      const children = new Map<string, boolean>()
      for (const path of mem.files.keys()) {
        if (path === prefix || !path.startsWith(`${prefix}/`)) continue
        const rest = path.slice(prefix.length + 1)
        const [name, ...more] = rest.split('/')
        const isDirectory = more.length > 0
        if (!children.has(name)) children.set(name, isDirectory)
        else if (isDirectory) children.set(name, true)
      }
      return [...children.entries()].map(([name, isDirectory]) => ({ name, isDirectory }))
    },
    async read(path: string) {
      const data = mem.files.get(normalizePathForCompare(path))
      if (!data) throw new Error(`missing ${path}`)
      return data
    },
    async mkdir() {},
    async write(path: string, data: Uint8Array) {
      mem.written.push(path)
      mem.files.set(normalizePathForCompare(path), data)
    },
  }
  return { fs, mem }
}

function relWritten(mem: Mem, parent: string): string[] {
  const root = normalizePathForCompare(parent)
  return mem.written
    .map((path) => normalizePathForCompare(path))
    .filter((path) => path.startsWith(`${root}/`))
    .map((path) => path.slice(root.length + 1))
    .sort()
}

describe('email folder picker defaults', () => {
  it.each([
    ['macos', '/Users/me', '/Users/me/Library/Mail'],
    ['windows', 'C:\\Users\\me', 'C:\\Users\\me\\Documents\\Outlook Files'],
    ['linux', '/home/me', '/home/me/.thunderbird'],
  ] as const)('starts in the mailbox folder on %s', (os, home, expected) => {
    expect(emailMailboxDefaultDir(os, home)).toBe(expected)
  })

  it.each([
    ['macos', { platform: 'MacIntel' }],
    ['macos', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }],
    ['windows', { platform: 'Win32' }],
    ['windows', { userAgentData: { platform: 'Windows' } }],
    ['windows', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }],
    ['linux', { platform: 'Linux x86_64' }],
    ['linux', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }],
    ['linux', {}],
  ] as const)('reads %s from the navigator signals', (os, signals) => {
    expect(currentDesktopOs(signals)).toBe(os)
  })
})

describe('mailbox parsers', () => {
  it('strips the Apple Mail byte count and the trailing plist', () => {
    const rfc = eml('Hello')
    const out = emlxToRfc822(emlx(rfc))
    expect(out).not.toBeNull()
    expect(Array.from(out!)).toEqual(Array.from(rfc))
    expect(subjectOfRfc822(out!)).toBe('Hello')
  })

  it('splits an mbox and decodes an encoded subject', () => {
    const raw = bytes(
      [
        'From a@ex.com Mon Nov 30 00:00:00 2026',
        'Subject: Hello',
        '',
        'first',
        'From b@ex.com Mon Nov 30 00:00:01 2026',
        'Subject: =?UTF-8?B?5L2g5aW9?=',
        '',
        'second',
        '',
      ].join('\n'),
    )
    expect(looksLikeMboxBytes(raw)).toBe(true)
    const parts = splitMbox(raw)
    expect(parts).toHaveLength(2)
    expect(subjectOfRfc822(parts[0])).toBe('Hello')
    expect(subjectOfRfc822(parts[1])).toBe('你好')
  })
})

describe('importEmailFolder', () => {
  it('does not take a folder name the team already has when that folder is not on disk', async () => {
    const { fs, mem } = memFs({
      '/mail/receipts/a.eml': eml('Alpha'),
    })
    const result = await importEmailFolder(
      fs,
      '/mail/receipts',
      '/library/documents',
      new Set(['receipts']),
    )
    expect(result).toMatchObject({ ok: true, folderName: 'receipts copy' })
    const written = relWritten(mem, '/library/documents')
    expect(written.some((path) => path.startsWith('receipts/'))).toBe(false)
    expect(written).toContain('receipts copy/a.eml')
  })

  it('adds a folder of .eml files as one folder, not loose files', async () => {
    const { fs, mem } = memFs({
      '/mail/receipts/a.eml': eml('Alpha'),
      '/mail/receipts/2024/b.eml': eml('Beta'),
    })
    const result = await importEmailFolder(fs, '/mail/receipts', '/library/documents')
    expect(result).toEqual({ ok: true, folderName: 'receipts', messageCount: 2 })
    expect(relWritten(mem, '/library/documents')).toEqual([
      'receipts/2024/b.eml',
      'receipts/a.eml',
    ])
  })

  it('imports an Apple Mail .mbox package as one folder of .eml files', async () => {
    const { fs, mem } = memFs({
      '/Mail/V10/acct/INBOX.mbox/Info.plist': bytes('plist'),
      '/Mail/V10/acct/INBOX.mbox/4f1c2d3e-aaaa-4bbb-8ccc-1234567890ab/Data/0/Messages/1.emlx': emlx(eml('From Mail')),
      '/Mail/V10/acct/Sent.mbox/Messages/2.emlx': emlx(eml('Sent one')),
    })
    const result = await importEmailFolder(fs, '/Mail/V10/acct', '/library/documents')
    expect(result).toMatchObject({ ok: true, folderName: 'acct', messageCount: 2 })
    const written = relWritten(mem, '/library/documents')
    expect(written).toEqual(['acct/INBOX/1.eml', 'acct/Sent/2.eml'])
    const inbox = mem.files.get('/library/documents/acct/INBOX/1.eml')
    expect(subjectOfRfc822(inbox!)).toBe('From Mail')
  })

  it('imports a Thunderbird mbox tree, skipping indexes, on a Windows target path', async () => {
    const mbox = [
      'From a@ex.com Mon Nov 30 00:00:00 2026',
      'Subject: Hello',
      '',
      'first',
      'From b@ex.com Mon Nov 30 00:00:01 2026',
      'Subject: =?UTF-8?B?5L2g5aW9?=',
      '',
      'second',
      '',
    ].join('\n')
    const { fs, mem } = memFs({
      '/home/me/.thunderbird/p/ImapMail/imap.example.com/INBOX': bytes(mbox),
      '/home/me/.thunderbird/p/ImapMail/imap.example.com/INBOX.msf': bytes('index'),
      '/home/me/.thunderbird/p/ImapMail/imap.example.com/Archive.sbd/2024': bytes(
        ['From c@ex.com Mon Nov 30 00:00:02 2026', 'Subject: Old', '', 'third', ''].join('\n'),
      ),
    })
    const result = await importEmailFolder(
      fs,
      '/home/me/.thunderbird/p/ImapMail/imap.example.com',
      'C:\\Users\\me\\.amuxd\\teams\\t\\shared\\team-sync\\documents',
    )
    expect(result).toMatchObject({ ok: true, messageCount: 3 })
    expect(mem.written.every((path) => path.includes('\\'))).toBe(true)
    expect(relWritten(mem, 'C:\\Users\\me\\.amuxd\\teams\\t\\shared\\team-sync\\documents')).toEqual([
      'imap.example.com/Archive/2024/001-Old.eml',
      'imap.example.com/INBOX/001-Hello.eml',
      'imap.example.com/INBOX/002-你好.eml',
    ])
  })

  it('imports a Maildir, including a dot subfolder, and drops tmp', async () => {
    const { fs, mem } = memFs({
      '/home/me/Mail/INBOX/cur/123:2,S': eml('Unread'),
      '/home/me/Mail/INBOX/tmp/draft': eml('Ignore me'),
      '/home/me/Mail/INBOX/.Sent/cur/9': eml('Sent'),
    })
    const result = await importEmailFolder(fs, '/home/me/Mail/INBOX', '/library/documents')
    expect(result).toMatchObject({ ok: true, folderName: 'INBOX', messageCount: 2 })
    const written = relWritten(mem, '/library/documents')
    expect(written.some((path) => path.includes('tmp') || path.includes('Ignore'))).toBe(false)
    expect(written).toContain('INBOX/Sent/9.eml')
    expect(written.some((path) => path.startsWith('INBOX/') && path.endsWith('.eml') && !path.includes('Sent'))).toBe(true)
  })

  it('adds a folder of Outlook .msg files as one folder', async () => {
    const { fs, mem } = memFs({
      '/Users/me/Desktop/Outlook/one.msg': bytes('msg-one'),
      '/Users/me/Desktop/Outlook/two.msg': bytes('msg-two'),
    })
    const result = await importEmailFolder(fs, '/Users/me/Desktop/Outlook', '/library/documents')
    expect(result).toEqual({ ok: true, folderName: 'Outlook', messageCount: 2 })
    expect(relWritten(mem, '/library/documents')).toEqual(['Outlook/one.msg', 'Outlook/two.msg'])
  })

  it('refuses an Outlook data file and a folder that is not mail', async () => {
    const pst = memFs({ '/docs/Outlook Files/mailbox.pst': bytes('pst') })
    expect(await importEmailFolder(pst.fs, '/docs/Outlook Files', '/library/documents')).toEqual({
      ok: false,
      reason: 'pst-only',
    })
    expect(pst.mem.written).toEqual([])

    const pdfs = memFs({ '/docs/scans/a.pdf': bytes('%PDF') })
    expect(await importEmailFolder(pdfs.fs, '/docs/scans', '/library/documents')).toEqual({
      ok: false,
      reason: 'not-mail',
    })
    expect(pdfs.mem.written).toEqual([])
  })

  it('does not collide with a folder already in the library', async () => {
    const { fs, mem } = memFs({
      '/mail/INBOX/a.eml': eml('A'),
      '/library/documents/INBOX/old.txt': bytes('keep'),
    })
    const result = await importEmailFolder(fs, '/mail/INBOX', '/library/documents')
    expect(result).toMatchObject({ ok: true, folderName: 'INBOX copy' })
    expect(relWritten(mem, '/library/documents').some((path) => path.startsWith('INBOX copy/'))).toBe(true)
  })
})
