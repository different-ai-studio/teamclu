import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { buildStoredZip } from '@/lib/office-preview/__tests__/zip-fixture'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback
      if (fallback && typeof fallback === 'object' && 'defaultValue' in fallback) {
        const value = String((fallback as { defaultValue: string }).defaultValue)
        return value.replace('{{n}}', String((fallback as { n?: number }).n ?? ''))
      }
      return key
    },
  }),
}))

vi.mock('@tauri-apps/plugin-shell', () => ({
  open: vi.fn(),
}))

vi.mock('@/stores/workspace', () => ({
  useWorkspaceStore: (sel: (s: { workspacePath: string }) => unknown) =>
    sel({ workspacePath: '/workspace' }),
}))

import LegacyDocViewer from '../LegacyDocViewer'
import OfficeTextViewer from '../OfficeTextViewer'
import PptxViewer from '../PptxViewer'

function mockFetch(buffer: ArrayBuffer, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok,
      status: ok ? 200 : 404,
      arrayBuffer: async () => buffer,
    })),
  )
}

describe('Office preview viewers', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows a password fallback for an OLE-wrapped pptx', async () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 1, 2, 3])
    mockFetch(ole.buffer)
    render(<PptxViewer src="asset://deck.pptx" filePath="/workspace/deck.pptx" />)
    expect(await screen.findByTestId('office-preview-fallback')).toBeDefined()
    expect(screen.getByText(/password-protected/i)).toBeDefined()
    expect(screen.getByText('Open with default app')).toBeDefined()
  })

  it('falls back to extracted PPTX text when the visual renderer cannot start', async () => {
    const zip = buildStoredZip({
      'ppt/slides/slide1.xml': '<p:sld><a:t>Windows preview</a:t></p:sld>',
    })
    mockFetch(zip)
    render(<PptxViewer src="asset://deck.pptx" filePath="/workspace/deck.pptx" />)
    expect(await screen.findByTestId('pptx-text-fallback')).toBeDefined()
    expect(screen.getByText('Windows preview')).toBeDefined()
  })

  it('shows a corrupt fallback for a truncated .doc', async () => {
    mockFetch(new Uint8Array([1, 2, 3, 4]).buffer)
    render(<LegacyDocViewer src="asset://notes.doc" filePath="/workspace/notes.doc" />)
    expect(await screen.findByTestId('office-preview-fallback')).toBeDefined()
    expect(screen.getByText(/damaged|unsupported encoding/i)).toBeDefined()
  })

  it('renders RTF text in the office text viewer', async () => {
    const rtf = new TextEncoder().encode('{\\rtf1\\ansi\\pard Hello Windows}')
    mockFetch(rtf.buffer)
    render(<OfficeTextViewer src="asset://a.rtf" filePath="/workspace/a.rtf" kind="rtf" />)
    await waitFor(() => expect(screen.getByText('Hello Windows')).toBeDefined())
  })

  it('shows a fetch error fallback when the asset URL fails', async () => {
    mockFetch(new ArrayBuffer(0), false)
    render(<OfficeTextViewer src="asset://missing.odt" filePath="/workspace/missing.odt" kind="odt" />)
    expect(await screen.findByTestId('office-preview-fallback')).toBeDefined()
  })
})
