import { describe, it, expect, vi } from 'vitest'
import { encodeMemberMentionToken } from '@/lib/actor/member-mention-token'
import { appendComposerToken, createInsertHashFile, createInsertHashSessionAttachment, createInsertAgentMention, createInsertMention, createInsertSkillMention } from '../prompt-input-insert-hooks'
import { encodeSessionAttachmentToken } from '@/lib/attachments/session-attachment-token'

function makeContext(initialText: string, hashAt: number) {
  let text = initialText
  const setText = vi.fn((next: string) => { text = next })
  const onHashClose = vi.fn()
  const hashStartRef = { current: hashAt as number | null }
  const textareaRef = { current: null as HTMLDivElement | null }
  return {
    ctx: {
      text: () => text,
      setText,
      onHashClose,
      hashStartRef,
      textareaRef,
    },
    spies: { setText, onHashClose, hashStartRef },
  }
}

describe('createInsertHashFile', () => {
  it('replaces #query with @{path} and clears hashStartRef', () => {
    const initial = 'Hello #foo'
    const { ctx, spies } = makeContext(initial, 6)
    const insert = createInsertHashFile({
      get text() { return ctx.text() },
      setText: ctx.setText,
      onHashClose: ctx.onHashClose,
      textareaRef: ctx.textareaRef,
      hashStartRef: ctx.hashStartRef,
    } as any)
    insert('src/main.ts')
    expect(spies.setText).toHaveBeenCalledWith('Hello @{src/main.ts} ')
    expect(spies.hashStartRef.current).toBeNull()
    expect(spies.onHashClose).toHaveBeenCalledTimes(1)
  })
})

describe('createInsertHashSessionAttachment', () => {
  it('replaces #query with session attachment token', () => {
    const initial = 'Hello #log'
    const { ctx, spies } = makeContext(initial, 6)
    const attachment = {
      name: 'hiclaw-install.log',
      url: 'https://example.com/hiclaw-install.log',
      isImage: false,
    }
    const mentionStartRef = { current: null as number | null }
    const insert = createInsertHashSessionAttachment({
      get text() { return ctx.text() },
      setText: ctx.setText,
      onHashClose: ctx.onHashClose,
      onMentionClose: vi.fn(),
      textareaRef: ctx.textareaRef,
      hashStartRef: ctx.hashStartRef,
      mentionStartRef,
    } as any)
    insert(attachment)
    expect(spies.setText).toHaveBeenCalledWith(
      `Hello ${encodeSessionAttachmentToken(attachment)} `,
    )
    expect(spies.hashStartRef.current).toBeNull()
    expect(spies.onHashClose).toHaveBeenCalledTimes(1)
  })

  it('replaces a typed @query when the file picker was opened from @', () => {
    let text = 'Hello @log'
    const setText = vi.fn((next: string) => { text = next })
    const onMentionClose = vi.fn()
    const mentionStartRef = { current: 6 as number | null }
    const hashStartRef = { current: null as number | null }
    const attachment = {
      name: 'hiclaw-install.log',
      url: 'https://example.com/hiclaw-install.log',
      isImage: false,
    }
    const insert = createInsertHashSessionAttachment({
      get text() { return text },
      setText,
      onHashClose: vi.fn(),
      onMentionClose,
      textareaRef: { current: null },
      hashStartRef,
      mentionStartRef,
    } as any)
    insert(attachment)
    expect(setText).toHaveBeenCalledWith(`Hello ${encodeSessionAttachmentToken(attachment)} `)
    expect(mentionStartRef.current).toBeNull()
    expect(onMentionClose).toHaveBeenCalledTimes(1)
  })
})

