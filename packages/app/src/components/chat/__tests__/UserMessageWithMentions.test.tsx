import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { UserMessageWithMentions } from '../UserMessageWithMentions'
import { openChatAttachment } from '@/lib/messages/open-chat-file'

const downloadByStoragePath = vi.hoisted(() => vi.fn())

vi.mock('@/lib/backend/provider', () => ({
  getBackend: () => ({ attachments: { downloadByStoragePath } }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('@/lib/messages/open-chat-file', () => ({
  openChatAttachment: vi.fn(async () => undefined),
  openChatHref: vi.fn(async () => undefined),
}))

vi.mock('@/lib/attachments/attachment-download-index', () => ({
  normalizeAttachmentUrlKey: (url: string) => url.split('?')[0],
  getCachedAttachmentPath: () => null,
}))

vi.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  isTauri: () => false,
}))

vi.mock('@/packages/ai/message', () => ({
  ClickableImage: ({ src, alt }: { src: string; alt?: string }) => (
    <img src={src} alt={alt ?? 'image'} />
  ),
  LocalImage: () => null,
  resolveImagePath: (path: string) => path,
}))

vi.mock('@/packages/ai/chip-labels', () => ({
  getTrailingPathLabel: (path: string) => path.split('/').filter(Boolean).pop() ?? path,
}))

describe('UserMessageWithMentions', () => {
  it('renders role markers as role chips', () => {
    render(<UserMessageWithMentions content="[Role: accounting-dimensions]" />)

    expect(screen.getByText('accounting-dimensions')).toBeTruthy()
  })

  it('hides role activation helper text while keeping the role chip visible', () => {
    render(
      <UserMessageWithMentions content={'[Role: apcc-issue-operator]\n\nFirst tool call: role_load({ name: "apcc-issue-operator" }).'} />,
    )

    expect(screen.getByText('apcc-issue-operator')).toBeTruthy()
    expect(screen.queryByText(/First tool call: role_load/)).toBeNull()
  })

  it('renders enhanced role chips without exposing hidden tool metadata', () => {
    render(
      <UserMessageWithMentions content={'[Role: apcc-issue-operator|instruction:You must call role_load({ name: "apcc-issue-operator" }) before any other action.]'} />,
    )

    expect(screen.getByText('apcc-issue-operator')).toBeTruthy()
    expect(screen.queryByText(/role_load/)).toBeNull()
  })

  it('renders enhanced skill chips without exposing hidden tool metadata', () => {
    render(
      <UserMessageWithMentions content={'[Skill: session-distiller|instruction:You must call skill({ name: "session-distiller" }) before any other action.] 把我的输入原样返回给我'} />,
    )

    expect(screen.getByText('session-distiller')).toBeTruthy()
    expect(screen.queryByText(/First tool call/)).toBeNull()
    expect(screen.queryByText(/skill\(\{/)).toBeNull()
    expect(screen.getByText('把我的输入原样返回给我')).toBeTruthy()
  })

  it('renders unified slash role tokens as role chips', () => {
    render(<UserMessageWithMentions content="/{role:apcc-issue-operator}" />)

    expect(screen.getByText('apcc-issue-operator')).toBeTruthy()
  })

  it('renders uploaded image attachments from (url: ...) markers', () => {
    render(
      <UserMessageWithMentions content="[Image: screenshot.png] (url: https://cdn.example.test/screenshot.png)" />,
    )

    expect(screen.queryByText(/\(url:/)).toBeNull()
    expect(document.querySelector('img[src="https://cdn.example.test/screenshot.png"]')).toBeTruthy()
  })

  it('downloads historical Storage images with Cloud API auth and releases the preview', async () => {
    const url = 'https://storage.example.test/storage/v1/object/public/attachments/t/s/a/a.png'
    downloadByStoragePath.mockResolvedValueOnce({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
    })
    const createObjectURL = vi.fn(() => 'blob:qa-preview')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    })
    try {
      const { unmount } = render(<UserMessageWithMentions content={`[Image: a.png] (url: ${url})`} />)

      expect(document.querySelector(`img[src="${url}"]`)).toBeNull()
      await waitFor(() => expect(screen.getByRole('img', { name: 'a.png' }).getAttribute('src')).toBe('blob:qa-preview'))
      expect(downloadByStoragePath).toHaveBeenLastCalledWith('t/s/a/a.png')
      unmount()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:qa-preview')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps an attachment action when Cloud API refuses to load a Storage image', async () => {
    const url = 'https://storage.example.test/storage/v1/object/public/attachments/t/s/a/private.png'
    downloadByStoragePath.mockRejectedValueOnce(new Error('HTTP 403'))

    render(<UserMessageWithMentions content={`[Image: private.png] (url: ${url})`} />)

    expect(document.querySelector(`img[src="${url}"]`)).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'private.png' }))
    expect(openChatAttachment).toHaveBeenLastCalledWith({ filename: 'private.png', url })
  })

  it('lays out multiple image attachments in a horizontal row', () => {
    render(
      <UserMessageWithMentions
        content={
          '[Image: a.png] (url: https://cdn.example.test/a.png)\n\n[Image: b.png] (url: https://cdn.example.test/b.png)'
        }
      />,
    )

    const row = screen.getByTestId('user-message-image-row')
    expect(row.className).toContain('flex')
    expect(row.querySelectorAll('img')).toHaveLength(2)
  })

  it('hides broken image url markers without rendering raw undefined text', () => {
    render(<UserMessageWithMentions content="[Image: screenshot.png] (url: undefined)" />)

    expect(screen.queryByText(/\(url:/)).toBeNull()
    expect(document.querySelector('img')).toBeNull()
  })

  it('renders non-image attachment url markers as download buttons', () => {
    render(
      <UserMessageWithMentions content="[Attachment: report.pdf] (url: https://cdn.example.test/report.pdf)" />,
    )

    const button = screen.getByRole('button')
    expect(button.getAttribute('title')).toContain('report.pdf')
    expect(button.getAttribute('title')).toContain('打开')
    expect(screen.getByText('report.pdf')).toBeTruthy()
    expect(screen.queryByText('云端')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByTestId('user-message-attachment-row')).toBeTruthy()
  })

  it('renders own local path attachments with a 本地 badge and opens on click', () => {
    render(
      <UserMessageWithMentions
        userBubble="self"
        content='[Attachment: big.zip] (path: C:\\Users\\me\\big.zip)'
      />,
    )

    expect(screen.getByText('本地')).toBeTruthy()
    expect(screen.getByText('big.zip').closest('button')).toBeTruthy()
  })

  it('parses attachment paths with parentheses without leaking suffix text', () => {
    render(
      <UserMessageWithMentions
        userBubble="self"
        content='[Attachment: CursorUserSetup (1).exe] (path: D:\\Downloads\\CursorUserSetup (1).exe)'
      />,
    )

    expect(screen.getByText('CursorUserSetup (1).exe')).toBeTruthy()
    expect(screen.queryByText('.exe)')).toBeNull()
    expect(screen.queryByText('(1).exe)')).toBeNull()
  })

  it('renders peer local path attachments as non-interactive 对方本地 chips', () => {
    render(
      <UserMessageWithMentions
        userBubble="other"
        content='[Attachment: big.zip] (path: C:\\Users\\peer\\big.zip)'
      />,
    )

    expect(screen.getByText('对方本地')).toBeTruthy()
    expect(screen.getByText('big.zip').closest('button')).toBeNull()
  })

  it('renders agent mentions as a header instead of inline chips', () => {
    render(
      <UserMessageWithMentions
        content={
          '[Mentioned agents: MACPRO]\n\n[Mentioned: Haigang Ye|instruction: 这条信息还提及了人类 Haigang Ye] 45678'
        }
      />,
    )

    expect(screen.getByTestId('agent-mention-header')).toBeTruthy()
    expect(screen.getByText('AGENT')).toBeTruthy()
    expect(screen.getByText('@MACPRO')).toBeTruthy()
    expect(screen.queryByText('@MACPRO', { selector: '.inline-flex' })).toBeNull()
    expect(screen.getByText('Haigang Ye')).toBeTruthy()
    expect(screen.getByText('45678')).toBeTruthy()
    const humanMention = screen.getByText('Haigang Ye').parentElement
    expect(humanMention?.className).toContain('min-h-[22px]')
    expect(humanMention?.className).not.toContain('border')
    expect(screen.getByText('@', { selector: '.text-faint' })).toBeTruthy()
  })

  it('renders page-link tokens as inline chips', async () => {
    const { encodePageLinkToken } = await import('@/lib/embed/page-link-token')
    const token = encodePageLinkToken({
      title: 'Example',
      url: 'https://example.com/page',
      text: 'body',
      selection: 'SeaBank-6901',
    })

    render(<UserMessageWithMentions content={`Please review ${token}`} />)

    expect(screen.getByText('SeaBank-6901')).toBeTruthy()
    expect(screen.getByText('Please review')).toBeTruthy()
  })

  it('turns bare http(s) urls into links and leaves trailing punctuation', () => {
    render(<UserMessageWithMentions content="see https://example.com/docs. thanks" />)

    const link = screen.getByRole('link', { name: 'https://example.com/docs' })
    expect(link).toHaveAttribute('href', 'https://example.com/docs')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.getByText(/thanks/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: /docs\./ })).toBeNull()
  })

  it('does not turn javascript into a link, and does link file paths', () => {
    render(<UserMessageWithMentions content="javascript:alert(1) file:///tmp/x" />)

    expect(screen.queryByRole('link', { name: /javascript/ })).toBeNull()
    const fileLink = screen.getByRole('link', { name: 'file:///tmp/x' })
    expect(fileLink).toHaveAttribute('href', 'file:///tmp/x')
    expect(fileLink).not.toHaveAttribute('target', '_blank')
  })

  it('does not link an in-app route written in the message', () => {
    render(<UserMessageWithMentions content="打开 /settings 看设置" />)

    expect(screen.queryByRole('link')).toBeNull()
  })

  it('linkifies only the text around a role chip', () => {
    render(<UserMessageWithMentions content="[Role: accounting] see https://example.com/a" />)

    expect(screen.getByText('accounting')).toBeTruthy()
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.com/a')
  })

  it('renders sent Page chips without exposing hidden instruction', async () => {
    const { buildPageLinkChip } = await import('@/lib/embed/expand-page-link-tokens')
    const chip = buildPageLinkChip({
      title: 'Pending Approval Request',
      url: 'https://example.com/req',
      text: 'full page body with [bracket]',
      selection: 'Pending Approval Request',
    })

    render(<UserMessageWithMentions content={`${chip} please check`} />)

    expect(screen.getByText('Pending Approval Request')).toBeTruthy()
    expect(screen.getByText('please check')).toBeTruthy()
    expect(screen.queryByText(/full page body/)).toBeNull()
    expect(screen.queryByText(/https:\/\/example.com\/req/)).toBeNull()
    expect(screen.queryByText(/\[bracket\]/)).toBeNull()
  })
  it('shows a metadata-only picture (iOS) with empty content, once', async () => {
    downloadByStoragePath.mockReset()
    downloadByStoragePath.mockRejectedValue(new Error('HTTP 403'))
    render(
      <UserMessageWithMentions
        content=""
        metadataAttachments={[
          { filename: 'ios.jpg', mime: 'image/jpeg', size: 1, url: '', bucketPath: 't/s/a/ios.jpg', isImage: true },
        ]}
      />,
    )

    await waitFor(() => expect(downloadByStoragePath).toHaveBeenCalledWith('t/s/a/ios.jpg'))
    fireEvent.click(await screen.findByRole('button', { name: 'ios.jpg' }))
    expect(openChatAttachment).toHaveBeenLastCalledWith({
      filename: 'ios.jpg',
      url: undefined,
      bucketPath: 't/s/a/ios.jpg',
    })
    expect(screen.getAllByRole('button', { name: 'ios.jpg' })).toHaveLength(1)
  })

  it('does not repeat a metadata file that a content token already shows', () => {
    const url = 'https://storage.example.test/storage/v1/object/public/attachments/t/s/a/doc.pdf'
    render(
      <UserMessageWithMentions
        content={`[Attachment: doc.pdf] (url: ${url})`}
        metadataAttachments={[
          { filename: 'doc.pdf', mime: 'application/pdf', size: 1, url, bucketPath: 't/s/a/doc.pdf', isImage: false },
        ]}
      />,
    )

    expect(screen.getAllByRole('button', { name: /doc\.pdf/ })).toHaveLength(1)
  })
})