describe('createInsertAgentMention', () => {
  it('strips @query from text without inserting anything and calls onAttachAgent', () => {
    let text = 'Hi @qu'
    const setText = vi.fn((next: string) => { text = next })
    const onMentionClose = vi.fn()
    const onAttachAgent = vi.fn()
    const mentionStartRef = { current: 3 as number | null }
    const insert = createInsertAgentMention({
      get text() { return text },
      setText,
      onMentionClose,
      mentionStartRef,
      textareaRef: { current: null },
    } as any, onAttachAgent)
    insert({ id: 'actor-1', displayName: 'Reviewer Agent' })
    expect(setText).toHaveBeenCalledWith('Hi ')
    expect(onAttachAgent).toHaveBeenCalledWith({ id: 'actor-1', displayName: 'Reviewer Agent' })
    expect(mentionStartRef.current).toBeNull()
    expect(onMentionClose).toHaveBeenCalledTimes(1)
  })

  it('still attaches the agent when the placement cue throws', () => {
    let text = 'Hi @qu'
    const setText = vi.fn((next: string) => { text = next })
    const onAttachAgent = vi.fn()
    const onPlaced = vi.fn(() => { throw new Error('visual failed') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const insert = createInsertAgentMention({
      get text() { return text },
      setText,
      onMentionClose: vi.fn(),
      mentionStartRef: { current: 3 },
      textareaRef: { current: null },
    } as any, onAttachAgent, onPlaced)
    insert({ id: 'actor-1', displayName: 'Reviewer Agent' })
    expect(setText).toHaveBeenCalledWith('Hi ')
    expect(onPlaced).toHaveBeenCalled()
    expect(onAttachAgent).toHaveBeenCalledWith({ id: 'actor-1', displayName: 'Reviewer Agent' })
    warn.mockRestore()
  })

  it('does not strip an email @ when the picker opened without a typed mention', () => {
    let text = 'mail user@host'
    const setText = vi.fn((next: string) => { text = next })
    const onAttachAgent = vi.fn()
    const insert = createInsertAgentMention({
      get text() { return text },
      setText,
      onMentionClose: vi.fn(),
      mentionStartRef: { current: null },
      textareaRef: { current: null },
    } as any, onAttachAgent)
    insert({ id: 'actor-1', displayName: 'Reviewer Agent' })
    expect(setText).not.toHaveBeenCalled()
    expect(onAttachAgent).toHaveBeenCalledWith({ id: 'actor-1', displayName: 'Reviewer Agent' })
  })
})

describe('createInsertMention', () => {
  it('replaces @query with inline member chip token', () => {
    let text = 'Hi @Hai'
    const setText = vi.fn((next: string) => { text = next })
    const onMentionClose = vi.fn()
    const mentionStartRef = { current: 3 as number | null }
    const person = { id: 'member-1', name: 'Haigang Ye' }
    const insert = createInsertMention({
      get text() { return text },
      setText,
      onMentionClose,
      mentionStartRef,
      textareaRef: { current: null },
    } as any)
    insert(person)
    expect(setText).toHaveBeenCalledWith(`Hi ${encodeMemberMentionToken(person)} `)
    expect(mentionStartRef.current).toBeNull()
    expect(onMentionClose).toHaveBeenCalledTimes(1)
  })

  it('appends a member mention when @ already appears in ordinary text', () => {
    let text = 'mail user@host'
    const setText = vi.fn((next: string) => { text = next })
    const person = { id: 'member-1', name: 'Haigang Ye' }
    const insert = createInsertMention({
      get text() { return text },
      setText,
      onMentionClose: vi.fn(),
      mentionStartRef: { current: null },
      textareaRef: { current: null },
    } as any)
    insert(person)
    expect(setText).toHaveBeenCalledWith(`mail user@host ${encodeMemberMentionToken(person)} `)
  })

  it('appends a member mention when the picker opened without @', () => {
    let text = 'Hello'
    const setText = vi.fn((next: string) => { text = next })
    const onMentionClose = vi.fn()
    const mentionStartRef = { current: null as number | null }
    const person = { id: 'member-1', name: 'Haigang Ye' }
    const insert = createInsertMention({
      get text() { return text },
      setText,
      onMentionClose,
      mentionStartRef,
      textareaRef: { current: null },
    } as any)
    insert(person)
    expect(setText).toHaveBeenCalledWith(`Hello ${encodeMemberMentionToken(person)} `)
    expect(onMentionClose).toHaveBeenCalledTimes(1)
  })
})

describe('createInsertHashFile without trigger', () => {
  it('appends @{path} when the picker opened without #', () => {
    const { ctx, spies } = makeContext('Notes', -1)
    ctx.hashStartRef.current = null
    const insert = createInsertHashFile({
      get text() { return ctx.text() },
      setText: ctx.setText,
      onHashClose: ctx.onHashClose,
      textareaRef: ctx.textareaRef,
      hashStartRef: ctx.hashStartRef,
    } as any)
    insert('src/main.ts')
    expect(spies.setText).toHaveBeenCalledWith('Notes @{src/main.ts} ')
    expect(spies.onHashClose).toHaveBeenCalledTimes(1)
  })

  it('appends @{path} when # already appears in ordinary text', () => {
    const { ctx, spies } = makeContext('Notes #1', -1)
    ctx.hashStartRef.current = null
    const insert = createInsertHashFile({
      get text() { return ctx.text() },
      setText: ctx.setText,
      onHashClose: ctx.onHashClose,
      textareaRef: ctx.textareaRef,
      hashStartRef: ctx.hashStartRef,
    } as any)
    insert('src/main.ts')
    expect(spies.setText).toHaveBeenCalledWith('Notes #1 @{src/main.ts} ')
  })
})

describe('createInsertSkillMention', () => {
  it('replaces /query with a slash chip', () => {
    let text = 'Hi /rev'
    const setText = vi.fn((next: string) => { text = next })
    const onCommandClose = vi.fn()
    const commandStartRef = { current: 3 as number | null }
    const insert = createInsertSkillMention({
      get text() { return text },
      setText,
      onCommandClose,
      commandStartRef,
      textareaRef: { current: null },
    } as any)
    insert('review', 'skill')
    expect(setText).toHaveBeenCalledWith('Hi /{skill:review} ')
    expect(commandStartRef.current).toBeNull()
    expect(onCommandClose).toHaveBeenCalledTimes(1)
  })

  it('appends a slash chip when the picker opened without /', () => {
    let text = 'Hi'
    const setText = vi.fn((next: string) => { text = next })
    const onCommandClose = vi.fn()
    const commandStartRef = { current: null as number | null }
    const insert = createInsertSkillMention({
      get text() { return text },
      setText,
      onCommandClose,
      commandStartRef,
      textareaRef: { current: null },
    } as any)
    insert('review', 'skill')
    expect(setText).toHaveBeenCalledWith('Hi /{skill:review} ')
    expect(onCommandClose).toHaveBeenCalledTimes(1)
  })

  it('appends a slash chip when / already appears in a URL', () => {
    let text = 'see https://example.com/foo'
    const setText = vi.fn((next: string) => { text = next })
    const insert = createInsertSkillMention({
      get text() { return text },
      setText,
      onCommandClose: vi.fn(),
      commandStartRef: { current: null },
      textareaRef: { current: null },
    } as any)
    insert('review', 'skill')
    expect(setText).toHaveBeenCalledWith('see https://example.com/foo /{skill:review} ')
  })

  it('appends on the same line when the draft ends with a placeholder newline', () => {
    let text = 'https://example.com/foo\n'
    const setText = vi.fn((next: string) => { text = next })
    const insert = createInsertSkillMention({
      get text() { return text },
      setText,
      onCommandClose: vi.fn(),
      commandStartRef: { current: null },
      textareaRef: { current: null },
    } as any)
    insert('deploy-app', 'skill')
    expect(setText).toHaveBeenCalledWith('https://example.com/foo /{skill:deploy-app} ')
  })
})

describe('appendComposerToken', () => {
  it('adds one space and keeps the token on the same line', () => {
    expect(appendComposerToken('https://example.com/foo\n', '/{skill:deploy-app} ')).toBe(
      'https://example.com/foo /{skill:deploy-app} ',
    )
  })
})
